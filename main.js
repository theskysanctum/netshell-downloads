'use strict'

// NetShell Downloads - link in, file out.
//
// It watches the clipboard: copy a link anywhere on the machine and it appears in the queue and
// starts downloading. There is no catalogue, no platform table and no filing: a download is a file,
// and it lands in one folder with the name the server gave it.
//
// aria2 owns the queue and the transfers; this app owns three things under its own userData folder:
//   downloads.json  where files go, where aria2c is, an optional Real-Debrid token, capture on/off
//   jobs.json       the queue as shown in the window, with each job's gid and finished path
//   secret.bin      the Real-Debrid token, encrypted by Windows rather than kept in JSON
//
// Sources are whatever aria2 accepts: http(s) links and magnets. A hoster page is unresolve-d
// through Real-Debrid first when a token is saved, so a copied 1fichier link still downloads.

const { app, BrowserWindow, clipboard, dialog, ipcMain, Notification, safeStorage, shell } = require('electron')
const { spawn } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const queue = require('./queue')

const SMOKE = process.argv.includes('--smoke')
const POLL_MS = 1500
const CAPTURE_MS = 700
const ARIA2_START_TIMEOUT_MS = 6000
const RETRY_WAIT_MS = 5000
const MAX_ATTEMPTS = 3

app.setName('NetShell Downloads')

let mainWindow = null
let settings = null
let jobs = null
let aria2Process = null
let aria2Client = null
let aria2State = { running: false, error: null, version: null }
let pollTimer = null
let captureTimer = null
// The clipboard text last seen, so only a copy that changed anything becomes a download.
let lastClipboard = ''
let captureNote = null

function settingsFile() {
  return path.join(app.getPath('userData'), 'downloads.json')
}

function jobsFile() {
  return path.join(app.getPath('userData'), 'jobs.json')
}

function defaultSettings() {
  return {
    downloadsDir: path.join(os.homedir(), 'NetShell', 'Downloads'),
    aria2Path: '',
    rpcPort: 6800,
    maxConcurrent: 5,
    notify: true,
    captureClipboard: true,
    realDebridToken: '',
  }
}

function currentSettings() {
  if (settings === null) {
    try {
      settings = { ...defaultSettings(), ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) }
    } catch {
      settings = defaultSettings()
    }
  }
  return settings
}

function saveSettings(patch = {}) {
  settings = { ...currentSettings(), ...patch }
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true })
  fs.writeFileSync(settingsFile(), `${JSON.stringify(settings, null, 2)}\n`)
  return settings
}

function tokenFile() {
  return path.join(app.getPath('userData'), 'secret.bin')
}

// Read once: the settings pane only needs to know whether a token is saved, not the token itself.
let tokenCache = null

/** The Real-Debrid token, encrypted by Windows rather than written into the settings file. */
function tokenValue() {
  if (tokenCache !== null) return tokenCache
  try {
    tokenCache = safeStorage.decryptString(fs.readFileSync(tokenFile()))
  } catch {
    tokenCache = ''
  }
  return tokenCache
}

function writeToken(token) {
  const value = String(token ?? '').trim()
  tokenCache = value
  try {
    if (value.length === 0) {
      fs.rmSync(tokenFile(), { force: true })
      return
    }
    fs.mkdirSync(path.dirname(tokenFile()), { recursive: true })
    fs.writeFileSync(tokenFile(), safeStorage.encryptString(value))
  } catch (error) {
    throw new Error(`The token could not be saved: ${error.message}`)
  }
}

/** Older builds kept the token in downloads.json; move it into the encrypted file once. */
function migrateToken() {
  const stored = currentSettings().realDebridToken
  if (typeof stored !== 'string' || stored.length === 0) return
  try {
    if (!safeStorage.isEncryptionAvailable()) return
    writeToken(stored)
    saveSettings({ realDebridToken: '' })
  } catch {
    // Leave it where it is and try again next launch.
  }
}

function currentJobs() {
  if (jobs !== null) return jobs

  try {
    const parsed = JSON.parse(fs.readFileSync(jobsFile(), 'utf8'))
    jobs = Array.isArray(parsed) ? parsed : []
  } catch {
    jobs = []
  }

  return jobs
}

function saveJobs() {
  fs.mkdirSync(path.dirname(jobsFile()), { recursive: true })
  fs.writeFileSync(jobsFile(), `${JSON.stringify(currentJobs(), null, 2)}\n`)
  return currentJobs()
}

