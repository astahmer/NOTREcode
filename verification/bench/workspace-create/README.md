# New workspace: what the recipe copy costs, cold and warm

[Inspiration](../../../plans/15-inspiration.md) row S2 (Clove's warm copy-on-write recipes) is an `ADAPT` gated on one number:
what `workspaces.create` costs to ready when the recipe copies a large untracked payload, and what the same copy would
cost as a clone. DL9 is deferred, so this measured before anything was built. No product change came with it.

```sh
node verification/bench/workspace-create/run.ts [--runs 15] [--mb 200] [--files 400] [--keep]
```

The fixture is a real jj repository in the box's temp directory: a tracked `README.md` with `main` set as its bookmark, a
`.gitignore` naming `vendor/`, a `.notrecode/workspace.json` holding `copy: ["vendor/**"]` and one `setup` command
(`printf ready > setup.txt`), and `vendor/` holding `--files` files of `--mb` MiB in total (400 × 512 KiB at the default).
Every sample makes a brand-new workspace, records how long the call took and `du -sk` of the directory it produced, then
removes it again, so the disk never holds more than one extra copy.

| series          | what it runs                                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------------------------ |
| `warm`          | `workspaces.create` on a kernel built once, after the fixture is in memory. 15 samples                             |
| `cold`          | the same call in a fresh Node process (`--once`), so `createMs` is the call and `processMs` the whole process      |
| `baseline`      | `workspaces.create` on a fixture whose recipe has the same `setup` and no `copy`: the jj workspace and setup alone |
| `plain`/`clone` | the same `vendor/` copy straight through the box's `cp`, without version control or setup                          |

`warm` and `cold` alternate run by run, so a box that drifts under another agent's build moves both series together. One
JSON line per sample and one summary line; the bench never asserts on time.

## Numbers

Three passes on the same box, 200 MB per workspace, 15 samples each. Medians, ranges in parentheses.

| series                        | pass A (load 56→72) | pass B (load 71→50) | pass C (load 49→42) |
| ----------------------------- | ------------------- | ------------------- | ------------------- |
| `workspaces.create`, warm     | 611.5 ms (529–1154) | 474.4 ms (426–683)  | 507.4 ms (400–1334) |
| `workspaces.create`, cold     | 716.0 ms (512–2271) | 504.3 ms (447–675)  | 519.6 ms (429–681)  |
| cold process, start to exit   | 1442 ms (1217–3388) | 1103 ms (1035–1382) | 1065 ms (957–1283)  |
| `create` without the copy     | 208.5 ms (184–243)  | 222.8 ms (174–247)  | 180.7 ms (169–239)  |
| `cp -R` of the 200 MB payload | 490.0 ms (438–761)  | 362.2 ms (287–445)  | 399.7 ms (344–707)  |
| `cp -R -c` (clone)            | 104.8 ms (83–142)   | 80.2 ms (69–126)    | 92.3 ms (84–299)    |

The copy is 250–400 ms of a 474–611 ms create. Cloning the same payload costs 80–105 ms, so a create that cloned would
land at roughly `baseline + clone` — 261–328 ms, **1.6–1.9× faster** than today, and the create stops scaling with how
much untracked payload the project carries.

Bytes written, pass C, medians of 15: the volume lost **200.8 MB** to a plain copy of a 200 MB tree and **0.4 MB** to a
clone. `du -sk` charges both of them 200 MB — APFS and btrfs both bill a shared extent at its full size — which is why the
script reads free space from `df -P -k` around each copy and reports `spaceDeltaMb` beside `dstMb`. The clone's 0.4 MB is
copy-on-write metadata for 400 files.

Two things the fixture had to work around, both measured rather than assumed:

1. **A recipe can never copy `node_modules`.** `defaultCopyExcludes` in
   [recipe.ts](../../../plugins/workspace-jj/src/recipe.ts) drops it (with `.git`, `.jj`, `.hg`, `.svn`) from every copy glob,
   so `copy: ["node_modules/**"]` matches nothing: the bench's `exclusion` line reports `files: 0, withheld: 0` for it.
   The 200 MB payload is `vendor/` for that reason; a fresh workspace gets its dependencies from `setup`, not from `copy`.
2. **macOS `cp` has no `--reflink=auto`.** BSD `cp` exits 64 on it and clones with `-c` (clonefile(2)); the script probes
   both, uses whichever the box accepts, and records it (`clone: "-c"` here). Linux would report `--reflink=auto`.

Why cloning is not free to adopt: `WorkspaceRecipes.copyInto` copies with one `readFile` + one `writeFile` per file at
concurrency 8 (and caps a copy at 1 000 files), and Effect's `FileSystem` has no clone or reflink primitive. A clone path
means spawning `cp -c` / `cp --reflink=auto` per platform, falling back to the current copy where the filesystem refuses —
a per-platform adapter, which is why row S2 stays `ADAPT` and unbuilt.

## Hardware and method

Mac (vibe-mac, m1): Apple M1 Pro, 10 cores, 16 GiB, macOS 25.5.0 (Darwin arm64), APFS on the internal volume, Node
v24.21.0, effect 4.1.5. This order was planned for the 16-core Linux box (vibe-linux/emi); the numbers above are this Mac's
and the filesystem is APFS, not ext4/btrfs.

The box was shared with other agents through every pass — load average 42–72 on 10 cores, recorded per pass in the table
and in every summary line. Read the _ratios_ in one row, never a single number across rows.

Limits, all of which argue for the ratio and against the absolutes:

- Nothing flushes the page cache, so "cold" is a cold _process_, the definition [verification/bench/forge](../forge/README.md) uses.
  The fixture's 200 MB was just written by the bench, so it is in page cache when the copies read it.
- One filesystem per box. A network mount, an overlay (Docker's default upper layer) or a filesystem without cloning is
  where `cp -c` and `--reflink=auto` fall back to a real copy; the fallback cost is the `plain` row.
- `spaceDeltaMb` on a shared volume carries other writers' noise; the medians separate by 200 MB against 0.4 MB, and a
  single sample can go negative.
- `baseline` is a 0-file recipe, not the same project with the copy disabled, so it also pays a smaller untracked-file
  listing. That errs toward a _smaller_ copy share, never a larger one.
