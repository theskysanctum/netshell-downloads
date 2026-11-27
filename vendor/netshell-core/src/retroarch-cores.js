'use strict'

// The RetroArch core map: platform slug -> core base name, for the 61 platforms where a core is
// confidently known. The file on disk is <core>_libretro.dll.

const fs = require('node:fs')
const path = require('node:path')

const platforms = require('./platforms')

const CORE_FILE_SUFFIX = '_libretro.dll'

let bySlug = null

function load(dataDirectory = platforms.defaultDataDirectory()) {
  const file = path.join(dataDirectory, 'cores.json')
  let bytes

  try {
    bytes = fs.readFileSync(file)
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`cores.json not found at ${file}.`)
    throw error
  }

  let doc
  try {
    doc = JSON.parse(bytes.toString('utf8'))
  } catch (error) {
    throw new Error(`cores.json at ${file} is not valid JSON: ${error.message}`)
  }

  if (!Array.isArray(doc.cores)) throw new Error(`cores.json at ${file} has no cores array.`)

  bySlug = new Map(doc.cores.map((entry) => [entry.slug.toLowerCase(), entry.core]))
  return doc
}

function index() {
  if (!bySlug) load()
  return bySlug
}

/**
 * The core's file name as it sits in RetroArch's own cores folder, or null when this platform has
 * no confidently known core (most of the 195 do not).
 */
function getCoreFileName(slug) {
  const core = getCore(slug)
  return core === null ? null : core + CORE_FILE_SUFFIX
}

function getCore(slug) {
  if (typeof slug !== 'string') return null
  return index().get(slug.toLowerCase()) ?? null
}

function isMapped(slug) {
  return getCore(slug) !== null
}

/** Every mapped slug, sorted - useful for "which platforms can RetroArch run" lists. */
function mappedSlugs() {
  return [...index().keys()].sort()
}

module.exports = { CORE_FILE_SUFFIX, load, getCore, getCoreFileName, isMapped, mappedSlugs }
