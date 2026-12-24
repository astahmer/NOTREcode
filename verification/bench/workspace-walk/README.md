# workspace walk

How long the file list behind the search window's Files tab, `@` in the message box, `fs.glob` and `fs.grep` takes: the
first walk of a workspace, then the next ones, which read again only the folders whose stamp moved
(`plugins/tools-core/src/walk.ts`).

```sh
NOTRECODE_BENCH_ROOT=$PWD node verification/bench/workspace-walk/measure.ts
```

## Measured 2026-12-24 (Apple M4, macOS, APFS, 17,024 files, warm disk cache)

The old and the new walk in turns, three rounds, machine load 7 to 8, the user's 36-line global gitignore included:

| Walk                            | Tries | Median | Range      |
| ------------------------------- | ----- | ------ | ---------- |
| Before: first search of a start | 9     | 131 ms | 114–179 ms |
| Before: every later search      | 36    | 126 ms | 111–216 ms |
| Now: first search of a start    | 9     | 170 ms | 145–261 ms |
| Now: every later search         | 36    | 26 ms  | 17–57 ms   |

The first search costs about 40 ms more: it also asks each folder for its stamp. Not measured: Linux, a cold disk cache,
and a search on the running app.
