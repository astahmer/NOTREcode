import { Kernel } from '@notrecode/kernel/kernel-service'
import { captureProcessTail } from '@notrecode/kernel/bounded-output'
import { Config, Duration, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { addWorkspace, checksOutWholeTree } from './checkout.ts'
import type { Jj } from './jj.ts'

/**
 * The regen table says a generated file is never merged by hand: it is rewritten from source. A stack that rebases one
 * unit onto another meets exactly the conflicts that rule predicts — an append-only ledger both sides extended, and a
 * generated file whose both sides' sources merged cleanly — and nothing else. This module repairs those two, in a
 * scratch `jj` workspace, and only when the installation named one trusted checkout to regenerate in; every other
 * conflict, and every doubt, leaves the stack exactly as it was (the unit parks, the base does not move).
 */

/** The installation's one trusted checkout: the only tree whose `tooling/regen/main.ts` a repair may run. */
export const stackRepairRootEnv = 'NOTRECODE_STACK_REPAIR_ROOT'

/** The only file this repair merges by hand: a ledger whose every unit appends table rows. */
const appendOnlyLedger = 'plans/work/README.md'

/** The generated files' suffix: a path is a generator's output only if it ends so, and only the tool may confirm it. */
const generatedSuffix = '.gen.ts'

/** A command's output is bounded: a generator that floods writes nothing a message can use. */
const maxOutputBytes = 8 * 1024

/** Where the free-form parts of a scratch workspace name are cut: a `jj` workspace name is also a directory name. */
const sanitize = (value: string): string =>
  value
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 40) || 'unit'

/** A conflict path as the diff template prints it: JSON, so a path holding spaces or quotes decodes exactly. */
const PathJson = Schema.fromJsonString(Schema.String)
const decodePathJson = Schema.decodeUnknownOption(PathJson)

/**
 * A repository-relative path this repair may write. A conflict that names anything else — an absolute path, a parent
 * segment, a backslash, an empty segment — is refused unread, because every later step joins it to a directory.
 */
const safeConflictPath = (value: string): boolean =>
  value.length > 0 &&
  !value.startsWith('/') &&
  !value.includes('\\') &&
  !value.split('/').some(segment => segment === '' || segment === '.' || segment === '..')

/** The bytes of one conflicted path on the three revisions a three-way merge needs. */
export interface OriginalBytes {
  /** The merge base: the unit revision's own parent. */
  readonly base: string | undefined
  /** This unit's side: the unit's tip before the rebase. */
  readonly unit: string | undefined
  /** The other side: the revision the unit was rebased onto. */
  readonly parent: string | undefined
}

interface StackRepairRequest {
  /** The thread whose unit is being stacked: names the scratch workspace and the log line. */
  readonly thread: string
  /** Absolute root of the project's `jj` repository. */
  readonly project: string
  /** The change id the unit was rebased onto. */
  readonly parent: string
  /** The commit id `parent` had before the rebase; a divergent parent refuses the repair. */
  readonly parentCommit: string
  /** The unit's tip change id after the rebase. */
  readonly tip: string
  /** The unit's own paths, read before the rebase: the merge base, its side and the parent's side. */
  readonly originals: ReadonlyMap<string, OriginalBytes>
  /** An install or a generator still running after this long is killed. */
  readonly timeoutMs: number
}

/** What a repair attempt did: the paths it rewrote, or why it left the stack alone. */
type StackRepairOutcome = { readonly _tag: 'repaired'; readonly paths: ReadonlyArray<string> } | { readonly _tag: 'refused'; readonly reason: string }

interface StackRepairDependencies {
  readonly jj: Jj
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
}

/** The part of the runtime's `trust.status` report a repair reads. */
const TrustVerdict = Schema.Struct({ status: Schema.Literals(['trusted', 'untrusted', 'changed']) })
const decodeTrustVerdict = Schema.decodeUnknownOption(TrustVerdict)

/**
 * Whether the installation trusts this checkout. Deliberately stricter than a recipe's: a runtime that registers no
 * `trust.status`, or one that cannot answer, denies — a repair runs a generator, so "unknown" is not "trusted".
 */
