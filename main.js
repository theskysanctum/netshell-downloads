'use strict'

// NetShell Downloads - an aria2c front end that files ROMs into the shared platform folders.
//
// aria2 owns the queue and the transfers; this app owns three files under its own userData folder:
//   downloads.json  ROM root, staging folder, where aria2c is, and an optional Real-Debrid token
//   jobs.json       the queue as shown in the window, with each job's gid and destination
//   (staging)       incomplete files, one folder per job, until they are routed
//
// Sources are whatever aria2 accepts: http(s) links, magnets and .torrent files. A hoster link is
// unresolve-d through Real-Debrid first when a token is saved. Routing uses the vendored core's
// platform table, so a finished .chd lands in <ROM root>/psx and nothing needs to know where.

const { app, BrowserWindow, dialog, ipcMain } = require('electron')
const { spawn } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const core = require('./vendor/netshell-core')
const paths = require('./paths')
const queue = require('./queue')

const SMOKE = process.argv.includes('--smoke')
const ROOT = path.join(os.homedir(), 'NetShell')
const POLL_MS = 1500
const ARIA2_START_TIMEOUT_MS = 6000

app.setName('NetShell Downloads')

let mainWindow = null
let settings = null
let jobs = null
let aria2Process = null
let aria2Client = null
let aria2State = { running: false, error: null, version: null }
let pollTimer = null

function settingsFile() {
  return path.join(app.getPath('userData'), 'downloads.json')
}

function jobsFile() {
  return path.join(app.getPath('userData'), 'jobs.json')
}

