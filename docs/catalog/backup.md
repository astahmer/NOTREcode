---
readme: packages/runtime/README.md
recordings: apps/cli/artifacts/backup.txt
---

Back up the whole installation (database, config, plugins, lockfile, trust, optionally artifacts) to one archive, preview a restore, and restore it.

## Use cases

1. **Move to a new laptop**: `notre backup create` on the old one, `notre backup restore` on the new one.
2. **Before a risky update**: take a backup; `notre backup preview` shows what a restore would change before anything is overwritten.
3. **Recover from a broken config**: restore last night's archive after an edit left NOTREcode unable to start; the preview lists the files it puts back first.
4. **The database keeps growing**: `notre backup sizes` names the largest tables with their indexes, rows and growth per day, as the last automatic backup measured them.