const trustOf = Effect.fn('trust read')(function* (project: string) {
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation('trust.status')))) return false
  const report = yield* kernel.invokeEncoded('trust.status', { project }).pipe(Effect.option)

  if (Option.isNone(report)) return false
  return Option.match(decodeTrustVerdict(report.value), { onNone: () => false, onSome: verdict => verdict.status === 'trusted' })
})

/** A row key: a table row's first cell, so two different rows under one number refuse instead of merging. */
const rowKey = (row: string): string => row.split('|')[1]?.trim() ?? row

/** Whether a line is a Markdown table row: the ledger's rows are the only thing an append may add. */
const tableRow = (line: string): boolean => line.startsWith('|') && line.trimEnd().endsWith('|')

/**
 * The append-only merge, as data: `base`, then the rows the first side added, then the second side's, with an
 * identical row added twice kept once. A side that changed anything before its own appended block, that appended
 * something other than table rows, or that added a row the other side also added under the same number with different
 * bytes is not an append conflict: it returns `undefined` and the caller refuses.
 */
const mergeAppendedRows = (sides: {
  readonly base: string | undefined
  readonly first: string | undefined
  readonly second: string | undefined
}): string | undefined => {
  const { base, first, second } = sides
  if (base === undefined || first === undefined || second === undefined) return undefined
  const appended = (side: string): ReadonlyArray<string> | undefined => {
    if (!side.startsWith(base)) return undefined
    const lines = side.slice(base.length).split('\n')
    if (lines.at(-1) === '') lines.pop()
    if (lines.length === 0) return undefined
    return lines.some(line => line.trim().length === 0 || !tableRow(line)) ? undefined : lines
  }
  const firstRows = appended(first)
  const secondRows = appended(second)
  if (firstRows === undefined || secondRows === undefined || firstRows.length === 0 || secondRows.length === 0) return undefined
  for (const row of secondRows) {
    const same = firstRows.find(candidate => rowKey(candidate) === rowKey(row))
    if (same !== undefined && same !== row) return undefined
  }
  const rows = [...firstRows, ...secondRows.filter(row => !firstRows.includes(row))]
  return `${base}${rows.map(row => `${row}\n`).join('')}`
}

/** One bounded command in a directory, its exit code and its output tail. */
const runCommand = (options: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly program: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly timeoutMs: number
}) =>
  captureProcessTail({
    command: options.program,
    args: options.args,
    cwd: options.cwd,
    timeout: Duration.millis(options.timeoutMs),
    maxBytes: maxOutputBytes,
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, options.spawner),
    Effect.map(captured => {
      const joined = `${captured.stdout}${captured.stderr}`.trim()
      return { exitCode: captured.exitCode ?? -1, output: joined.length > maxOutputBytes ? joined.slice(-maxOutputBytes) : joined }
    }),
    Effect.catch(error => Effect.succeed({ exitCode: -1, output: error.message })),
  )

/** A `jj` workspace name is also a directory name, and the scratch one must not exist yet. */
const scratchName = (thread: string) => `rr7-repair-${sanitize(thread)}`

/**
 * Repairs the conflict one stacked unit introduced, or refuses and says why. Everything it needs is decided before it
 * writes: the root is trusted and canonical, the paths are safe, and the conflict is entirely one class. The repair
 * itself happens in a fresh scratch workspace, is verified there, and reaches the unit through one `jj squash` of the
 * exact allowed paths — so a failure anywhere leaves the stack's own behaviour untouched.
 */
