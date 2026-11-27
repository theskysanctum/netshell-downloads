'use strict'

// How one app launches one platform: the emulator exe plus an argument template whose {rom} is
// replaced with the quoted ROM path. The default template works for standalone emulators
// (DuckStation, Dolphin, Snes9x); RetroArch needs a fuller one, e.g.
//   -L "cores\snes9x_libretro.dll" "{rom}"

const DEFAULT_ARGUMENT_TEMPLATE = '"{rom}"'

/** Coerces anything read from JSON or user input into a complete, safe config object. */
function normalizeConfig(raw = {}) {
  const emulatorPath = typeof raw.emulatorPath === 'string' && raw.emulatorPath.length > 0 ? raw.emulatorPath : null
  const argumentTemplate =
    typeof raw.argumentTemplate === 'string' && raw.argumentTemplate.length > 0
      ? raw.argumentTemplate
      : DEFAULT_ARGUMENT_TEMPLATE

  return { emulatorPath, argumentTemplate }
}

function createEmulatorConfig({ emulatorPath = null, argumentTemplate } = {}) {
  return normalizeConfig({ emulatorPath, argumentTemplate })
}

/**
 * Substitutes the ROM path into the template. The template owns the quoting - {rom} is replaced
 * with the raw path, and the default template already wraps it in quotes, so a path with spaces
 * survives. A template with no {rom} is returned unchanged; a missing config uses the default.
 */
function formatArguments(config, romPath) {
  const { argumentTemplate } = normalizeConfig(config ?? {})
  return argumentTemplate.replace(/\{rom\}/g, romPath)
}

module.exports = {
  DEFAULT_ARGUMENT_TEMPLATE,
  normalizeConfig,
  createEmulatorConfig,
  formatArguments,
}
