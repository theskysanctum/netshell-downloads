'use strict'

// One app's own record of which emulator it launches for which platform.
//
// Deliberately per-app state, never a shared file: two netshell-core apps must be able to disagree,
// be installed in either order, or be absent, without affecting each other. What is shared is the
// slug vocabulary (platforms.js) and the emulator config writers, not this registry.

const fs = require('node:fs')
const path = require('node:path')

const platforms = require('./platforms')
const { normalizeConfig, DEFAULT_ARGUMENT_TEMPLATE } = require('./emulator-config')

const SAVE_RETRIES = 5
const SAVE_RETRY_MS = 20

class EmulatorRegistry {
  constructor({ emulators = {}, extraRomFolders = [] } = {}) {
    this.emulators = {}
    for (const [slug, config] of Object.entries(emulators)) {
      this.emulators[slug.toLowerCase()] = normalizeConfig(config)
    }
    this.extraRomFolders = Array.isArray(extraRomFolders) ? [...extraRomFolders] : []
  }

  static load(filePath) {
    let text
    try {
      text = fs.readFileSync(filePath, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return new EmulatorRegistry()
      throw error
    }

    try {
      return new EmulatorRegistry(JSON.parse(text))
    } catch {
      // A malformed registry should cost the user their configuration, not the app's start.
      return new EmulatorRegistry()
    }
  }

  /**
   * Writes via a temp file and a rename, so a crash mid-write cannot leave a truncated registry.
   * A destination another window is holding open is retried briefly, then dropped, matching how
   * NetShell's own settings store behaves.
   */
  save(filePath) {
    const directory = path.dirname(path.resolve(filePath))
    fs.mkdirSync(directory, { recursive: true })

    const json = `${JSON.stringify(this.toJSON(), null, 2)}\n`
    const temp = `${filePath}.tmp`
    fs.writeFileSync(temp, json)

    for (let attempt = 1; attempt <= SAVE_RETRIES; attempt += 1) {
      try {
        fs.renameSync(temp, filePath)
        return
      } catch (error) {
        if (error.code !== 'EPERM' && error.code !== 'EACCES' && error.code !== 'EBUSY') throw error
        if (attempt === SAVE_RETRIES) {
          try {
            fs.unlinkSync(temp)
          } catch {}
          return
        }
        sleep(SAVE_RETRY_MS)
      }
    }
  }

  for(slug) {
    if (typeof slug !== 'string') return null
    return this.emulators[slug.toLowerCase()] ?? null
  }

  isConfigured(slug) {
    const config = this.for(slug)
    return config !== null && typeof config.emulatorPath === 'string' && config.emulatorPath.length > 0
  }

  /** Records an emulator for a platform. Unknown slugs are rejected, so a typo cannot create a
   * folder no other app will ever look in. */
  set(slug, emulatorPath, argumentTemplate = DEFAULT_ARGUMENT_TEMPLATE) {
    if (!platforms.isKnownSlug(slug)) {
      throw new Error(`"${slug}" is not in the platform table.`)
    }
    if (typeof emulatorPath !== 'string' || emulatorPath.length === 0) {
      throw new Error('An emulator path is required.')
    }

    const existing = this.for(slug) ?? {}
    this.emulators[slug.toLowerCase()] = normalizeConfig({
      emulatorPath,
      argumentTemplate: argumentTemplate ?? existing.argumentTemplate,
    })
  }

  remove(slug) {
    if (typeof slug !== 'string') return false
    return delete this.emulators[slug.toLowerCase()]
  }

  /** Configured slugs still present in the platform table, sorted, so a dropped slug cannot make
   * the app scan a folder that no longer exists. */
  configuredSlugs() {
    return Object.keys(this.emulators)
      .filter((slug) => platforms.isKnownSlug(slug) && this.isConfigured(slug))
      .sort()
  }

  toJSON() {
    return { emulators: this.emulators, extraRomFolders: this.extraRomFolders }
  }
}

function sleep(ms) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    // Short, blocking backoff: this only ever runs on the retry path of a settings save.
  }
}

module.exports = { EmulatorRegistry, SAVE_RETRIES }
