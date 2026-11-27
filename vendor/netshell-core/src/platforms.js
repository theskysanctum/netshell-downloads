'use strict'

// The platform table: 195 emulation platforms keyed by Batocera-convention slug.
//
// The table is data (data/platforms.json), not code, so an app can read it either through this
// module or straight off disk. Slugs are the contract between every app: ROMs/<slug> is the same
// folder whichever program created it.

const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const SUPPORTED_SCHEMA_VERSION = 1
const SLUG_PATTERN = /^[a-z0-9][a-z0-9+-]*$/
const EXTENSION_PATTERN = /^\.[a-z0-9]+$/

let table = null
let bySlug = null

/** src/ sits beside data/ in the core repo and in every vendored copy. */
function defaultDataDirectory() {
  return path.join(__dirname, '..', 'data')
}

function isValidSlug(slug) {
  return typeof slug === 'string' && SLUG_PATTERN.test(slug)
}

/**
 * Reads and validates the table, and caches it. Pass a directory when an app keeps the data
 * somewhere other than beside src/ (a packaged asar, a user data folder, a test fixture).
 */
function load(dataDirectory = defaultDataDirectory()) {
  const file = path.join(dataDirectory, 'platforms.json')
  let bytes

  try {
    bytes = fs.readFileSync(file)
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`platforms.json not found at ${file}. Vendored cores keep it in data/ next to src/.`)
    }
    throw error
  }

  let doc
  try {
    doc = JSON.parse(bytes.toString('utf8'))
  } catch (error) {
    throw new Error(`platforms.json at ${file} is not valid JSON: ${error.message}`)
  }

  if (doc.schemaVersion !== SUPPORTED_SCHEMA_VERSION) {
    throw new Error(
      `platforms.json schemaVersion ${doc.schemaVersion} is not supported (expected ${SUPPORTED_SCHEMA_VERSION}).`,
    )
  }

  if (!Array.isArray(doc.platforms) || doc.platforms.length === 0) {
    throw new Error(`platforms.json at ${file} contains no platforms.`)
  }

  const seen = new Set()
  for (const platform of doc.platforms) {
    if (!isValidSlug(platform.slug)) {
      throw new Error(`platforms.json has an invalid slug: "${platform.slug}".`)
    }
    if (seen.has(platform.slug)) {
      throw new Error(`platforms.json lists "${platform.slug}" twice.`)
    }
    seen.add(platform.slug)
  }

  table = { ...doc, dataHash: createHash('sha256').update(bytes).digest('hex') }
  bySlug = new Map(doc.platforms.map((platform) => [platform.slug.toLowerCase(), platform]))
  return table
}

function current() {
  return table ?? load()
}

/** Every platform, in table order (grouped by category). */
function all() {
  return current().platforms
}

function coreVersion() {
  return current().coreVersion
}

/** { repo, ref, commit } - which upstream snapshot the table was generated from. */
function source() {
  return current().source
}

/** SHA-256 of the platforms.json bytes, for drift checks and an app's About panel. */
function dataHash() {
  return current().dataHash
}

function index() {
  if (!bySlug) current()
  return bySlug
}

function find(slug) {
  if (typeof slug !== 'string') return null
  return index().get(slug.toLowerCase()) ?? null
}

function isKnownSlug(slug) {
  return find(slug) !== null
}

/**
 * The folder one platform's ROMs live in. Two guards: the slug must be well formed so it cannot
 * escape the root, and it must be in the table so no app creates a folder the others ignore.
 */
function romFolder(romsRoot, slug) {
  if (typeof romsRoot !== 'string' || romsRoot.length === 0) {
    throw new Error('A ROM root is required.')
  }
  if (!isValidSlug(slug)) {
    throw new Error(`"${slug}" is not a valid platform slug.`)
  }
  if (!isKnownSlug(slug)) {
    throw new Error(`"${slug}" is not in the platform table.`)
  }
  return path.join(romsRoot, slug)
}

/**
 * Creates one folder per platform under root. Safe to call on every start and after the user
 * adds a ROM root, because mkdir on an existing folder is a no-op.
 */
function ensureSlugFoldersExist(romsRoot) {
  if (typeof romsRoot !== 'string' || romsRoot.length === 0) {
    throw new Error('A ROM root is required.')
  }

  fs.mkdirSync(romsRoot, { recursive: true })
  for (const platform of all()) {
    fs.mkdirSync(path.join(romsRoot, platform.slug), { recursive: true })
  }
}

function normalizeExtension(extension) {
  if (typeof extension !== 'string' || extension.length === 0) return null
  const withDot = extension.startsWith('.') ? extension : `.${extension}`
  return EXTENSION_PATTERN.test(withDot) ? withDot.toLowerCase() : null
}

function acceptsExtension(platform, extension) {
  const normalized = normalizeExtension(extension)
  if (normalized === null || !Array.isArray(platform?.extensions)) return false
  return platform.extensions.some((candidate) => candidate.toLowerCase() === normalized)
}

/** Platforms whose known dump formats include this extension ("chd", ".iso", ...). */
function findByExtension(extension) {
  const normalized = normalizeExtension(extension)
  if (normalized === null) return []
  return all().filter((platform) => acceptsExtension(platform, normalized))
}

/** Every known extension, deduplicated and sorted. */
function allExtensions() {
  const extensions = new Set()
  for (const platform of all()) {
    for (const extension of platform.extensions) extensions.add(extension.toLowerCase())
  }
  return [...extensions].sort()
}

module.exports = {
  SUPPORTED_SCHEMA_VERSION,
  SLUG_PATTERN,
  defaultDataDirectory,
  isValidSlug,
  load,
  current,
  all,
  coreVersion,
  source,
  dataHash,
  find,
  isKnownSlug,
  romFolder,
  ensureSlugFoldersExist,
  acceptsExtension,
  findByExtension,
  allExtensions,
}
