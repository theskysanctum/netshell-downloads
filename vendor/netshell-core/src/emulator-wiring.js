'use strict'

// Emulator detection plus the config wiring that makes a fresh emulator install usable: point its
// BIOS/firmware folder at NetShell's shared BIOS root, point RetroArch's system_directory and cores
// folder at it, and push a RetroAchievements login into every emulator that supports one.
//
// Every step is idempotent and per-emulator: a missing or locked config for one emulator does not
// stop the others, and running the same pass twice changes no file the second time.
//
// What is deliberately NOT wired (the same judgement the predecessor code recorded, not guesses):
//   Dolphin, Xenia   need no BIOS/firmware at all
//   Cemu, Azahar, Vita3K, RPCS3, Supermodel, xemu   no single settable directory, or the exact
//   config key/location could not be confirmed against an authoritative source. Wiring those
//   would fail silently, which is worse than leaving them alone.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const configFile = require('./config-file')
const platforms = require('./platforms')

const EMULATORS = [
  {
    id: 'retroarch',
    name: 'RetroArch',
    exeNames: ['retroarch.exe'],
    dirNames: ['RetroArch-Win64', 'RetroArch', 'retroarch'],
    bios: true,
    achievements: true,
  },
  {
    id: 'pcsx2',
    name: 'PCSX2',
    exeNames: ['pcsx2-qt.exe', 'pcsx2.exe'],
    dirNames: ['PCSX2'],
    bios: true,
    achievements: true,
  },
  {
    id: 'duckstation',
    name: 'DuckStation',
    exeNames: ['duckstation-qt-x64-ReleaseLTCG.exe', 'duckstation-qt-x64-Release.exe', 'duckstation.exe'],
    dirNames: ['DuckStation'],
    bios: true,
    achievements: false,
  },
  {
    id: 'melonds',
    name: 'melonDS',
    exeNames: ['melonDS.exe'],
    dirNames: ['melonDS'],
    bios: true,
    achievements: false,
  },
  {
    id: 'mame',
    name: 'MAME',
    exeNames: ['mame.exe'],
    dirNames: ['mame', 'MAME'],
    bios: true,
    achievements: false,
  },
  {
    id: 'dolphin',
    name: 'Dolphin',
    exeNames: ['Dolphin.exe'],
    dirNames: ['Dolphin-x64', 'Dolphin'],
    bios: false,
    achievements: true,
  },
]

function defaultDocumentsDirectory() {
  return path.join(os.homedir(), 'Documents')
}

function defaultAppDataDirectory() {
  return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
}

/** Steam library roots, read from Steam's own libraryfolders.vdf when present. */
function steamRoots(env = process.env) {
  const candidates = [
    env['ProgramFiles(x86)'] && path.join(env['ProgramFiles(x86)'], 'Steam'),
    env.ProgramFiles && path.join(env.ProgramFiles, 'Steam'),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Steam'),
  ].filter(Boolean)

  const roots = []
  const seen = new Set()

  const add = (steamDir) => {
    const common = path.join(steamDir, 'steamapps', 'common')
    if (!seen.has(common.toLowerCase()) && fs.existsSync(common)) {
      seen.add(common.toLowerCase())
      roots.push(common)
    }
  }

  for (const steamDir of candidates) {
    if (!fs.existsSync(steamDir)) continue
    add(steamDir)

    const vdf = path.join(steamDir, 'steamapps', 'libraryfolders.vdf')
    let text = null
    try {
      text = fs.readFileSync(vdf, 'utf8')
    } catch {
      continue
    }

    for (const match of text.matchAll(/"path"\s+"([^"]+)"/g)) {
      add(match[1].replace(/\\\\/g, '\\'))
    }
  }

  return roots
}

function searchRoots({ env = process.env, extraRoots = [] } = {}) {
  const roots = [
    env.ProgramFiles,
    env['ProgramFiles(x86)'],
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs'),
    env.LOCALAPPDATA,
    env.USERPROFILE,
    ...extraRoots,
    ...steamRoots(env),
  ].filter(Boolean)

  const unique = []
  const seen = new Set()
  for (const root of roots) {
    const key = path.resolve(root).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(root)
  }

  return unique
}

/**
 * Finds the emulators that are actually installed.
 *
 * overrides ({ id: exePath }) wins, then the usual install roots and Steam libraries are searched
 * for each emulator's known directory and executable names. Anything installed somewhere else is
 * meant to be picked by hand in the app, not guessed here.
 */