/** aria2c, from the saved path or the usual places. Missing is a normal state, not an error. */
function findAria2() {
  const saved = currentSettings().aria2Path
  if (typeof saved === 'string' && saved.length > 0 && fs.existsSync(saved)) return saved

  const candidates = [
    path.join(app.getAppPath(), 'aria2c.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'aria2', 'aria2c.exe'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'aria2', 'aria2c.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'aria2', 'aria2c.exe'),
    process.env.USERPROFILE && path.join(process.env.USERPROFILE, 'scoop', 'shims', 'aria2c.exe'),
  ].filter(Boolean)

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }

  return null
}

async function startAria2() {
  if (aria2State.running) return aria2State

  const binary = findAria2()
  if (binary === null) {
    aria2State = { running: false, error: 'aria2c.exe was not found. Choose it in Folders to start the engine.', version: null }
    return aria2State
  }

  const { rpcPort, downloadsDir, maxConcurrent } = currentSettings()
  const secret = randomBytes(12).toString('hex')
  fs.mkdirSync(downloadsDir, { recursive: true })

  aria2Process = spawn(binary, [
    '--enable-rpc',
    `--rpc-listen-port=${rpcPort}`,
    `--rpc-secret=${secret}`,
    '--rpc-listen-all=false',
    '--continue=true',
    '--seed-time=0',
    '--bt-save-metadata=false',
    // A name already taken gets " (1)" rather than replacing the file the user already has.
    '--auto-file-renaming=true',
    `--max-concurrent-downloads=${Math.min(20, Math.max(1, Number(maxConcurrent) || 5))}`,
    `--dir=${downloadsDir}`,
  ], { stdio: 'ignore', windowsHide: true })

  aria2Process.on('exit', () => {
    aria2State = { running: false, error: 'aria2c exited. Start the engine again.', version: aria2State.version }
    aria2Process = null
  })

  aria2Client = new queue.Aria2Client({ port: rpcPort, secret })

  const deadline = Date.now() + ARIA2_START_TIMEOUT_MS
  while (Date.now() < deadline) {
    try {
      const version = await aria2Client.version()
      aria2State = { running: true, error: null, version: version.version }
      // The queue only moves while something polls it, however the engine came up.
      if (pollTimer === null) pollTimer = setInterval(() => { poll().catch(() => {}) }, POLL_MS)
      return aria2State
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }

  aria2State = { running: false, error: 'aria2c started but its RPC did not answer.', version: null }
  return aria2State
}

function stopAria2() {
  if (pollTimer !== null) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  if (aria2Process !== null) {
    aria2Process.kill()
    aria2Process = null
  }
  aria2Client = null
  aria2State = { running: false, error: null, version: aria2State.version }
}

function publish() {
  if (mainWindow !== null && !mainWindow.isDestroyed()) mainWindow.webContents.send('dl:update', buildState())
}

// aria2's error numbers in words, so a failed row says what went wrong instead of repeating a code.
const ERRORS = {
  1: 'an unknown error',
  2: 'the server did not answer in time',
  3: 'the file was not found',
  4: 'the server kept losing the file',
  5: 'the transfer was too slow, so aria2 dropped it',
  6: 'the network connection dropped',
  7: 'the server is refusing too many requests',
  8: 'the server sent a response aria2 could not read',
  9: 'there was not enough disk space',
  10: 'the control file aria2 keeps is damaged',
  11: 'the file is already there',
  13: 'the file is already there',
  16: 'the torrent file could not be read',
  19: 'the name is already used by another torrent',
  22: 'the server refused the request',
  23: 'the server sent a malformed response',
  24: 'the server wants a login',
  29: 'aria2 could not reach the network',
}

// Errors worth trying again: timeouts, dropped connections, a server that was busy.
const RETRY_CODES = new Set([2, 5, 6, 7, 8, 22, 23, 29])

function plainError(code, message) {
  const text = ERRORS[code]
  if (text !== undefined) return `${text.charAt(0).toUpperCase()}${text.slice(1)} (aria2 ${code}).`
  return message ? `${message} (aria2 ${code || '?'})` : 'aria2 reported an error.'
}

function announce(job) {
  if (currentSettings().notify === false) return
  if (typeof Notification !== 'function' || !Notification.isSupported()) return
  try {
    new Notification({ title: job.name, body: job.target ? `Saved to ${path.dirname(job.target)}` : 'Finished.' }).show()
  } catch {
    // A toast is never worth failing a download over.
  }
}

/** Puts a failed job back into aria2 once its wait is over. */
async function retryJob(job) {
  job.retryAt = null
  try {
    job.gid = await aria2Client.addUri(job.uri ?? job.source, { dir: currentSettings().downloadsDir })
    job.status = 'active'
    job.bytesDone = 0
    job.error = null
  } catch (error) {
    job.status = 'error'
    job.error = `${error.message} Gave up after ${job.attempts} tries.`
    job.retryAt = null
  }
}

function buildState() {
  const { realDebridToken, ...own } = currentSettings()
  return {
    settings: own,
    hasToken: tokenValue().length > 0,
    aria2: { ...aria2State, binary: findAria2() },
    capture: { on: own.captureClipboard !== false, note: captureNote },
    jobs: currentJobs(),
  }
}

/** One poll: every job's progress, and a finished transfer's path read once it is complete. */
async function poll() {
  if (aria2Client === null || !aria2State.running) return

  try {
    const keys = ['gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'errorMessage', 'errorCode', 'files']
    const active = await aria2Client.tellActive(keys)
    // A paused or queued download falls out of tellActive, so without this a pause would leave the
    // row claiming it is still running.
    const waiting = await aria2Client.tellWaiting(0, 100, keys)
    const stopped = await aria2Client.tellStopped(0, 100, keys)
    const byGid = new Map([...active, ...waiting, ...stopped].map((status) => [status.gid, status]))

    let changed = false

    for (const job of currentJobs()) {
      const status = byGid.get(job.gid)
      if (status === undefined) continue

      const total = Number(status.totalLength || 0)
      const done = Number(status.completedLength || 0)
      const nextStatus = status.status

      if (job.status !== nextStatus || job.bytesDone !== done || job.bytesTotal !== total) {
        job.status = nextStatus
        job.bytesDone = done
        job.bytesTotal = total
        job.speed = Number(status.downloadSpeed || 0)
        changed = true
      }

      if (nextStatus === 'error') {
        const code = Number(status.errorCode || 0)
        const described = plainError(code, status.errorMessage)
        if (job.error !== described) {
          job.error = described
          job.attempts = Number(job.attempts || 0) + 1
          // A dropped connection or a busy server is worth another go; a missing file is not.
          job.retryAt = RETRY_CODES.has(code) && job.attempts < MAX_ATTEMPTS
            ? new Date(Date.now() + RETRY_WAIT_MS * job.attempts).toISOString()
            : null
          changed = true
        }
      }

      if (nextStatus === 'complete' && !job.done) {
        job.files = (status.files || [])
          .map((file) => file.path)
          .filter((file) => typeof file === 'string' && file.length > 0)
        job.target = job.files[0] ?? null
        if (job.target) job.name = path.basename(job.target)
        job.done = true
        announce(job)
        changed = true
      }
    }

    // A retry that has waited its turn goes back into aria2 with the same link and destination.
    for (const job of currentJobs()) {
      if (job.status !== 'error' || typeof job.retryAt !== 'string') continue
      if (Date.now() < Date.parse(job.retryAt)) continue
      await retryJob(job)
      changed = true
    }

    if (changed) {
      saveJobs()
      publish()
    }
  } catch (error) {
    aria2State = { ...aria2State, error: error.message }
    publish()
  }
}

/**
 * Queues one link. `automatic` is the clipboard watcher: a duplicate it refuses stays quiet, because
 * copying a link twice is not an error the user needs told about.
 */
async function addLink(text, { automatic = false } = {}) {
  const link = queue.linkFromText(text)
  if (link.length === 0) {
    return { ok: false, error: automatic ? 'no link in the clipboard' : 'That is not a link.' }
  }

  const existing = currentJobs().find((job) => job.source === link && job.status !== 'error')
  if (existing !== undefined) {
    return { ok: false, duplicate: true, error: 'That link is already in the queue.' }
  }

  // Starting the engine is this app's job, not a step to remember.
  if (!aria2State.running || aria2Client === null) await startAria2()
  if (!aria2State.running || aria2Client === null) {
    throw new Error(aria2State.error ?? 'The aria2 engine is not running.')
  }

  const source = await queue.toSource(link)
  const job = {
    id: `job-${Date.now()}-${randomBytes(2).toString('hex')}`,
    name: source.name,
    kind: source.kind,
    source: link,
    gid: null,
    status: 'adding',
    bytesDone: 0,
    bytesTotal: 0,
    speed: 0,
    error: null,
    files: [],
    target: null,
    done: false,
    // The link aria2 was given, kept so a retry asks for the same file without Real-Debrid again.
    uri: source.uri ?? null,
    attempts: 0,
    retryAt: null,
    speedLimit: 0,
    paused: false,
    fromClipboard: automatic,
    addedAt: new Date().toISOString(),
  }

  currentJobs().unshift(job)
  saveJobs()

  const token = tokenValue()
  let uri = source.uri

  if (source.kind === 'http' && typeof token === 'string' && token.length > 0) {
    try {
      const resolved = await queue.unrestrictLink(uri, token)
      uri = resolved.url
      job.uri = uri
      if (resolved.fileName) job.name = resolved.fileName
      if (resolved.size) job.bytesTotal = resolved.size
    } catch (error) {
      // Only "this host is not Real-Debrid's" leaves the link as it came. A bad token, a blocked IP,
      // a dead or forbidden file fails the job here: handing aria2 the hoster page would save an
      // HTML error and report success.
      if (!queue.isUnsupportedHoster(error)) {
        job.status = 'error'
        job.error = `Real-Debrid: ${error.message}`
        saveJobs()
        publish()
        return { ok: false, error: job.error }
      }
    }
  }

  const options = { dir: currentSettings().downloadsDir }
  fs.mkdirSync(options.dir, { recursive: true })

  try {
    job.gid = source.kind === 'torrent'
      ? await aria2Client.addTorrent(source.base64, options)
      : await aria2Client.addUri(uri, options)
    job.status = 'active'
  } catch (error) {
    job.status = 'error'
    job.error = error.message
  }

  saveJobs()
  publish()
  return { ok: job.status !== 'error', error: job.error ?? undefined }
}

/**
 * The clipboard text. This Electron's clipboard API hands back a promise, so the value is awaited
 * here once and every caller works with a string.
 */
async function readClipboard() {
  try {
    const value = clipboard.readText()
    return typeof value === 'string' ? value : String((await value) ?? '')
  } catch {
    return ''
  }
}

/** Watches the clipboard; a copied link that is new becomes a download within a second. */
async function startCapture() {
  if (captureTimer !== null) return
  lastClipboard = await readClipboard()

  captureTimer = setInterval(() => {
    captureOnce().catch(() => {})
  }, CAPTURE_MS)
}

async function captureOnce() {
  if (currentSettings().captureClipboard === false) return

  const text = await readClipboard()
  if (text === lastClipboard) return
  lastClipboard = text

  const link = queue.linkFromText(text)
  if (link.length === 0) return

  try {
    const result = await addLink(link, { automatic: true })
    if (result.ok) {
      captureNote = null
      publish()
    }
  } catch (error) {
    captureNote = String((error && error.message) || error)
    publish()
  }
}

function registerHandlers() {
  ipcMain.handle('dl:state', () => buildState())

  ipcMain.handle('dl:start', async () => {
    await startAria2()
    if (pollTimer === null) pollTimer = setInterval(() => { poll().catch(() => {}) }, POLL_MS)
    return buildState()
  })

  ipcMain.handle('dl:pick', async (_event, kind) => {
    if (kind === 'aria2' || kind === 'torrent') {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: kind === 'aria2' ? 'Choose aria2c.exe' : 'Choose a .torrent',
        properties: ['openFile'],
        filters: kind === 'aria2' ? [{ name: 'aria2c', extensions: ['exe'] }] : [{ name: 'Torrents', extensions: ['torrent'] }],
      })
      if (result.canceled || result.filePaths.length === 0) return { state: buildState(), file: null }
      if (kind === 'aria2') saveSettings({ aria2Path: result.filePaths[0] })
      return { state: buildState(), file: result.filePaths[0] }
    }

    if (kind !== 'downloads') throw new Error(`Unknown folder "${kind}".`)

    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose where downloads are saved',
      defaultPath: currentSettings().downloadsDir,
      properties: ['openDirectory', 'createDirectory'],
    })

    if (result.canceled || result.filePaths.length === 0) return { state: buildState(), file: null }
    saveSettings({ downloadsDir: result.filePaths[0] })
    return { state: buildState(), file: null }
  })

  ipcMain.handle('dl:set-token', (_event, token) => {
    writeToken(token)
    return buildState()
  })

  ipcMain.handle('dl:capture', async (_event, on) => {
    saveSettings({ captureClipboard: Boolean(on) })
    // Whatever is on the clipboard now is not a copy the user just made.
    lastClipboard = await readClipboard()
    captureNote = null
    publish()
    return buildState()
  })

  ipcMain.handle('dl:add', async (_event, payload = {}) => {
    const result = await addLink(payload.source)
    return { state: buildState(), ...result }
  })

  /** Holds a job or lets it run again, through aria2's own pause so the transfer resumes in place. */
  ipcMain.handle('dl:pause', async (_event, id, paused) => {
    const job = currentJobs().find((candidate) => candidate.id === id)
    if (job === undefined || job.gid === null || aria2Client === null) return buildState()

    try {
      if (paused) await aria2Client.pause(job.gid)
      else await aria2Client.unpause(job.gid)
      // Show the answer at once rather than a poll later; the next poll confirms it with aria2.
      job.paused = Boolean(paused)
      job.status = paused ? 'paused' : 'active'
      saveJobs()
      publish()
    } catch (error) {
      throw new Error(error.message)
    }

    return buildState()
  })

  ipcMain.handle('dl:pause-all', async (_event, paused) => {
    if (aria2Client === null || !aria2State.running) return buildState()
    try {
      if (paused) await aria2Client.pauseAll()
      else await aria2Client.unpauseAll()
    } catch {
      // Nothing running is the same as nothing to pause.
    }
    return buildState()
  })

  /** Moves a job up or down the queue, and aria2's own queue with it, so the order means something. */
  ipcMain.handle('dl:move', async (_event, id, direction) => {
    const list = currentJobs()
    const index = list.findIndex((candidate) => candidate.id === id)
    if (index === -1) return buildState()

    const target = direction === 'up' ? index - 1 : index + 1
    if (target < 0 || target >= list.length) return buildState()

    const [job] = list.splice(index, 1)
    list.splice(target, 0, job)
    saveJobs()

    if (job.gid !== null && aria2Client !== null && aria2State.running) {
      try {
        await aria2Client.changePosition(job.gid, target, 'POS_SET')
      } catch {
        // A job aria2 has already finished has no queue position left to move.
      }
    }

    return buildState()
  })

  /** A cap for one download, in bytes per second; 0 is no cap. */
  ipcMain.handle('dl:limit', async (_event, id, bytes) => {
    const job = currentJobs().find((candidate) => candidate.id === id)
    if (job === undefined) return buildState()

    job.speedLimit = Math.max(0, Math.round(Number(bytes) || 0))
    saveJobs()

    if (job.gid !== null && aria2Client !== null && aria2State.running) {
      try {
        await aria2Client.changeOption(job.gid, { 'max-download-limit': String(job.speedLimit) })
      } catch {
        // Takes effect for the next job when aria2 has already finished this one.
      }
    }

    return buildState()
  })

  /** How many downloads aria2 runs at once; applies live, not only at the next start. */
  ipcMain.handle('dl:concurrency', async (_event, value) => {
    const limit = Math.min(20, Math.max(1, Math.round(Number(value) || 5)))
    saveSettings({ maxConcurrent: limit })

    if (aria2Client !== null && aria2State.running) {
      try {
        await aria2Client.changeGlobalOption({ 'max-concurrent-downloads': String(limit) })
      } catch {
        // The next start uses the saved number.
      }
    }

    return buildState()
  })

  /** Forgets the finished and failed rows. The files stay where they were downloaded. */
  ipcMain.handle('dl:clear-finished', async () => {
    const keep = []
    for (const job of currentJobs()) {
      if (job.status === 'complete' || job.status === 'error') {
        if (job.gid !== null && aria2Client !== null && aria2State.running) {
          try {
            await aria2Client.removeDownloadResult(job.gid)
          } catch {
            // Already forgotten by aria2.
          }
        }
      } else {
        keep.push(job)
      }
    }
    jobs = keep
    saveJobs()
    return buildState()
  })

  ipcMain.handle('dl:remove', async (_event, id) => {
    const job = currentJobs().find((candidate) => candidate.id === id)
    if (job === undefined) return buildState()

    if (job.gid !== null && aria2Client !== null && aria2State.running) {
      try {
        await aria2Client.remove(job.gid)
      } catch {
        // Already finished or forgotten by aria2: removing the row is still what the user asked.
      }
      try {
        await aria2Client.removeDownloadResult(job.gid)
      } catch {
        // Nothing left to forget.
      }
    }

    jobs = currentJobs().filter((candidate) => candidate.id !== id)
    saveJobs()
    return buildState()
  })

  /** Opens the folder a finished file is in, with the file itself selected. */
  ipcMain.handle('dl:reveal', (_event, id) => {
    const job = currentJobs().find((candidate) => candidate.id === id)
    if (job === undefined) return buildState()
    if (job.target && fs.existsSync(job.target)) shell.showItemInFolder(job.target)
    else shell.openPath(currentSettings().downloadsDir)
    return buildState()
  })
}

