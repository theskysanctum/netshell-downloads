'use strict'

// The one place NetShell edits an emulator's own config file.
//
// Three formats cover everything the emulators use here:
//   flat   RetroArch's retroarch.cfg   key = "value"
//   ini    PCSX2, DuckStation, Dolphin [Section] then key = value
//   toml   melonDS's melonDS.toml      Dotted.Key = "C:\\path"
//
// Every write is idempotent: the file is only touched when the resulting text differs, so two
// NetShell apps pointing PCSX2 at the same BIOS folder is a no-op the second time rather than a
// timestamp change. Line endings of an existing file are preserved (these are Windows emulators
// and most of them write CRLF), and a missing parent directory is created.

const fs = require('node:fs')
const path = require('node:path')

const NEW_FILE_EOL = process.platform === 'win32' ? '\r\n' : '\n'

function readText(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function detectEol(text) {
  return text.includes('\r\n') ? '\r\n' : '\n'
}

/** Lines without their terminators, and without the empty element a trailing newline leaves. */
function toLines(text) {
  const lines = text.split(/\r?\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function joinLines(lines, eol) {
  return lines.length === 0 ? '' : lines.join(eol) + eol
}

function ensureParent(filePath) {
  const directory = path.dirname(path.resolve(filePath))
  fs.mkdirSync(directory, { recursive: true })
}

/** Writes only when the text actually changes. Returns { changed, file }. */
function writeIfChanged(filePath, nextText, previousText) {
  if (previousText !== null && nextText === previousText) {
    return { changed: false, file: filePath }
  }

  ensureParent(filePath)
  fs.writeFileSync(filePath, nextText)
  return { changed: true, file: filePath }
}

function isKeyLine(line, key) {
  const trimmed = line.trimStart()
  return (
    trimmed.toLowerCase().startsWith(`${key.toLowerCase()} `) ||
    trimmed.toLowerCase().startsWith(`${key.toLowerCase()}=`)
  )
}

/**
 * The key exactly as the existing line spells it. Matching is case-insensitive, so a caller
 * passing SYSTEM_DIRECTORY must not rewrite a line the file spells system_directory - that would
 * be a change every single run, which is exactly what idempotence forbids.
 */
function existingKey(line, fallback) {
  const equals = line.indexOf('=')
  const head = (equals >= 0 ? line.slice(0, equals) : line).trim()
  return head.length > 0 ? head : fallback
}

/** Same, for a space-separated line such as MAME's "rompath C:\\roms". */
function existingRawKey(line, fallback) {
  const token = line.trim().split(/\s+/)[0]
  return token.length > 0 ? token : fallback
}

/**
 * RetroArch style: key = "value" anywhere in the file, no sections. Replaces the first matching
 * key in place, or appends it.
 */
function setFlatValue(filePath, key, value) {
  const previous = readText(filePath)
  const eol = previous === null ? NEW_FILE_EOL : detectEol(previous)
  const lines = previous === null ? [] : toLines(previous)

  const index = lines.findIndex((line) => isKeyLine(line, key))
  if (index >= 0) {
    const desired = `${existingKey(lines[index], key)} = "${value}"`
    if (lines[index] === desired) return { changed: false, file: filePath }
    lines[index] = desired
  } else {
    lines.push(`${key} = "${value}"`)
  }

  return writeIfChanged(filePath, joinLines(lines, eol), previous)
}

/** The value of a flat key, with surrounding quotes removed, or null when it is not present. */
function getFlatValue(filePath, key) {
  const text = readText(filePath)
  if (text === null) return null

  for (const line of toLines(text)) {
    if (!isKeyLine(line, key)) continue
    const value = line.slice(line.indexOf(key) + key.length).trim().replace(/^=?\s*/, '')
    return value.replace(/^"(.*)"$/, '$1')
  }

  return null
}

/**
 * INI style: upsert key = value inside [section]. The section and the file are created when
 * missing; an existing section keeps its other keys and their order.
 */
function setIniValue(filePath, section, key, value) {
  const previous = readText(filePath)
  const eol = previous === null ? NEW_FILE_EOL : detectEol(previous)
  const lines = previous === null ? [] : toLines(previous)
  const header = `[${section}]`

  const sectionIndex = lines.findIndex(
    (line) => line.trim().toLowerCase() === header.toLowerCase(),
  )

  if (sectionIndex < 0) {
    if (lines.length > 0 && lines[lines.length - 1].trim() !== '') lines.push('')
    lines.push(header, `${key} = ${value}`)
    return writeIfChanged(filePath, joinLines(lines, eol), previous)
  }

  let sectionEnd = lines.findIndex(
    (line, index) => index > sectionIndex && line.trimStart().startsWith('['),
  )
  if (sectionEnd < 0) sectionEnd = lines.length

  const keyIndex = lines.findIndex(
    (line, index) => index > sectionIndex && index < sectionEnd && isKeyLine(line, key),
  )

  if (keyIndex >= 0) {
    const desired = `${existingKey(lines[keyIndex], key)} = ${value}`
    if (lines[keyIndex] === desired) return { changed: false, file: filePath }
    lines[keyIndex] = desired
  } else {
    lines.splice(sectionEnd, 0, `${key} = ${value}`)
  }

  return writeIfChanged(filePath, joinLines(lines, eol), previous)
}

function getIniValue(filePath, section, key) {
  const text = readText(filePath)
  if (text === null) return null
  const lines = toLines(text)
  const sectionIndex = lines.findIndex(
    (line) => line.trim().toLowerCase() === `[${section}]`.toLowerCase(),
  )
  if (sectionIndex < 0) return null

  let sectionEnd = lines.findIndex(
    (line, index) => index > sectionIndex && line.trimStart().startsWith('['),
  )
  if (sectionEnd < 0) sectionEnd = lines.length

  for (let index = sectionIndex + 1; index < sectionEnd; index += 1) {
    if (!isKeyLine(lines[index], key)) continue
    return lines[index].slice(lines[index].indexOf(key) + key.length).trim().replace(/^=?\s*/, '')
  }

  return null
}

/**
 * TOML style: Dotted.Key = "value". Backslashes are escaped because that is what a TOML string
 * requires; melonDS reads the unescaped path back.
 */
function setTomlString(filePath, key, value) {
  const previous = readText(filePath)
  const eol = previous === null ? NEW_FILE_EOL : detectEol(previous)
  const lines = previous === null ? [] : toLines(previous)
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')

  const index = lines.findIndex((line) => isKeyLine(line, key))
  if (index >= 0) {
    const desired = `${existingKey(lines[index], key)} = "${escaped}"`
    if (lines[index] === desired) return { changed: false, file: filePath }
    lines[index] = desired
  } else {
    lines.push(`${key} = "${escaped}"`)
  }

  return writeIfChanged(filePath, joinLines(lines, eol), previous)
}

/**
 * A space-separated line with no section or quoting, which is how MAME's mame.ini spells
 * rompath. Returns the current raw value or null.
 */
function getRawLineValue(filePath, key) {
  const text = readText(filePath)
  if (text === null) return null

  for (const line of toLines(text)) {
    if (!isKeyLine(line, key)) continue
    const trimmed = line.trimStart()
    return trimmed.slice(key.length).trim()
  }

  return null
}

function setRawLineValue(filePath, key, value) {
  const previous = readText(filePath)
  const eol = previous === null ? NEW_FILE_EOL : detectEol(previous)
  const lines = previous === null ? [] : toLines(previous)

  const index = lines.findIndex((line) => isKeyLine(line, key))
  if (index >= 0) {
    const desired = `${existingRawKey(lines[index], key)} ${value}`
    if (lines[index] === desired) return { changed: false, file: filePath }
    lines[index] = desired
  } else {
    lines.push(`${key} ${value}`)
  }

  return writeIfChanged(filePath, joinLines(lines, eol), previous)
}

module.exports = {
  NEW_FILE_EOL,
  readText,
  writeIfChanged,
  setFlatValue,
  getFlatValue,
  setIniValue,
  getIniValue,
  setTomlString,
  getRawLineValue,
  setRawLineValue,
}