function defaultSettings() {
  return {
    stagingDir: path.join(ROOT, 'Downloads'),
    aria2Path: '',
    rpcPort: 6800,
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

  // The games folder is the shell's shared setting, so a download lands in the folder the library
  // and every other NetShell program read.
  return { ...settings, romsRoot: paths.read().romsRoot }
}

function saveSettings(patch = {}) {
  // Only this app's own settings are stored here; the games folder is the shell's.
  const { romsRoot, ...own } = { ...currentSettings(), ...patch }
  settings = own
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true })
  fs.writeFileSync(settingsFile(), `${JSON.stringify(settings, null, 2)}\n`)
  return currentSettings()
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
// The engine ships with the app: aria2c.exe beside main.js, first in the list below, so a fresh
// checkout downloads without being asked for a binary. Anywhere else is a fallback for a build that
// was copied without it, or for a newer aria2 the user picked.
function findAria2() {
  const saved = currentSettings().aria2Path
  if (typeof saved === 'string' && saved.length > 0 && fs.existsSync(saved)) return saved

  const candidates = [
    path.join(app.getAppPath(), 'aria2c.exe'),
    path.join(ROOT, 'tools', 'aria2c.exe'),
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

function jobDirectory(job) {
  return path.join(currentSettings().stagingDir, job.id)
}

/** Whether two folders are the same one, however the slashes fell (C:/x and C:\\x are one folder). */
function sameFolder(a, b) {
  const first = String(a || '').trim()
  const second = String(b || '').trim()
  if (first.length === 0 || second.length === 0) return false
  return path.resolve(first).toLowerCase() === path.resolve(second).toLowerCase()
}

/**
 * The games folder or pool a job's finished files are filed into: the one chosen when it was added,
 * as long as it is still one of the family's folders. A pool removed since then costs the choice,
 * not the download, so it falls back to the games folder.
 */
function destinationRoot(job) {
  return paths.romRoots().find((root) => sameFolder(root, job.folder)) || currentSettings().romsRoot
}

async function startAria2() {
  if (aria2State.running) return aria2State

  const binary = findAria2()
  if (binary === null) {
    aria2State = { running: false, error: 'aria2c.exe was not found. Choose it in Folders to start the engine.', version: null }
    return aria2State
  }

  const { rpcPort, stagingDir } = currentSettings()
  const secret = randomBytes(12).toString('hex')
  fs.mkdirSync(stagingDir, { recursive: true })

  aria2Process = spawn(binary, [
    '--enable-rpc',
    `--rpc-listen-port=${rpcPort}`,
    `--rpc-secret=${secret}`,
    '--rpc-listen-all=false',
    '--continue=true',
    '--seed-time=0',
    '--bt-save-metadata=false',
    `--dir=${stagingDir}`,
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

function buildState() {
  return {
    settings: currentSettings(),
    coreVersion: core.platforms.coreVersion(),
    aria2: { ...aria2State, binary: findAria2() },
    // The games folder and every pool, so the window can offer where a download lands.
    folders: paths.romRoots().map((folder, index) => ({ path: folder, primary: index === 0 })),
    platforms: core.platforms.all().map((platform) => ({ slug: platform.slug, name: platform.name, category: platform.category })),
    jobs: currentJobs(),
  }
}

/** One poll: active jobs get progress, finished ones get routed into their platform folder. */
async function poll() {
  if (aria2Client === null || !aria2State.running) return

  try {
    const keys = ['gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'errorMessage', 'files']
    const active = await aria2Client.tellActive(keys)
    const stopped = await aria2Client.tellStopped(0, 50, keys)
    const byGid = new Map([...active, ...stopped].map((status) => [status.gid, status]))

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

      if (nextStatus === 'error' && job.error !== (status.errorMessage || 'aria2 reported an error')) {
        job.error = status.errorMessage || 'aria2 reported an error'
        changed = true
      }

      if (nextStatus === 'complete' && job.routedTo === null) {
        const files = (status.files || []).map((file) => file.path).filter((file) => typeof file === 'string' && file.length > 0)
        job.files = files

        const results = []
        for (const file of files) {
          results.push(await queue.routeFile({ filePath: file, romsRoot: destinationRoot(job), slug: job.slug }))
        }

        const routed = results.find((result) => result.routed)
        // The platform the file actually landed in, so the row's badge names it rather than the source.
        if (routed) job.slug = routed.slug
        job.routedTo = routed ? routed.target : null
        job.routeNote = routed ? `Filed under ${routed.slug}` : (results[0]?.reason ?? 'Nothing to route.')
        // What the window can offer when the extension alone does not decide the platform.
        job.candidates = routed ? [] : (results[0]?.candidates ?? [])
        changed = true
      }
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

    const keys = { roms: 'romsRoot', staging: 'stagingDir' }
    if (!Object.prototype.hasOwnProperty.call(keys, kind)) throw new Error(`Unknown folder "${kind}".`)

    const result = await dialog.showOpenDialog(mainWindow, {
      title: kind === 'roms' ? 'Choose the ROM root' : 'Choose the staging folder',
      defaultPath: currentSettings()[keys[kind]],
      properties: ['openDirectory', 'createDirectory'],
    })

    if (result.canceled || result.filePaths.length === 0) return { state: buildState(), file: null }
    // The games folder is shared with the rest of NetShell; the staging folder is this app's own.
    if (kind === 'roms') paths.write({ romsRoot: result.filePaths[0] })
    else saveSettings({ [keys[kind]]: result.filePaths[0] })
    return { state: buildState(), file: null }
  })

  ipcMain.handle('dl:set-token', (_event, token) => {
    saveSettings({ realDebridToken: String(token ?? '').trim() })
    return buildState()
  })

  ipcMain.handle('dl:add', async (_event, payload = {}) => {
    if (!aria2State.running || aria2Client === null) throw new Error('Start the aria2 engine first.')

    const source = await queue.toSource(payload.source)
    const id = `job-${Date.now()}-${randomBytes(2).toString('hex')}`
    const slug = typeof payload.slug === 'string' && payload.slug.length > 0 ? payload.slug : null
    const folder = paths.romRoots().find((root) => sameFolder(root, payload.folder))
    const job = {
      id,
      name: source.name,
      kind: source.kind,
      source: payload.source,
      slug,
      // Where a finished file lands: the games folder, or one of its drive pools.
      folder: folder || currentSettings().romsRoot,
      gid: null,
      status: 'adding',
      bytesDone: 0,
      bytesTotal: 0,
      speed: 0,
      error: null,
      routedTo: null,
      routeNote: null,
      addedAt: new Date().toISOString(),
    }

    currentJobs().unshift(job)
    saveJobs()

    const token = currentSettings().realDebridToken
    let uri = source.uri

    if (source.kind === 'http' && typeof token === 'string' && token.length > 0) {
      try {
        const resolved = await queue.unrestrictLink(uri, token)
        uri = resolved.url
        if (resolved.fileName) job.name = resolved.fileName
        if (resolved.size) job.bytesTotal = resolved.size
      } catch (error) {
        // Only "this host is not Real-Debrid's" leaves the link as it came. A bad token, a blocked
        // IP, a dead or forbidden file fails the job here: handing aria2 the hoster page would
        // save an HTML error as a ROM and report success.
        if (!queue.isUnsupportedHoster(error)) {
          job.status = 'error'
          job.error = `Real-Debrid: ${error.message}`
          saveJobs()
          publish()
          return buildState()
        }
      }
    }

    publish()

    const options = { dir: jobDirectory(job) }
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
    return buildState()
  })

  /** Files a finished download the user has now assigned a platform to. */
  ipcMain.handle('dl:route', async (_event, id, slug) => {
    const job = currentJobs().find((candidate) => candidate.id === id)
    if (job === undefined) return buildState()
    if (!core.platforms.isKnownSlug(slug)) throw new Error(`"${slug}" is not in the platform table.`)

    const files = Array.isArray(job.files) && job.files.length > 0 ? job.files : []
    if (files.length === 0) throw new Error('That job has no finished files to file.')

    const results = []
    for (const file of files) {
      results.push(await queue.routeFile({ filePath: file, romsRoot: destinationRoot(job), slug }))
    }

    const routed = results.find((result) => result.routed)
    job.slug = slug
    job.routedTo = routed ? routed.target : null
    job.routeNote = routed ? `Filed under ${routed.slug}` : (results[0]?.reason ?? 'Nothing to route.')
    job.candidates = routed ? [] : (results[0]?.candidates ?? [])
    saveJobs()
    return buildState()
  })

  /** Moves a queued job's destination, while its files have not been filed yet. */
  ipcMain.handle('dl:set-folder', (_event, id, folder) => {
    const job = currentJobs().find((candidate) => candidate.id === id)
    if (job === undefined) return buildState()

    const chosen = paths.romRoots().find((root) => sameFolder(root, folder))
    if (chosen === undefined) throw new Error('That is not the games folder or one of its pools.')
    if (job.routedTo !== null) throw new Error(`${job.name} has already been filed in ${job.folder}.`)

    job.folder = chosen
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
    }

    jobs = currentJobs().filter((candidate) => candidate.id !== id)
    saveJobs()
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
          coreLine: document.getElementById('core-line').textContent,
          rows: document.querySelectorAll('.job').length,
          platformOptions: document.querySelectorAll('#platform option').length,
          addDisabled: document.getElementById('add').disabled,
        })`,
      )
    } catch (error) {
      errors.push(`executeJavaScript: ${error.message}`)
    }

    const state = buildState()
    process.stdout.write(
      `${JSON.stringify({
        ok: errors.length === 0,
        coreVersion: state.coreVersion,
        romsRoot: state.settings.romsRoot,
        aria2Binary: state.aria2.binary,
        aria2Running: state.aria2.running,
        jobs: state.jobs.length,
        platforms: state.platforms.length,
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

  createWindow()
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

app.on('before-quit', stopAria2)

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
