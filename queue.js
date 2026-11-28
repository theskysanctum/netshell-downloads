'use strict'

// The download engine, in plain Node so it can be exercised against a fake aria2 without Electron.
//
// aria2c does the transfer and holds the queue: this module only speaks its JSON-RPC, takes
// http(s) links, magnets and .torrent files (aria2 handles all three itself), and moves finished
// ROMs into <ROM root>/<slug> using the core's platform table. Real-Debrid is optional: a hoster
// link is unrestrict-ed to a direct URL first, and the resolved URL is what aria2 is given.

const { spawn } = require('node:child_process')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')

const core = require('./vendor/netshell-core')

const REALDEBRID_API = 'https://api.real-debrid.com/rest/1.0'

/** One aria2 instance's JSON-RPC, with the token prepended the way aria2 expects it. */
class Aria2Client {
  constructor({ port, secret = null, host = '127.0.0.1', fetchImpl = fetch }) {
    this.port = port
    this.secret = secret
    this.host = host
    this.fetchImpl = fetchImpl
    this.nextId = 1
  }

  async call(method, params = []) {
    const token = typeof this.secret === 'string' && this.secret.length > 0 ? [`token:${this.secret}`] : []
    const body = { jsonrpc: '2.0', id: `netshell-${this.nextId++}`, method, params: [...token, ...params] }

    const response = await this.fetchImpl(`http://${this.host}:${this.port}/jsonrpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

    // aria2 answers a JSON-RPC error with HTTP 400, so the body has to be read before the status is
    // judged: "GID ... is not found" is a far better message than "HTTP 400".
    const payload = await response.json().catch(() => null)
    if (payload === null) throw new Error(`aria2 RPC answered HTTP ${response.status}`)
    if (payload.error) throw new Error(`aria2: ${payload.error.message} (${payload.error.code})`)
    if (!response.ok) throw new Error(`aria2 RPC answered HTTP ${response.status}`)
    return payload.result
  }

  addUri(uri, options = {}) {
    return this.call('aria2.addUri', [[uri], options])
  }

  addTorrent(base64, options = {}) {
    return this.call('aria2.addTorrent', [base64, [], options])
  }

  tellStatus(gid, keys = null) {
    return keys === null ? this.call('aria2.tellStatus', [gid]) : this.call('aria2.tellStatus', [gid, keys])
  }

  tellActive(keys = null) {
    return keys === null ? this.call('aria2.tellActive') : this.call('aria2.tellActive', [keys])
  }

  /** Queued and paused downloads live here, not in tellActive or tellStopped. */
  tellWaiting(offset = 0, total = 100, keys = null) {
    return keys === null ? this.call('aria2.tellWaiting', [offset, total]) : this.call('aria2.tellWaiting', [offset, total, keys])
  }

  tellStopped(offset = 0, total = 100, keys = null) {
    return keys === null ? this.call('aria2.tellStopped', [offset, total]) : this.call('aria2.tellStopped', [offset, total, keys])
  }

  remove(gid) {
    return this.call('aria2.forceRemove', [gid])
  }

  /** Lets aria2 forget a finished download, which also lets go of the files it kept open. */
  removeDownloadResult(gid) {
    return this.call('aria2.removeDownloadResult', [gid])
  }

  pause(gid) {
    return this.call('aria2.pause', [gid])
  }

  unpause(gid) {
    return this.call('aria2.unpause', [gid])
  }

  pauseAll() {
    return this.call('aria2.pauseAll')
  }

  unpauseAll() {
    return this.call('aria2.unpauseAll')
  }

  changeOption(gid, options) {
    return this.call('aria2.changeOption', [gid, options])
  }

  changeGlobalOption(options) {
    return this.call('aria2.changeGlobalOption', [options])
  }

  /** Moves a download within aria2's own queue, so "up" means sooner rather than only higher. */
  changePosition(gid, position, how = 'POS_SET') {
    return this.call('aria2.changePosition', [gid, position, how])
  }

  version() {
    return this.call('aria2.getVersion')
  }
}

/** .torrent on disk becomes the base64 aria2.addTorrent wants; everything else is a URI. */
async function toSource(source) {
  const trimmed = String(source ?? '').trim()
  if (trimmed.length === 0) throw new Error('A link, magnet or .torrent path is required.')

  if (trimmed.toLowerCase().endsWith('.torrent') && fs.existsSync(trimmed)) {
    const bytes = await fsp.readFile(trimmed)
    return { kind: 'torrent', name: path.basename(trimmed), base64: bytes.toString('base64') }
  }

  if (trimmed.startsWith('magnet:')) return { kind: 'magnet', name: 'magnet link', uri: trimmed }
  if (/^https?:\/\//i.test(trimmed)) return { kind: 'http', name: trimmed.split('/').pop() || trimmed, uri: trimmed }

  throw new Error('That is neither an http(s) link, a magnet nor an existing .torrent file.')
}

/** Real-Debrid's own error codes for /unrestrict/link, as far as this app reacts to them. */
const UNSUPPORTED_HOSTER = 26

class UnrestrictError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'UnrestrictError'
    this.code = code
  }
}

/**
 * Real-Debrid unrestrict: one hoster link in, one direct link out. Only called when the user has
 * saved a token, and never for magnets.
 *
 * A refusal is an UnrestrictError carrying Real-Debrid's own error code, so the caller can tell
 * "this host was never ours" (26) apart from "your token is bad" (8), "wrong IP" (22) or
 * "file gone" (23-25). Only the first is a link worth downloading as given.
 */
async function unrestrictLink(hosterUrl, token, { fetchImpl = fetch } = {}) {
  if (typeof token !== 'string' || token.length === 0) throw new UnrestrictError('no token saved', 8)

  const response = await fetchImpl(`${REALDEBRID_API}/unrestrict/link`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ link: hosterUrl }).toString(),
  })

  let payload = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }

  if (!response.ok || payload === null || typeof payload.download !== 'string') {
    const code = Number(payload?.error_code ?? 0)
    const reason = payload?.error ? String(payload.error) : `HTTP ${response.status}`
    throw new UnrestrictError(`${reason}${code > 0 ? ` (${code})` : ''}`, code)
  }

  return { url: payload.download, fileName: payload.filename || null, size: payload.filesize || null }
}

/** True only for "this hoster is not Real-Debrid's", the one case a direct link is still right. */
function isUnsupportedHoster(error) {
  return error instanceof UnrestrictError && error.code === UNSUPPORTED_HOSTER
}

/**
 * Where a finished file belongs: the slug the user chose for the job, or — when they left it on
 * auto — the single platform whose known dumps include the extension. Ambiguous extensions (.iso,
 * .zip) stay where they are and come back with the candidates, never a guess.
 */
function destinationFor(fileName, romsRoot, slug = null) {
  const extension = path.extname(fileName).toLowerCase()

  if (typeof slug === 'string' && slug.length > 0) {
    return { slug, folder: core.platforms.romFolder(romsRoot, slug), candidates: [] }
  }

  const candidates = core.platforms.findByExtension(extension).map((platform) => platform.slug)
  if (candidates.length === 1) {
    return { slug: candidates[0], folder: core.platforms.romFolder(romsRoot, candidates[0]), candidates }
  }

  return { slug: null, folder: null, candidates }
}

/** An unused name in a folder: a second copy becomes "Game (2).gba" rather than replacing the first. */
async function unusedName(folder, name) {
  const extension = path.extname(name)
  const stem = name.slice(0, name.length - extension.length)
  for (let copy = 2; copy < 100; copy += 1) {
    const candidate = path.join(folder, `${stem} (${copy})${extension}`)
    if (!fs.existsSync(candidate)) return candidate
  }
  return path.join(folder, `${stem} (${Date.now()})${extension}`)
}

/** Moves a finished file into its platform folder. Returns what happened, never throws on "no". */
async function routeFile({ filePath, romsRoot, slug = null }) {
  const name = path.basename(filePath)

  if (!fs.existsSync(filePath)) return { routed: false, reason: `${name} is not on disk yet.`, candidates: [] }

  const destination = destinationFor(name, romsRoot, slug)
  if (destination.folder === null) {
    return {
      routed: false,
      reason: destination.candidates.length === 0
        ? `${path.extname(name) || 'That file'} is not a format any platform knows.`
        : `Pick a platform: ${destination.candidates.slice(0, 5).join(', ')}${destination.candidates.length > 5 ? ', …' : ''}`,
      candidates: destination.candidates,
    }
  }

  await fsp.mkdir(destination.folder, { recursive: true })

  // The same file already there is not copied over again; a different file under the same name keeps
  // both, because a pool makes two copies of a game possible in a way a single folder did not.
  const wanted = path.join(destination.folder, name)
  if (fs.existsSync(wanted)) {
    const [mine, theirs] = await Promise.all([fsp.stat(filePath), fsp.stat(wanted)])
    if (mine.size === theirs.size) {
      await fsp.rm(filePath, { force: true })
      return { routed: true, slug: destination.slug, target: wanted, duplicate: true, candidates: destination.candidates }
    }
    const renamed = await unusedName(destination.folder, name)
    await fsp.rename(filePath, renamed)
    return { routed: true, slug: destination.slug, target: renamed, renamed: true, candidates: destination.candidates }
  }

  await fsp.rename(filePath, wanted)
  return { routed: true, slug: destination.slug, target: wanted, candidates: destination.candidates }
}

/** Archives a job may hand over: unpacked into staging, then each ROM inside is filed on its own. */
const ARCHIVES = new Set(['.zip'])

function isArchive(filePath) {
  return ARCHIVES.has(path.extname(String(filePath || '')).toLowerCase())
}

async function walk(dir) {
  const found = []
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) found.push(...(await walk(full)))
    else found.push(full)
  }
  return found
}

/**
 * A .zip of ROMs becomes the ROMs themselves, using Windows' own Expand-Archive so no archiver has to
 * be bundled. Files that are not ROMs come back too; routing leaves them in staging with a note.
 */
async function expandArchive(filePath, into) {
  const quote = (value) => `'${String(value).replace(/'/g, "''")}'`
  await fsp.mkdir(into, { recursive: true })
  await new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `Expand-Archive -LiteralPath ${quote(filePath)} -DestinationPath ${quote(into)} -Force`],
      { stdio: 'ignore', windowsHide: true },
    )
    child.on('error', reject)
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Expand-Archive stopped with code ${code}`))))
  })
  return walk(into)
}

module.exports = {
  REALDEBRID_API,
  ARCHIVES,
  isArchive,
  expandArchive,
  UNSUPPORTED_HOSTER,
  UnrestrictError,
  Aria2Client,
  toSource,
  unrestrictLink,
  isUnsupportedHoster,
  destinationFor,
  routeFile,
}
