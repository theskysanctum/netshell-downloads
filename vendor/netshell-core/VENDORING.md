# Vendoring and update cost

One core folder, copied into each app's repo at `vendor/netshell-core`. No package feed, no npm
install, no build step, no runtime dependency. This file records what that choice costs.

## The loop

A change to the core is:

1. Edit `netshell-core`, bump `VERSION`, run `node tools/verify-core.mjs` and `node tools/selftest.js`.
2. For each affected app: `tools/sync-to-app.sh <app>`, then restart that app and smoke-test.
3. Commit the vendored copy with the app's other changes.

There is nothing to compile: the vendored `.js` files are what Electron loads. "Rebuild" here
means "restart the app and repackage it if you ship an installer", which is why propagation is
cheap but easy to forget.

`vendor/netshell-core/CORE_VERSION` records the core version plus a content hash, so
`sync-to-app.sh <app> --check` answers "is this app's copy current?" without diffing by hand.
`--check` hashes the app's own files, so a hand-edited vendored copy is also caught.

## What a change costs, by area

Cost is per *affected app*, not per line of code. The affected set comes from what each app uses:

| Change in core | Apps that must be re-synced | Realistic effort |
| --- | --- | --- |
| `data/platforms.json` — add a platform | NetShell Setup, NetShell Downloads (ROM routing), NetShell ROMs, NetShell Files | 30–60 min: 4 syncs, 4 restarts, spot-check one folder scan |
| `data/platforms.json` — rename/remove a slug | Disallowed by contract; would need a migration in every app | Do not do this |
| `data/cores.json` — add/correct a core | NetShell Setup, NetShell ROMs | ~20 min |
| `config-file.js` / `emulator-wiring.js` — writer behaviour | NetShell Setup, NetShell Achievements, NetShell ROMs, NetShell Store | 1–2 h: 4 syncs + exercising writes against a real emulator |
| `emulator-registry.js` — store shape | Any app with a registry (all of the above) | 1–2 h, plus a load test with a pre-existing file |
| `platforms.js` — loader/helpers | Every app that requires the core | ~1 h mechanical |
| Library scanners (`library/`, later) | NetShell Games, NetShell ROMs, NetShell Store | ~30 min |
| Downloads (`downloads/`, later) | NetShell Downloads only | ~15 min |

Worst realistic case — a bug in the config writers — is four apps and an afternoon, not four
independent investigations. The common case (a platform or core mapping) is under an hour.

## What you avoid paying

- No feed to host, no publish step, no registry token in CI.
- No lockfile or version-range resolution, so no "app A got core 1.2 and app B got 1.4" surprises.
- No transpile/bundle pipeline: Electron runs the vendored files as-is.
- No runtime coupling: any app installs alone, updates alone, or is abandoned and still works.
- Debugging is local: the core source is in the app's repo, not behind a package cache.

## What you do pay

- **N copies on disk.** The core is ~50KB per app, irrelevant. The bundled tools are the real
  cost (`aria2c.exe` 5.6MB, `chdman.exe` 3.1MB, `7za.exe` 1.3MB) and each app ships only what it
  uses. Tools are app-local, never in `netshell-core`.
- **Manual propagation.** Nothing restarts an app because the core changed. A fixed bug stays
  fixed only in the apps you re-synced; the rest keep the old copy until you get to them.
- **Divergence risk.** Editing a vendored copy instead of the core is the one real failure mode:
  the app works, the core lacks the fix, and the next sync silently reverts it. Rule: never edit
  `vendor/netshell-core`; edit the core, then sync. `--check` in CI catches drift.
- **Duplicate binaries.** Two apps using the same tool have two copies of the exe on disk. That is
  the price of independent installs, and it is worth paying.
- **Nested `package.json`.** `vendor/netshell-core/package.json` exists for
  `require('./vendor/netshell-core')` to resolve, not for npm. Do not add it to the app's
  dependencies or workspaces, and make sure the packaging step does not `npm install` inside
  `vendor/`.

## Rule of thumb

Vendor a change to every app that *requires* it, in the same sitting, even if only one needs the
fix today. The ones you skip are the ones that will disagree about a slug six months from now.
