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

const { app, BrowserWindow, dialog, ipcMain, Notification, safeStorage } = require('electron')
const { spawn } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

const core = require('./vendor/netshell-core')
const paths = require('./paths')
const queue = require('./queue')

const SMOKE = process.argv.includes('--smoke')
const ROOT = path.join(os.homedir(), 'NetShell')
const POLL_MS = 1500
const ARIA2_START_TIMEOUT_MS = 6000
// How often free space per folder is looked at again (pools fill slowly), and how long a retry waits.
const SPACES_MS = 15000
const RETRY_WAIT_MS = 5000
const MAX_ATTEMPTS = 3
// The choice that is worked out when a download is added rather than picked: the roomiest folder.
const MOST_FREE = '__most'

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
    // aria2's own queue depth, and whether a finished file is worth a toast.
    maxConcurrent: 5,
    notify: true,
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

  const { rpcPort, stagingDir, maxConcurrent } = currentSettings()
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
    `--max-concurrent-downloads=${Math.min(20, Math.max(1, Number(maxConcurrent) || 5))}`,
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

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}

// Free space per folder, looked up on a timer: pools exist for space, so the number belongs in the
// picker rather than in a separate dialog.
let spaces = new Map()
let lastSpacesAt = 0

async function refreshSpaces() {
  const next = new Map()
  for (const root of paths.romRoots()) {
    try {
      const stat = await fsp.statfs(root)
      next.set(root, Number(stat.bavail) * Number(stat.bsize))
    } catch {
      next.set(root, null)
    }
  }
  spaces = next
}

/** The folder with the most room left, for the "most free space" choice. */
function mostFreeRoot() {
  let best = null
  for (const root of paths.romRoots()) {
    const free = spaces.get(root)
    if (typeof free !== 'number') continue
    if (best === null || free > best.free) best = { root, free }
  }
  return best === null ? currentSettings().romsRoot : best.root
}

/**
 * Deletes a job's staging folder. aria2 holds the files of a finished download open until it is told
 * to forget the result, so it is told first, and a folder it still claims is left for the next try
 * rather than failing the whole clear.
 */
async function discardStaging(job) {
  if (job.gid !== null && aria2Client !== null && aria2State.running) {
    try {
      await aria2Client.removeDownloadResult(job.gid)
    } catch {
      // Already forgotten by aria2.
    }
  }
  try {
    fs.rmSync(jobDirectory(job), { recursive: true, force: true })
  } catch {
    // Windows can still hold a handle for a moment; the row is gone and the folder can be cleared later.
  }
}

function sizeOf(file) {
  try {
    return fs.statSync(file).size
  } catch {
    return 0
  }
}

function announce(job) {
  if (currentSettings().notify === false) return
  if (typeof Notification !== 'function' || !Notification.isSupported()) return
  try {
    new Notification({ title: job.slug ? `${job.name} → ${job.slug}` : job.name, body: job.routeNote || 'Finished.' }).show()
  } catch {
    // A toast is never worth failing a download over.
  }
}

/**
 * Files a finished job: an archive is unpacked first, then every ROM inside is placed under its own
 * platform folder, so a torrent of two platforms is not forced into one. A file already there with
 * the same name and size is left alone, and a folder without room is left untouched rather than
 * half filled.
 */
