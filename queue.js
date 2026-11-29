'use strict'

// The download engine, in plain Node so it can be exercised against a fake aria2 without Electron.
//
// aria2c does the transfer and holds the queue: this module only speaks its JSON-RPC, takes the
// links a user copies (http(s) and magnets; aria2 follows a .torrent it is handed), and turns a
// copied hoster page into a direct link through Real-Debrid when a token is saved.
//
// Nothing here knows what a ROM is: a download is a file, and it stays where aria2 put it.

const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')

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

/**
 * The link inside whatever was copied. A copied line is often a link with a title around it ("Some
 * Game - https://…"), so the first link is taken out of the text rather than requiring the text to
 * be nothing but a link; trailing punctuation from prose is trimmed.
 */
function linkFromText(text) {
  const value = String(text ?? '').trim()
  if (value.length === 0) return ''
  const match = /(https?:\/\/[^\s"'<>]+|magnet:\?[^\s"'<>]+)/i.exec(value)
  if (match === null) return ''
  return match[1].replace(/[)\]},.;]+$/, '')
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

module.exports = {
  REALDEBRID_API,
  UNSUPPORTED_HOSTER,
  UnrestrictError,
  Aria2Client,
  linkFromText,
  toSource,
  unrestrictLink,
  isUnsupportedHoster,
}
