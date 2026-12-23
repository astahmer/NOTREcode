# Backup of a home of hundreds of MB

`installation.backup` builds its archive whole in memory: it reads every included file into one `Uint8Array`, tars and
gzips them into a second one, and writes that. So the question a large home asks is not whether it works but what it
costs — time and peak RSS — and whether the archive restores byte for byte.

```sh
node verification/bench/backup/run.ts                          # generate, back up, restore, compare (one process)
node verification/bench/backup/compression.ts --mb 200         # what each gzip level costs, on a database that size
node verification/bench/backup/run.ts --phase backup           # one phase, its own process and peak
node verification/bench/backup/run.ts --mb 500 --root /tmp/notre-backup-bench
```

`--phase generate|backup|restore|all` (default `all`), `--mb` is the bytes of generated plugin, skill and pack files
(default 500), `--root` the directory it writes into (default `/tmp/notre-backup-bench`). Each phase prints one JSON line.

## The home it generates

The shape a real home has once a backup leaves out what it must: `plugins/<pack>/dist/*.js`, `skills/`, `packs/` (the
`--mb` bulk), a real SQLite database with ten threads and their messages, and a 101 MB `artifacts/` tree that a default
backup does not carry. File contents are seeded pseudo-random bytes, so gzip does its full work and the archive stays
near the home's size: an upper bound, since a home of JSON transcripts or compiled bundles compresses several times
better and costs less to deflate. A mismatch between a source file and its restored copy fails the run.

## Numbers

AMD Ryzen 7 3800X (8 cores, 16 threads), 25 GB RAM, WSL2 on Linux 6.18.58.1-microsoft-standard-WSL2, Node 24.22.3,
`main@aa15c8df`, load average 13–18 while the fleet ran on the same box (`/proc/loadavg` at the start of each run).

| Phase    | Time   | Peak RSS (`VmHWM`) | What it produced                                                            |
| -------- | ------ | ------------------ | --------------------------------------------------------------------------- |
| generate | 7.1 s  | 357 MB             | 500 MiB of files, 101 MB of artifacts, 53.3 MB database (655 MB on disk)    |
| backup   | 23.7 s | 3 072 MB           | a 457.5 MB archive: 503 files, a 53.3 MB database snapshot, 505 tar entries |
| restore  | 10.5 s | 3 042 MB           | a 555 MB home; 503 of 503 files match by SHA-256, `verified: true`          |

Peak RSS comes from the phase's own process, so the two numbers are separate: `VmHWM` after the last phase of one run
would only say "the larger of the two". The 3 GB is the finding, and it is 5.5× the home's included bytes: entries
holding every file's bytes, the tar buffer, the gzip output, and the second pass the restore makes over the same entries
to verify checksums before writing one.

Nothing is lost and nothing extra is carried: `tar -tzf` lists 505 entries with **no** `artifacts/` path, the restored
home has no `artifacts/` directory, and the database's integrity is the archive's own manifest check — restore verifies
every entry's SHA-256 before it writes any (`verified: true`). The database is compared that way rather than byte for
byte: the source is live with a WAL and `VACUUM INTO` compacts it, so the two files are not equal in principle.

## Reading it, and what it does not say

- **Time scales with bytes, memory scales with the whole archive.** 500 MiB took 23.7 s to archive and 10.5 s to
  restore on a loaded box; both are dominated by deflate/gunzip and by SHA-256 over 500 MB, not by SQLite.
- **The database is ~5× its message text** (10 MB of parts measured 53.3 MB): a thread's messages are stored more than
  once. That is why the database is a sixth of this home's included bytes.
- **One filesystem, one machine.** WSL2 on ext4 here; a network filesystem or a phone-reachable server changes the IO
  side and nothing else.
- **No timing assertion.** This measures a hand-run scenario; the archive's correctness is what
  [plugins/backup/test/backup.test.ts](../../../plugins/backup/test/backup.test.ts) proves, on small homes, in the
  suite.

## The archive's gzip level

`compression.ts` writes a SQLite database of `--mb` megabytes of the text a run journal holds, then archives that file
as one entry through `BackupArchive.write` at each level of deflate, and reads every archive back through
`BackupArchive.open` to compare its SHA-256 with the source's: a level that does not round-trip is a failing run.

Measured on a 12-core Linux host (load 4.1, Node 24.21.0, a 219 MB database), `node measure.mjs` in
`.tmp/backup-loop/2026-12-22/`:

| Codec                       | Archive     | Time         | Ratio    | What it decides                                               |
| --------------------------- | ----------- | ------------ | -------- | ------------------------------------------------------------- |
| gzip level 1                | 54.9 MB     | 1 752 ms     | 4.19     | fastest, but 47 % more bytes than the default                 |
| **gzip level 3 (shipped)**  | **41.7 MB** | **2 320 ms** | **5.51** | 2.9× faster than the default for 12 % more bytes              |
| gzip level 6 (zlib default) | 37.2 MB     | 6 784 ms     | 6.18     | what the archive paid before the level existed                |
| gzip level 9                | 37.1 MB     | 7 795 ms     | 6.19     | no smaller than 6, and slower                                 |
| zstd (not shipped)          | 36.4 MB     | 760 ms       | 6.32     | 8.9× faster and smaller, but a different container            |
| brotli q5 (not shipped)     | 34.9 MB     | 5 137 ms     | 6.58     | needs `node:zlib` on both sides and reads nowhere in a worker |

Two findings decide the code. The Web `CompressionStream` **ignores `level`**: `{ level: 1 }`, `{ level: 6 }` and
`{ level: 9 }` wrote the same 37 198 527 bytes, in the same 6.4 s, which is zlib level 6. zstd would be both faster and
smaller, but it is a different container (`cold-segments.ts` already uses it for segments, where nothing outside
notrecode reads the file), while every backup archive has to stay readable by `DecompressionStream('gzip')`,
`gunzip` and `tar -tzf`. So the level comes from zlib where a platform has it (Node, Bun) and the Web encoder keeps its
own default elsewhere, in the same gzip container: `plugins/backup/src/compression.ts`.
