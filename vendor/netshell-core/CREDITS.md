# Credits

NetShell Core is part of NetShell. Its platform table, RetroArch core map and emulator-helper
behaviour started life in GridShell, NetShell's predecessor, and were carried over during the
rebrand. That upstream material is MIT-licensed; the required notice is in
[LICENSE-UPSTREAM.txt](LICENSE-UPSTREAM.txt).

`data/platforms.json` and `data/cores.json` record the exact upstream commit they were generated
from in their `source` field, so the provenance of every row is traceable even though the naming
here is NetShell's.

Third-party binaries are **not** part of this folder. When an app bundles one (`aria2c.exe`,
`chdman.exe`, `7za.exe`, `extract-xiso.exe`, fonts, SDL3/libusb/ViGEmClient/hidapi), that app
carries the tool's own licence file next to it.
