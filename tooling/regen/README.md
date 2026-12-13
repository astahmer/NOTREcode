# @notrecode/regen

One command that rewrites every generated file from its source, and one list that says which files those are. Nobody
merges a generated file: it is regenerated.

## Use it

1. `node --run regen` runs every generator. Each rewrites its files from source, leaves a current file alone, and prints
   one line: `docs/reference: updated docs/reference/operations.md, …` or `unchanged`.
2. `node --run regen -- --check` is the gate (`pnpm run docs:check` runs it, and so does CI): it runs each generator's
   own check and fails naming the stale files, with the fix (`run node --run regen, then commit the regenerated files`).
3. `node --run regen -- --only docs/reference` runs one generator (a path or a directory of it, or its name; repeatable).
4. `node --run regen -- --root <dir>` regenerates a scratch tree instead of this checkout (the tests use it).
5. `node --run regen -- --check --no-cache` runs every check even when its inputs are unchanged (see below).

## Skipping a check that cannot have changed

`--check` skips a generator when the content of what it reads — its `inputs` globs, plus the files it owns — hashes to
the same key as its last green run ([`tooling/gate-cache`](../gate-cache/README.md), cached under
`node_modules/.cache/notrecode-gates`). It prints `packages/sdk: skipped, its inputs and generated files are unchanged`
instead of booting the registry again: 7.1 s of gate becomes under a second when nothing moved. A changed input always
reruns it, and a red run is never recorded, so the skip never hides a stale file.

## The list

[`generated.ts`](generated.ts) is the only place a generated path is declared. It is data: `generatedPaths` is what the
land tool restores from `main` before rebasing a stack, and what a lint or a test can read.

The order matters: the lockfile first, then the SDK, then the docs (the docs boot the CLI).

`cli-alias-levels` is what a boot reads instead of walking the command table: the alias levels, resolved once. A plugin
that declares a command or a letter without regenerating is a red `regen -- --check`, which names the file.

## A red check is a real difference

`--check` runs the same generator a write runs, in its own process, and compares what it prints with the file on disk: it
reads no VCS, no mtime and no other gate state, so the answer for a tree depends on that tree alone. A red check therefore
means the file is not what this tree's source produces. The one reading that looks false but is not: a write into a _copy_
of the tree (a scratch clone, `remote-test.sh`'s copy on a shard host) changes the copy, which the next rsync or trap
deletes, so the check keeps failing on the untouched tree. Run the write in the tree you commit from.

## Conflict markers

A file that holds a jj or git conflict writes its content as markers, not as a result, so `regen` ignores it and
regenerates from source: the way pnpm rebuilds a lockfile it cannot parse. After a generator runs, a file that still
holds markers fails `regen` with the generator that left it, rather than passing the markers on.

That is also why the reference pages carry no aggregate count line and `exposedOperationIds` is one id per line: a line
every stack rewrites is a conflict every stack resolves by hand.

## Tests

1. `test/regen.test.ts`: the marker detection (jj diff and snapshot styles, git diff3) and the list itself (every
   generated path, which generators have a check, the root redirection).
2. `test/regen.system.test.ts`: a scratch tree whose `operations.md` holds jj markers is replaced with the page generated
   from the registry, and `--check` fails on a stale page naming it with the fix.