export const repairStackConflict = (deps: StackRepairDependencies, request: StackRepairRequest): Effect.Effect<StackRepairOutcome, never, Kernel> =>
  Effect.gen(function* () {
    const refused = (reason: string): StackRepairOutcome => ({ _tag: 'refused', reason })

    // 1. Opt-in: an installation that names no checkout never repairs, which is the default.
    const configured = yield* Effect.option(Config.String(stackRepairRootEnv))
    if (Option.isNone(configured) || configured.value.trim() === '') return refused(`${stackRepairRootEnv} is not set, so no generated file is regenerated`)
    const configuredRoot = configured.value.trim()
    if (!deps.path.isAbsolute(configuredRoot)) return refused(`${stackRepairRootEnv} must be an absolute path, not \`${configuredRoot}\``)
    const root = yield* deps.fs.realPath(configuredRoot).pipe(Effect.option)
    if (Option.isNone(root)) return refused(`${stackRepairRootEnv} names \`${configuredRoot}\`, which cannot be read`)
    if (root.value !== configuredRoot) return refused(`${stackRepairRootEnv} must name a canonical path: \`${configuredRoot}\` is \`${root.value}\``)
    const info = yield* deps.fs.stat(root.value).pipe(Effect.option)
    if (Option.isNone(info) || info.value.type !== 'Directory') return refused(`${stackRepairRootEnv} names \`${root.value}\`, which is not a directory`)
    // 2. The one trusted checkout must be the repository the stack lands in: nothing else owns these files.
    const project = yield* deps.fs.realPath(request.project).pipe(Effect.option)
    if (Option.isNone(project) || project.value !== root.value)
      return refused(`${stackRepairRootEnv} names \`${root.value}\`, which is not the repository this stack lands in`)
    // 3. Trust: a missing or unreadable verdict denies, because the repair runs the checkout's own generator.
    if (!(yield* trustOf(root.value))) return refused(`the runtime does not report \`${root.value}\` as trusted, so its generator is not run`)

    // 4. The exact conflicts of the rebased unit, decoded from the diff template rather than scanned from the file.
    const listed = yield* deps.jj
      .text(['diff', '--from', request.parent, '--to', request.tip, '--template', 'if(target.conflict(), json(path) ++ "\n")'], {
        cwd: root.value,
        ignoreWorkingCopy: true,
      })
      .pipe(Effect.option)
    if (Option.isNone(listed)) return refused(`the conflicts of ${request.tip} could not be listed`)
    const paths = listed.value
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0)
      .flatMap(line => Option.toArray(decodePathJson(line)))
    if (paths.length === 0) return refused(`the unit's rebase reports no conflicted path`)
    const unsafe = paths.find(candidate => !safeConflictPath(candidate))
    if (unsafe !== undefined) return refused(`the conflict names \`${unsafe}\`, which is not a repository-relative path`)
    // 5. One class only: the append-only ledger, or registered generated files. Mixed classes park the unit.
    const ledger = paths.filter(candidate => candidate === appendOnlyLedger)
    const generatedPaths = paths.filter(candidate => candidate.endsWith(generatedSuffix))
    if (ledger.length > 0 && paths.length !== ledger.length)
      return refused(`the unit conflicts on ${paths.join(', ')}, which mixes the ledger with paths this repair does not regenerate`)
    if (ledger.length === 0 && generatedPaths.length !== paths.length)
      return refused(`the unit conflicts on ${paths.filter(candidate => !candidate.endsWith(generatedSuffix)).join(', ')}, which no generator owns`)
    if (ledger.length > 0 && ledger.length !== paths.length) return refused('the ledger conflict is not the only one')
    const indexOnly = ledger.length > 0
    if (indexOnly && paths.length > 1) return refused('the append-only ledger is the only file this repair merges by hand')
    const allowed = indexOnly ? [...ledger] : [...generatedPaths]

    // 6. Every path has all three sides; a side this repair could not read is a conflict it does not understand.
    for (const path of allowed) {
      const original = request.originals.get(path)
      if (original === undefined) return refused(`\`${path}\` was not part of the unit's own changes, so its merge base is unknown`)
      if (original.base === undefined) return refused(`\`${path}\` has no version on the base the merge started from`)
      if (original.unit === undefined) return refused(`\`${path}\` has no version on the unit's own side`)
      if (original.parent === undefined)
        return refused(`\`${path}\` has no version on the revision it was rebased onto, so it is a deletion, an addition or a rename`)
    }

    // 7. One scratch workspace, at the rebased tip: the repair is validated there and dropped whatever happens.
    const listedWorkspaces = yield* deps.jj.text(['workspace', 'list', '-T', 'name ++ "\n"'], { cwd: root.value, ignoreWorkingCopy: true }).pipe(Effect.option)
    if (Option.isNone(listedWorkspaces)) return refused("the project's workspaces could not be listed")
    const name = scratchName(request.thread)
    if (listedWorkspaces.value.split('\n').some(line => line.trim() === name))
      return refused(`the scratch workspace \`${name}\` already exists in this repository`)
    const holder = yield* deps.fs.makeTempDirectory({ prefix: 'notrecode-stack-repair-' }).pipe(Effect.option)
    if (Option.isNone(holder)) return refused('a temporary directory for the scratch workspace could not be created')
    const directory = deps.path.join(holder.value, 'worktree')
    /** Dropped on every path out: the name is freed and the working copy removed, so nothing half-repaired survives. */
    const dropScratch = deps.jj
      .text(['workspace', 'forget', name], { cwd: root.value })
      .pipe(Effect.ignore, Effect.andThen(deps.fs.remove(holder.value, { recursive: true, force: true }).pipe(Effect.ignore)))
    const added = yield* addWorkspace(deps.jj, {
      project: root.value,
      directory,
      name,
      revision: request.tip,
      full: yield* checksOutWholeTree(deps.jj, root.value),
    }).pipe(Effect.option)
    if (Option.isNone(added)) {
      yield* dropScratch
      return refused(`a scratch workspace at ${request.tip} could not be created`)
    }

    const outcome = yield* Effect.gen(function* () {
      // 8. The repaired bytes: the ledger merged as data, or each generated file seeded from the rebased parent.
      if (indexOnly) {
        const path = allowed[0] ?? appendOnlyLedger
        const original = request.originals.get(path)
        const merged = mergeAppendedRows({ base: original?.base, first: original?.parent, second: original?.unit })
        if (merged === undefined)
          return refused(
            `\`${path}\` is not an append-only conflict: a side edited bytes before its own appended rows, or added a row the other side also added`,
          )
        const target = deps.path.join(directory, path)
        yield* deps.fs.makeDirectory(deps.path.dirname(target), { recursive: true })
        yield* deps.fs.writeFileString(target, merged)
      } else {
        for (const path of allowed) {
          const seeded = request.originals.get(path)?.parent
          if (seeded === undefined) return refused(`\`${path}\` has no version on the revision it was rebased onto`)
          const target = deps.path.join(directory, path)
          yield* deps.fs.makeDirectory(deps.path.dirname(target), { recursive: true })
          yield* deps.fs.writeFileString(target, seeded)
        }
        // A checkout that pins its dependencies installs them here, scripts disabled, before a generator runs.
        const lockfile = yield* deps.fs.exists(deps.path.join(root.value, 'pnpm-lock.yaml')).pipe(Effect.orElseSucceed(() => false))
        if (lockfile) {
          const installed = yield* runCommand({
            spawner: deps.spawner,
            program: 'pnpm',
            args: ['install', '--frozen-lockfile', '--ignore-scripts'],
            cwd: directory,
            timeoutMs: request.timeoutMs,
          })
          if (installed.exitCode !== 0) return refused(`the scratch workspace's dependencies could not be installed: ${installed.output}`)
        }
        // The generator is asked by exact path, never a glob: `--only` is what tells a registered file from a stray one.
        const regen = deps.path.join(root.value, 'tooling', 'regen', 'main.ts')
        for (const path of allowed) {
          const regenerated = yield* runCommand({
            spawner: deps.spawner,
            program: 'node',
            args: [regen, '--only', path, '--root', directory],
            cwd: root.value,
            timeoutMs: request.timeoutMs,
          })
          if (regenerated.exitCode !== 0)
            return refused(`\`${path}\` is not a generated file \`${regen}\` owns, or its generator failed: ${regenerated.output}`)
        }
        const verified = yield* runCommand({
          spawner: deps.spawner,
          program: 'node',
          args: [regen, '--check', '--no-cache', ...allowed.flatMap(path => ['--only', path]), '--root', directory],
          cwd: root.value,
          timeoutMs: request.timeoutMs,
        })
        if (verified.exitCode !== 0) return refused(`the regenerated candidate is not what \`${regen}\` writes: ${verified.output}`)
      }

      // 9. The scratch's diff records it (this request's one snapshotting read), then reject any path outside the
      // conflict and any conflict left in its tree; the reads below see that record.
      const changed = yield* deps.jj.text(['diff', '--name-only', '--from', request.tip, '--to', '@'], { cwd: directory }).pipe(Effect.option)
      if (Option.isNone(changed)) return refused("the scratch workspace's changes could not be read")
      const touched = changed.value
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0)
      const outside = touched.filter(path => !allowed.includes(path))
      if (outside.length > 0) return refused(`the repair would change ${outside.join(', ')}, which the conflict does not name`)
      if (touched.length === 0) return refused('the repair changed nothing, so there is nothing to squash')
      const conflicted = yield* deps.jj
        .text(['log', '--no-graph', '-r', '@', '-T', 'if(conflict, "conflict", "clear")'], { cwd: directory, ignoreWorkingCopy: true })
        .pipe(Effect.option)
      if (Option.isNone(conflicted) || conflicted.value.trim() !== 'clear') return refused('the repaired candidate still holds a conflict')

      // 10. Preflight: the scratch is this project's, on this unit, whose parent is still the one it was rebased onto.
      // One repository has one root commit: comparing them is what proves the scratch is this project's workspace.
      const scratchRoot = yield* deps.jj
        .text(['log', '--no-graph', '-r', 'root()', '-T', 'commit_id'], { cwd: directory, ignoreWorkingCopy: true })
        .pipe(Effect.option)
      const projectRoot = yield* deps.jj
        .text(['log', '--no-graph', '-r', 'root()', '-T', 'commit_id'], { cwd: root.value, ignoreWorkingCopy: true })
        .pipe(Effect.option)
      if (Option.isNone(scratchRoot) || Option.isNone(projectRoot) || scratchRoot.value.trim() !== projectRoot.value.trim())
        return refused('the scratch workspace does not belong to this project')
      const scratchId = yield* deps.jj
        .text(['log', '--no-graph', '-r', '@', '-T', 'change_id'], { cwd: directory, ignoreWorkingCopy: true })
        .pipe(Effect.option)
      const scratchParent = yield* deps.jj
        .text(['log', '--no-graph', '-r', '@-', '-T', 'change_id'], { cwd: directory, ignoreWorkingCopy: true })
        .pipe(Effect.option)
      if (Option.isNone(scratchId) || Option.isNone(scratchParent) || scratchParent.value.trim() !== request.tip)
        return refused('the scratch workspace did not branch from this unit')
      const tipParent = yield* deps.jj
        .text(['log', '--no-graph', '-r', request.tip, '-T', 'parents.map(|p| p.commit_id()).join(" ")'], { cwd: root.value, ignoreWorkingCopy: true })
        .pipe(Effect.option)
      if (Option.isNone(tipParent) || tipParent.value.trim() !== request.parentCommit)
        return refused("the unit's parent moved since the rebase, so the repair would land on a different tree")
      const candidate = yield* deps.jj
        .text(['log', '--no-graph', '-r', '@', '-T', 'commit_id'], { cwd: directory, ignoreWorkingCopy: true })
        .pipe(Effect.option)
      if (Option.isNone(candidate)) return refused("the repaired candidate's commit could not be read")

      // 11. One squash of the exact allowed paths; the unit must then hold exactly the tree the scratch verified.
      const squashed = yield* deps.jj
        .text(['squash', '--from', scratchId.value.trim(), '--into', request.tip, '--use-destination-message', '--', ...allowed], { cwd: directory })
        .pipe(Effect.option)
      if (Option.isNone(squashed)) return refused('the repair could not be squashed into the unit')
      const drift = yield* deps.jj
        .text(['diff', '--name-only', '--from', candidate.value.trim(), '--to', request.tip], { cwd: root.value, ignoreWorkingCopy: true })
        .pipe(Effect.option)

      if (Option.isNone(drift) || drift.value.trim() !== '') return refused('the unit does not hold the tree the scratch workspace verified')
      return { _tag: 'repaired', paths: allowed } satisfies StackRepairOutcome
    }).pipe(Effect.ensuring(dropScratch))

    return outcome
  }).pipe(
    Effect.catchCause(cause => Effect.succeed({ _tag: 'refused' as const, reason: `the stack repair stopped: ${String(cause)}` } satisfies StackRepairOutcome)),
  )