function detectEmulators({ overrides = {}, extraRoots = [], env = process.env } = {}) {
  const roots = searchRoots({ env, extraRoots })

  return EMULATORS.map((definition) => {
    const overridden = overrides[definition.id]
    if (typeof overridden === 'string' && overridden.length > 0 && fs.existsSync(overridden)) {
      return describe(definition, overridden)
    }

    for (const root of roots) {
      for (const dirName of definition.dirNames) {
        for (const exeName of definition.exeNames) {
          const candidate = path.join(root, dirName, exeName)
          if (fs.existsSync(candidate)) return describe(definition, candidate)
        }
      }
    }

    return null
  }).filter(Boolean)
}

function describe(definition, exePath) {
  return {
    id: definition.id,
    name: definition.name,
    exePath,
    installDir: path.dirname(exePath),
    bios: definition.bios,
    achievements: definition.achievements,
  }
}

function capabilityFor(id) {
  const definition = EMULATORS.find((emulator) => emulator.id === id)
  return definition ? { bios: definition.bios, achievements: definition.achievements } : null
}

function ensureDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true })
  return directory
}

function biosSubfolder(biosRoot, name) {
  return ensureDirectory(path.join(biosRoot, name))
}

/**
 * PCSX2 keeps PCSX2.ini under Documents unless a portable.ini sits next to the exe, in which case
 * it is inis/ beside the exe. Which one it is gets detected, never assumed - winget's default
 * install is the non-portable layout.
 */
function pcsx2InisDirectory(emulator, documentsDir) {
  const portable = fs.existsSync(path.join(emulator.installDir, 'portable.ini'))
  return portable
    ? path.join(emulator.installDir, 'inis')
    : path.join(documentsDir, 'PCSX2', 'inis')
}

/** Same portable-vs-Documents split for DuckStation, keyed on an empty portable.txt. */
function duckStationSettingsDirectory(emulator, documentsDir) {
  const portable = fs.existsSync(path.join(emulator.installDir, 'portable.txt'))
  return portable ? emulator.installDir : path.join(documentsDir, 'DuckStation')
}

function dolphinConfigDirectory(emulator, documentsDir, appDataDir) {
  if (fs.existsSync(path.join(emulator.installDir, 'portable.txt'))) {
    return path.join(emulator.installDir, 'User', 'Config')
  }

  const documents = path.join(documentsDir, 'Dolphin Emulator', 'Config')
  if (fs.existsSync(documents)) return documents

  const appData = path.join(appDataDir, 'Dolphin Emulator', 'Config')
  if (fs.existsSync(appData)) return appData

  return documents
}

/**
 * BIOS/firmware wiring for one emulator. Returns the list of files it looked at, each with
 * whether it actually changed, so an app can show "12 files, 2 updated".
 */
function wireBios(emulator, options = {}) {
  const biosRoot = options.biosRoot
  const romsRoot = options.romsRoot
  const documentsDir = options.documentsDir || defaultDocumentsDirectory()

  if (!biosRoot) throw new Error('A BIOS root is required to wire BIOS folders.')

  switch (emulator.id) {
    case 'retroarch': {
      // RetroArch's BIOS lookup is recursive, so system_directory points at the shared root, and
      // a RetroArch subfolder is just a conventionally named place for its own files.
      ensureDirectory(biosRoot)
      biosSubfolder(biosRoot, 'RetroArch')
      ensureDirectory(path.join(emulator.installDir, 'cores'))

      return [
        configFile.setFlatValue(path.join(emulator.installDir, 'retroarch.cfg'), 'system_directory', biosRoot),
      ]
    }

    case 'pcsx2': {
      const biosDir = biosSubfolder(biosRoot, 'PCSX2')
      const inisDir = ensureDirectory(pcsx2InisDirectory(emulator, documentsDir))
      return [configFile.setIniValue(path.join(inisDir, 'PCSX2.ini'), 'Folders', 'Bios', biosDir)]
    }

    case 'duckstation': {
      const biosDir = biosSubfolder(biosRoot, 'DuckStation')
      const settingsDir = ensureDirectory(duckStationSettingsDirectory(emulator, documentsDir))
      return [
        configFile.setIniValue(path.join(settingsDir, 'settings.ini'), 'BIOS', 'SearchDirectory', biosDir),
      ]
    }

    case 'melonds': {
      const biosDir = biosSubfolder(biosRoot, 'melonDS')
      const tomlPath = path.join(emulator.installDir, 'melonDS.toml')
      return [
        configFile.setTomlString(tomlPath, 'DS.BIOS9Path', path.join(biosDir, 'bios9.bin')),
        configFile.setTomlString(tomlPath, 'DS.BIOS7Path', path.join(biosDir, 'bios7.bin')),
        configFile.setTomlString(tomlPath, 'DS.FirmwarePath', path.join(biosDir, 'firmware.bin')),
      ]
    }

    case 'mame': {
      if (!romsRoot) throw new Error('A ROM root is required to wire MAME.')
      const biosDir = biosSubfolder(biosRoot, 'MAME')
      const romsDir = ensureDirectory(path.join(romsRoot, 'mame'))
      const iniPath = path.join(emulator.installDir, 'mame.ini')

      // MAME has no separate BIOS directory: arcade BIOS sets are searched in the same rompath
      // list, so both folders are appended to whatever the user already configured.
      const existing = configFile.getRawLineValue(iniPath, 'rompath') ?? ''
      const paths = existing
        .split(';')
        .map((entry) => entry.trim())
        .filter(Boolean)

      for (const required of [romsDir, biosDir]) {
        if (!paths.some((entry) => entry.toLowerCase() === required.toLowerCase())) paths.push(required)
      }

      return [configFile.setRawLineValue(iniPath, 'rompath', paths.join(';'))]
    }

    case 'dolphin':
      // Dolphin needs no BIOS/firmware for normal operation.
      return []

    default:
      return []
  }
}

