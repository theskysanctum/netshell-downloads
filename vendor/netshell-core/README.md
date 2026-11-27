# NetShell Core

The shared capability behind the NetShell apps, vendored into each Electron app as one folder.
Plain CommonJS, no dependencies, no build step; every app copies it in and nothing talks to
anything at runtime.

The platform table and core map were generated from NetShell's predecessor project at commit
`8163e9df1ca49e5da77eaee534a0b350e3828feb`, which is archived and therefore a fixed,
known-good snapshot. Attribution and the upstream MIT notice are in
[CREDITS.md](CREDITS.md) and [LICENSE-UPSTREAM.txt](LICENSE-UPSTREAM.txt).

## The contract

Three rules make "independent apps, intertwined capability" work:

1. **No shared runtime.** No shared settings file, no daemon, no IPC, no "install the core first".
   Each app is one self-contained build with its own state.
2. **Facts come from Windows, not from a sibling app.** Two apps that need to know which emulators
   are installed both detect them from disk/registry using this code. They reach the same answer
   without ever reading each other.
3. **The shared surface is third-party config files plus the folder convention**
   (`<ROM root>/<slug>`, `<BIOS root>/<Emulator>`). Those are contracts with emulators, not between
   your programs, so several apps may write them without coordinating — provided every writer is
   idempotent (write only when the value differs).

## What is in here

```
VERSION                       core version, x.y.z — bump on any behaviour change
package.json                  name/main for `require('./vendor/netshell-core')`; no dependencies
data/platforms.json           195 platforms: slug, name, category, extensions
data/cores.json               61 platform → RetroArch core mappings
data/baseline/slugs.json      append-only slug baseline + sha256
data/schema/*.schema.json     JSON Schema for both data files
src/platforms.js              table reader, romFolder, ensureSlugFoldersExist, extension lookup
src/retroarch-cores.js        core filename lookup (name + _libretro.dll)
src/emulator-config.js        exe + argument template ({rom} substitution)
src/emulator-registry.js      per-app "which emulator for which platform" store
src/config-file.js            flat/INI/TOML upsert: idempotent, keeps line endings, creates dirs
src/emulator-wiring.js        detection + BIOS folders, RetroArch system_directory, RetroAchievements
src/index.js                  the one entry point: require('./vendor/netshell-core')
tools/import-platform-data.mjs  regenerates the three data files from upstream source
tools/verify-core.mjs         shape checks + the append-only slug contract
tools/selftest.js             exercises the modules against the real data
tools/sync-to-app.sh          vendors this folder into an app, or checks for drift
```

`data/` is the actual contract; the modules are one reader for it. An app that only needs the
list can read the JSON directly — useful in an Electron renderer, where a `require` of the
module is less convenient.

Not yet in here (lands with the apps that need it, in this order): the Steam/Epic/GOG
scanners, then the aria2/Real-Debrid clients.

### Which emulators the wiring knows about

`src/emulator-wiring.js` detects RetroArch, PCSX2, DuckStation, melonDS, MAME and Dolphin in
the usual install roots and Steam libraries (pass `overrides` for anything installed elsewhere).
BIOS wiring covers RetroArch (`system_directory`), PCSX2 (`[Folders] Bios`), DuckStation
(`[BIOS] SearchDirectory`), melonDS (`DS.BIOS9Path`/`BIOS7Path`/`FirmwarePath`) and MAME
(`rompath`). RetroAchievements covers RetroArch, Dolphin and PCSX2, with PCSX2's token going into
`secrets.ini` rather than `PCSX2.ini`. Dolphin, Xenia, Cemu, Azahar, Vita3K, RPCS3, Supermodel and
xemu are deliberately untouched: they need no BIOS, or their exact config key is not confirmed, and
a guessed key fails silently.

## Using it from an app

Run once, from this folder:

```bash
tools/sync-to-app.sh /c/path/to/app            # copies into vendor/netshell-core + writes CORE_VERSION
tools/sync-to-app.sh /c/path/to/app --check    # exits 1 if the app's copy differs
```

Then, in Electron's main process (or a plain Node script):

```js
const core = require('./vendor/netshell-core')

core.platforms.ensureSlugFoldersExist(romRoot)        // <romRoot>/<slug> for all 195
core.platforms.romFolder(romRoot, 'psx')              // guarded against unknown slugs
core.platforms.findByExtension('.chd')                // platforms that can use a CHD
core.retroArchCores.getCoreFileName('snes')           // 'snes9x_libretro.dll', or null

const registry = core.EmulatorRegistry.load(path.join(appData, 'emulators.json'))
registry.set('psx', duckStationExe)                   // rejects slugs not in the table
registry.save(path.join(appData, 'emulators.json'))

const found = core.wiring.detectEmulators()           // installed emulators, from disk
core.wiring.wireBios(found[0], { biosRoot, romsRoot }) // [{ file, changed }] - no-op when already set
core.wiring.applyAchievements({ username, token, emulators: found })
```

Every call is synchronous and uses `node:` built-ins only, so it works unchanged in the main
process, in a preload script and in tests. There is no transpile, bundle or install step — the
vendored folder is the source.

Each app keeps its registry at its own path under its own app-data folder. Never a shared file.

## Versioning rules

- `VERSION` is the core version and is mirrored in `package.json` and both data files; the
  verifier fails if they disagree.
- **Adding** a platform or core mapping is a minor bump and is backward compatible.
- **Renaming or removing a slug is forbidden** — it silently moves a user's ROM folder. The
  verifier fails on any slug that disappears from `data/baseline/slugs.json`.
- After regenerating the data, the baseline must be updated *in the same commit*; that is what
  makes an accidental removal a build failure instead of a support ticket.

## Verifying

```bash
node tools/verify-core.mjs    # data shape, envelope, baseline contract
node tools/selftest.js        # the modules themselves, against the real data
```

`verify-core` checks the JSON; `selftest` checks behaviour (folder creation, slug guards, core
names, argument templates, registry round trip, tampered-table rejection). Run both before
tagging, and `--check` in each app's CI after a sync.

## Regenerating the data

Only needed if the table itself changes (a new platform, a corrected extension):

```bash
mkdir -p /tmp/gs-src && cd /tmp/gs-src
base=https://raw.githubusercontent.com/theskysanctum/gridshell/master/src/GridShell.Core/Tiles
curl -sSfLO $base/EmulationPlatform.cs
curl -sSfLO $base/RetroArchCoreCatalog.cs

cd - && node tools/import-platform-data.mjs --source /tmp/gs-src \
  --commit 8163e9df1ca49e5da77eaee534a0b350e3828feb
```

The importer refuses duplicates, invalid slugs, unknown core slugs and empty extension lists, and
prints the new baseline hash. `--commit` must be the full sha the files were fetched at, so the
provenance in `data/*.json` always matches the actual source.