async function fileJob(job, slug = job.slug) {
  const root = destinationRoot(job)
  const files = Array.isArray(job.files) ? job.files : []
  const unpacked = []
  const problems = []

  for (const file of files) {
    if (!queue.isArchive(file)) {
      unpacked.push(file)
      continue
    }
    try {
      unpacked.push(...(await queue.expandArchive(file, path.join(jobDirectory(job), 'unpacked'))))
    } catch (error) {
      problems.push(`Could not unpack ${path.basename(file)}: ${error.message}`)
    }
  }

  if (unpacked.length === 0) {
    job.routedTo = null
    job.routeNote = problems[0] ?? 'Nothing arrived to file.'
    job.candidates = []
    return
  }

  const needed = unpacked.reduce((sum, file) => sum + sizeOf(file), 0)
  const free = spaces.get(root)
  if (typeof free === 'number' && needed > free) {
    job.routedTo = null
    job.routeNote = `Not enough room in ${root}: ${formatBytes(needed)} to file, ${formatBytes(free)} free. The files are still in staging.`
    job.candidates = []
    return
  }

  const results = []
  for (const file of unpacked) {
    results.push(await queue.routeFile({ filePath: file, romsRoot: root, slug }))
  }

  const landed = results.filter((result) => result.routed)
  const slugs = [...new Set(landed.map((result) => result.slug).filter(Boolean))]
  const duplicates = landed.filter((result) => result.duplicate)
  const renamed = landed.filter((result) => result.renamed)

  job.files = unpacked
  job.platforms = slugs
  if (slugs.length === 1) job.slug = slugs[0]
  job.routedTo = landed.length > 0 ? landed[0].target : null
  job.candidates = landed.length === 0 ? (results[0]?.candidates ?? []) : []

  if (landed.length === 0) {
    job.routeNote = problems[0] ?? results[0]?.reason ?? 'Nothing to route.'
    return
  }

  const parts = [
    slugs.length === 1
      ? `${landed.length > 1 ? `${landed.length} files filed` : 'Filed'} under ${slugs[0]}`
      : `Filed ${landed.length} files under ${slugs.join(', ')}`,
  ]
  if (duplicates.length > 0) parts.push(`${duplicates.length} already there`)
  if (renamed.length > 0) parts.push(`${renamed.length} renamed to avoid a clash`)
  if (problems.length > 0) parts.push(problems[0])
  job.routeNote = parts.join(' · ')
}

/** Puts a failed job back into aria2 once its wait is over. */
async function retryJob(job) {
  job.retryAt = null
  try {
    job.gid = await aria2Client.addUri(job.uri ?? job.source, { dir: jobDirectory(job) })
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
    coreVersion: core.platforms.coreVersion(),
    aria2: { ...aria2State, binary: findAria2() },
    // The games folder and every pool, so the window can offer where a download lands, with the room
    // each has left.
    folders: paths.romRoots().map((folder, index) => ({ path: folder, primary: index === 0, free: spaces.get(folder) ?? null })),
    platforms: core.platforms.all().map((platform) => ({ slug: platform.slug, name: platform.name, category: platform.category })),
    jobs: currentJobs(),
  }
}

/** One poll: active jobs get progress, finished ones get routed into their platform folder. */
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

      if (nextStatus === 'complete' && job.routedTo === null) {
        job.files = (status.files || [])
          .map((file) => file.path)
          .filter((file) => typeof file === 'string' && file.length > 0)
        await fileJob(job)
        if (job.routedTo !== null) announce(job)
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

    if (Date.now() - lastSpacesAt > SPACES_MS) {
      lastSpacesAt = Date.now()
      await refreshSpaces()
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
    writeToken(token)
    return buildState()
  })

  ipcMain.handle('dl:add', async (_event, payload = {}) => {
    // Starting the engine is this app's job, not a step to remember: Add works from a cold start.
    if (!aria2State.running || aria2Client === null) await startAria2()
    if (!aria2State.running || aria2Client === null) {
      throw new Error(aria2State.error ?? 'The aria2 engine is not running.')
    }

    // A download added before the folder list has been measured still lands somewhere sensible.
    if (payload.folder === MOST_FREE && spaces.size === 0) await refreshSpaces()

    const source = await queue.toSource(payload.source)
    const id = `job-${Date.now()}-${randomBytes(2).toString('hex')}`
    const slug = typeof payload.slug === 'string' && payload.slug.length > 0 ? payload.slug : null
    const wanted = payload.folder === MOST_FREE ? mostFreeRoot() : payload.folder
    const folder = paths.romRoots().find((root) => sameFolder(root, wanted))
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
      // The link aria2 was given, kept so a retry asks for the same file without Real-Debrid again.
      uri: source.uri ?? null,
      attempts: 0,
      retryAt: null,
      speedLimit: 0,
      paused: false,
      platforms: [],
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

    // The platform the user picked wins for every file, archives included.
    await fileJob(job, slug)
    if (job.routedTo !== null) announce(job)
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

  /** Forgets the finished and failed rows, and the staging folders they left behind. */
  ipcMain.handle('dl:clear-finished', async () => {
    const keep = []
    for (const job of currentJobs()) {
      if (job.status === 'complete' || job.status === 'error') {
        await discardStaging(job)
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
    }

    jobs = currentJobs().filter((candidate) => candidate.id !== id)
    saveJobs()
    await discardStaging(job)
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

  migrateToken()
  refreshSpaces()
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