/**
 * RetroAchievements credentials for every emulator that reads them from a config file.
 *
 * RetroArch's cheevos_username/cheevos_token are flagged sensitive by current builds and may be
 * stripped when RetroArch next saves its own config, so that one is best-effort and documented
 * rather than promised; Dolphin and PCSX2 keep them.
 */
function applyAchievements({ username, token, emulators = [], documentsDir = defaultDocumentsDirectory(), appDataDir = defaultAppDataDirectory() } = {}) {
  if (typeof username !== 'string' || username.length === 0) throw new Error('A RetroAchievements username is required.')
  if (typeof token !== 'string' || token.length === 0) throw new Error('A RetroAchievements token is required.')

  const results = []

  for (const emulator of emulators) {
    try {
      if (emulator.id === 'retroarch') {
        const cfg = path.join(emulator.installDir, 'retroarch.cfg')
        results.push({
          emulatorId: emulator.id,
          changes: [
            configFile.setFlatValue(cfg, 'cheevos_enable', 'true'),
            configFile.setFlatValue(cfg, 'cheevos_username', username),
            configFile.setFlatValue(cfg, 'cheevos_token', token),
          ],
        })
      } else if (emulator.id === 'dolphin') {
        const configDir = ensureDirectory(dolphinConfigDirectory(emulator, documentsDir, appDataDir))
        const ini = path.join(configDir, 'RetroAchievements.ini')
        results.push({
          emulatorId: emulator.id,
          changes: [
            configFile.setIniValue(ini, 'Achievements', 'Enabled', 'True'),
            configFile.setIniValue(ini, 'Achievements', 'Username', username),
            configFile.setIniValue(ini, 'Achievements', 'ApiToken', token),
          ],
        })
      } else if (emulator.id === 'pcsx2') {
        // PCSX2 splits these on purpose: the token belongs in secrets.ini, not PCSX2.ini.
        const inisDir = ensureDirectory(pcsx2InisDirectory(emulator, documentsDir))
        results.push({
          emulatorId: emulator.id,
          changes: [
            configFile.setIniValue(path.join(inisDir, 'PCSX2.ini'), 'Achievements', 'Username', username),
            configFile.setIniValue(path.join(inisDir, 'secrets.ini'), 'Achievements', 'Token', token),
          ],
        })
      }
    } catch (error) {
      results.push({ emulatorId: emulator.id, error: error.message, changes: [] })
    }
  }

  return results
}

/** One pass over every emulator: BIOS folders, then (when asked) RetroAchievements. */
function wireAll({ biosRoot, romsRoot, emulators = [], achievements = null, documentsDir, appDataDir } = {}) {
  const results = emulators.map((emulator) => {
    try {
      return { emulatorId: emulator.id, changes: wireBios(emulator, { biosRoot, romsRoot, documentsDir }) }
    } catch (error) {
      return { emulatorId: emulator.id, error: error.message, changes: [] }
    }
  })

  if (achievements && achievements.username && achievements.token) {
    results.push(
      ...applyAchievements({
        username: achievements.username,
        token: achievements.token,
        emulators: emulators.filter((emulator) => emulator.achievements !== false),
        documentsDir,
        appDataDir,
      }),
    )
  }

  return results
}

/** Every platform slug, with the folder it belongs in under a ROM root. */
function romFolders(romsRoot) {
  return platforms.all().map((platform) => ({
    slug: platform.slug,
    name: platform.name,
    folder: platforms.romFolder(romsRoot, platform.slug),
  }))
}

module.exports = {
  EMULATORS,
  detectEmulators,
  capabilityFor,
  wireBios,
  applyAchievements,
  wireAll,
  romFolders,
  steamRoots,
  defaultDocumentsDirectory,
  defaultAppDataDirectory,
}