function createWindow({ show = true } = {}) {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 800,
    minWidth: 900,
    minHeight: 640,
    show,
    backgroundColor: '#0a0a0a',
    // The window wears the glyph its tile wears, so the bar, Alt-Tab and the taskbar agree.
    icon: path.join(__dirname, 'assets', 'icon.png'),
    title: 'NetShell Downloads',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  mainWindow.removeMenu()
  mainWindow.loadFile(path.join(__dirname, 'index.html'))
  mainWindow.on('closed', () => {
    mainWindow = null
  })

  return mainWindow
}

registerHandlers()

/** --smoke: load the hidden window, read what it rendered, report and quit. Never starts aria2. */
function runSmoke() {
  const errors = []
  const window = createWindow({ show: false })

  window.webContents.on('console-message', (...args) => {
    const details = args[0] && typeof args[0] === 'object' && 'message' in args[0] ? args[0] : null
    const level = details ? details.level : args[1]
    const message = details ? details.message : args[2]
    if (level === 'error' || level === 3) errors.push(String(message))
  })

  window.webContents.on('render-process-gone', (_event, details) => {
    errors.push(`renderer gone: ${details.reason}`)
  })

  window.webContents.once('did-finish-load', async () => {
    await new Promise((resolve) => setTimeout(resolve, 600))

    let rendered = null
    try {
      rendered = await window.webContents.executeJavaScript(
        `({
          engine: document.getElementById('engine-line').textContent,
          captureLine: document.getElementById('capture-line').textContent,
          downloadsDir: document.getElementById('downloads-dir').textContent,
          rows: document.querySelectorAll('.job').length,
          captureOn: document.getElementById('capture').checked,
        })`,
      )
    } catch (error) {
      errors.push(`executeJavaScript: ${error.message}`)
    }

    const state = buildState()
    process.stdout.write(
      `${JSON.stringify({
        ok: errors.length === 0,
        downloadsDir: state.settings.downloadsDir,
        aria2Binary: state.aria2.binary,
        aria2Running: state.aria2.running,
        capture: state.capture.on,
        jobs: state.jobs.length,
        rendered,
        errors,
      })}\n`,
    )

    app.quit()
  })
}

app.whenReady().then(() => {
  if (SMOKE) {
    runSmoke()
    return
  }

  migrateToken()
  createWindow()
  startCapture()
  startAria2()
    .then(() => {
      if (pollTimer === null) pollTimer = setInterval(() => { poll().catch(() => {}) }, POLL_MS)
      publish()
    })
    .catch(() => {})

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', () => {
  if (captureTimer !== null) clearInterval(captureTimer)
  captureTimer = null
  stopAria2()
})

app.on('window-all-closed', () => {
  app.quit()
})

// The accent NetShell's Settings → Theme holds. These programs are built and shipped on their own,
// so they read the shell's settings file rather than sharing a module with it: no coupling, and the
// window still opens in the right colour when it is started on its own.
function shellAccent() {
  try {
    const file = path.join(app.getPath('appData'), 'netshell', 'settings.json')
    const prefs = JSON.parse(fs.readFileSync(file, 'utf8'))
    const accent = String(prefs.accent || '')
    return /^#[0-9a-f]{6}$/i.test(accent) ? accent.toLowerCase() : '#f2f2f2'
  } catch {
    return '#f2f2f2'
  }
}

ipcMain.handle('theme:accent', () => shellAccent())
