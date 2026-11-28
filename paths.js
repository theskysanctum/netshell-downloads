'use strict'

// The games and emulators folders the whole family shares.
//
// These programs are built and shipped on their own, so this is not a module they share: it is the
// same few lines reading the one file the shell writes, the way each already reads the shell's
// accent colour. Settings → Advanced owns that file — the games folder, any number of drive pools
// and the emulators folder — so a folder on another drive changes where the store installs and what
// the library reads, rather than only what one window shows. Only the paths are shared; everything
// else stays in each program's own userData file.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { app } = require('electron')

function defaults() {
  const home = os.homedir()
  return {
    romsRoot: path.join(home, 'NetShell', 'ROMs'),
    emulatorsRoot: path.join(home, 'NetShell', 'Emulators'),
    pools: [],
  }
}

/** The shell's shared settings file, whichever NetShell program is asking. */
function file() {
  return path.join(app.getPath('appData'), 'netshell', 'gaming.json')
}

function absolute(value) {
  const text = String(value || '').trim()
  return text.length === 0 ? '' : path.resolve(text)
}

function normalize(settings = {}) {
  const base = defaults()
  const romsRoot = absolute(settings.romsRoot) || base.romsRoot
  const pools = []
  for (const folder of Array.isArray(settings.pools) ? settings.pools : []) {
    const target = absolute(folder)
    if (target.length === 0) continue
    if (target.toLowerCase() === romsRoot.toLowerCase()) continue
    if (pools.some((pool) => pool.toLowerCase() === target.toLowerCase())) continue
    pools.push(target)
  }
  return {
    romsRoot,
    emulatorsRoot: absolute(settings.emulatorsRoot) || base.emulatorsRoot,
    pools,
  }
}

function persist(settings) {
  fs.mkdirSync(path.dirname(file()), { recursive: true })
  fs.writeFileSync(file(), `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
  return settings
}

/** The file as written, or an empty object when it has never been written or cannot be read. */
function stored() {
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8'))
    return raw !== null && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

// The folders each program saved before this file existed: the store's installRoot and the romsRoot
// it wired MAME with, and a romsRoot in the library, the config and the downloads. A key the shared
// file has not answered yet is taken from the first of those that has one; once written, no key is
// missing again, so the import happens once per machine and a shared value always wins.
const LEGACY = [
  { program: 'NetShell ROMs', file: 'roms.json', keys: { romsRoot: 'romsRoot' } },
  { program: 'NetShell Downloads', file: 'downloads.json', keys: { romsRoot: 'romsRoot' } },
  { program: 'NetShell Store', file: 'store.json', keys: { emulatorsRoot: 'installRoot', romsRoot: 'romsRoot' } },
  { program: 'NetShell Setup', file: 'setup.json', keys: { romsRoot: 'romsRoot' } },
]

function legacyFolders() {
  const found = {}
  for (const entry of LEGACY) {
    let saved
    try {
      saved = JSON.parse(fs.readFileSync(path.join(app.getPath('appData'), entry.program, entry.file), 'utf8'))
    } catch {
      continue
    }
    for (const [sharedKey, savedKey] of Object.entries(entry.keys)) {
      const value = saved && typeof saved[savedKey] === 'string' ? saved[savedKey].trim() : ''
      if (found[sharedKey] === undefined && value.length > 0) found[sharedKey] = value
    }
  }
  return found
}

function read() {
  const raw = stored()
  const missing = ['romsRoot', 'emulatorsRoot'].filter((key) => !String(raw[key] || '').trim())
  if (missing.length === 0) return normalize(raw)

  const found = legacyFolders()
  const patch = {}
  for (const key of missing) {
    if (found[key] !== undefined) patch[key] = found[key]
  }
  if (Object.keys(patch).length === 0) return normalize(raw)

  return persist(normalize({ ...raw, ...patch }))
}

function write(patch = {}) {
  return persist(normalize({ ...read(), ...patch }))
}

/** Every folder the ROM library reads: the games folder first, then the pools. */
function romRoots(settings = read()) {
  return [settings.romsRoot, ...settings.pools]
}

/** Where an emulator may be installed: one level into the emulators folder, then the folder itself. */
function emulatorRoots(settings = read()) {
  const roots = []
  try {
    for (const entry of fs.readdirSync(settings.emulatorsRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) roots.push(path.join(settings.emulatorsRoot, entry.name))
    }
  } catch {
    // Not created yet: the folder below is still where an install would land.
  }
  roots.push(settings.emulatorsRoot)
  return roots
}

module.exports = { defaults, file, read, write, normalize, romRoots, emulatorRoots }
