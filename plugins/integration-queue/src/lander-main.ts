import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Host } from '@notrecode/host/host'
import { Clock, Config, Console, Effect, FileSystem, Option, Path, Runtime, Schema, Stdio } from 'effect'
import { answerOnBase } from './base-reds.ts'
import { LanderBudget } from './lander-budget.ts'
import { LanderChangeIds } from './lander-change-ids.ts'
import { LanderDerived } from './lander-derived.ts'
import { LanderFlakes } from './lander-flakes.ts'
import { LanderGit } from './lander-git.ts'
import { LanderHostTimes } from './lander-host-times.ts'
import { LanderKnownReds } from './lander-known-reds.ts'
import { LanderMapAge } from './lander-map-age.ts'
import { LanderRebase } from './lander-rebase.ts'
import { LanderRedFirst } from './lander-red-first.ts'
import { LanderRedLine } from './lander-red-line.ts'
import { LanderRefusal } from './lander-refusal.ts'
import { LanderReuse } from './lander-reuse.ts'
import { LanderSelection } from './lander-selection.ts'
import { LanderStaticShadow } from './lander-static-shadow.ts'
import { LanderTestLog } from './lander-test-log.ts'
import { LanderTriage } from './lander-triage.ts'
import { WorkStamp } from './work-stamp.ts'

/**
 * `node plugins/integration-queue/src/lander-main.ts <command> <arg>...`, run by `land-git.sh` on the lander
 * (one-landing-path P16, the lander's TypeScript port). The README's "The lander CLI" lists every command.
 */

/** A command line this tool cannot read: exit 64, as the shell's usage errors. */
class LanderUsage extends Schema.TaggedError<LanderUsage>()('LanderUsage', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 64
}
/** A log vitest did not finish: exit 1 with nothing printed, as `grep -q` answers. */
class LanderIncomplete extends Schema.TaggedError<LanderIncomplete>()('LanderIncomplete', { log: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1
  override readonly [Runtime.errorReported] = false
}

/** A test gate triage does not pass: exit 1 with nothing more printed. */
class LanderRefused extends Schema.TaggedError<LanderRefused>()('LanderRefused', { gate: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1
  override readonly [Runtime.errorReported] = false
}

/** The host did not kill the step: an exit code of its own, because a process that crashes ends with 1. */
class LanderOwnRed extends Schema.TaggedError<LanderOwnRed>()('LanderOwnRed', { gate: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 4
  override readonly [Runtime.errorReported] = false
}

const readLog = Effect.fn('lander log read')(function* (log: string) {
  const fs = yield* FileSystem.FileSystem

  return yield* fs.readFileString(log).pipe(Effect.orElseSucceed(() => ''))
})

/** A red names a test file of the tree the lander runs in: an id whose file is not there is no red of this gate. */
const inTree = Effect.fn('lander failing ids in tree')(function* (ids: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const kept = yield* Effect.filter(ids, id => fs.exists(id.split(' > ')[0] ?? id).pipe(Effect.orElseSucceed(() => false)))
  // A wrong cwd or a file the line deleted drops reds: the gate log says which.
  const dropped = ids.filter(id => !kept.includes(id))
  if (dropped.length > 0) yield* Console.error(`lander: not counted, no such file in ${(yield* Path.Path).resolve('.')}: ${dropped.join(', ')}`)

  return kept
})

const dropPassed = Effect.fn('lander known reds drop')(function* (input: { readonly file: string; readonly logs: ReadonlyArray<string> }) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(input.file))) return
  const logs = yield* Effect.forEach(input.logs, readLog)
  const knownReds = yield* fs.readFileString(input.file)
  const next = LanderKnownReds.dropPassed({ knownReds, ranFiles: LanderTestLog.ranFiles(logs.join('\n')), failingIds: logs.flatMap(LanderTestLog.failingIds) })
  if (next === knownReds) return
  yield* fs.writeFileString(`${input.file}.tmp`, next)
  yield* fs.rename(`${input.file}.tmp`, input.file)
})

const replaceFile = Effect.fn('lander file replace')(function* (input: { readonly file: string; readonly before: string; readonly next: string }) {
  if (input.next === input.before) return
  const fs = yield* FileSystem.FileSystem
  yield* fs.writeFileString(`${input.file}.tmp`, input.next)
  yield* fs.rename(`${input.file}.tmp`, input.file)
})

const readLines = Effect.fn('lander lines read')(function* (file: string) {
  return (yield* readLog(file)).split('\n').filter(line => line !== '')
})

const carriedReds = Effect.fn('lander known reds read')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem

  return yield* Effect.filter(LanderKnownReds.redIds(yield* readLog(file)), id => fs.exists(LanderKnownReds.fileOf(id)).pipe(Effect.orElseSucceed(() => false)))
})

const forMain = Effect.fn('lander known reds new main')(function* (input: { readonly file: string; readonly main: string; readonly time: string }) {
  const knownReds = yield* readLog(input.file)
  if (LanderKnownReds.mainOf(knownReds) === input.main) return
  const carried = yield* carriedReds(input.file)
  yield* replaceFile({ file: input.file, before: '', next: LanderKnownReds.forNewMain({ main: input.main, time: input.time, carried }) })
})

const addRows = Effect.fn('lander known reds add')(function* (input: { readonly file: string; readonly rows: ReadonlyArray<string> }) {
  const knownReds = yield* readLog(input.file)
  yield* replaceFile({ file: input.file, before: knownReds, next: LanderKnownReds.addRows({ knownReds, rows: input.rows }) })
})

const record = Effect.fn('lander known reds record')(function* (input: { readonly file: string; readonly answered: string }) {
  const answers = LanderKnownReds.answers(yield* readLog(input.answered))
  yield* addRows({ file: input.file, rows: answers.checked.map(file => `checked ${file}`) })

  return answers.unknown
})

const rerun = Effect.fn('lander known reds rerun')(function* (input: { readonly file: string; readonly log: string; readonly files: ReadonlyArray<string> }) {
  const log = yield* readLog(input.log)
  if (!LanderTestLog.complete(log)) return
  yield* dropPassed({ file: input.file, logs: [input.log] })
  yield* addRows({
    file: input.file,
    rows: [...input.files.map(file => `checked ${file}`), ...(yield* inTree(LanderTestLog.failingIds(log))).map(id => `red ${id}`)],
  })
})

/** `kr-main-run <known reds> <main> <time> <rows file> newer|older`: what the run after the push saw, `LanderKnownReds.mainRun`. */
const mainRun = Effect.fn('lander known reds main run')(function* (input: {
  readonly file: string
  readonly main: string
  readonly time: string
  readonly rows: string
  readonly newer: boolean
}) {
  const knownReds = yield* readLog(input.file)
  const rows = yield* readLines(input.rows)
  yield* replaceFile({
    file: input.file,
    before: knownReds,
    next: LanderKnownReds.mainRun({ knownReds, main: input.main, time: input.time, rows, newer: input.newer }),
  })
})

const knownFlaky = Effect.fn('lander known flakes move')(function* (input: {
  readonly flakes: string
  readonly gates: string
  readonly gate: string
  readonly cut: string
  readonly tests: ReadonlyArray<string>
}) {
  const path = yield* Path.Path
  const known = LanderFlakes.recent({ flakes: yield* readLog(input.flakes), cut: input.cut })
  if (known.length === 0) return
  const newFile = path.join(input.gates, `${input.gate}.new`)
  const flakyFile = path.join(input.gates, `${input.gate}.flaky`)
  const before = yield* readLog(newFile)
  const moved = LanderFlakes.moveKnown({ known, newIds: before.split('\n').filter(line => line !== ''), tests: input.tests })
  if (moved.flaky.length === 0) return
  const flaky = yield* readLog(flakyFile)
  yield* replaceFile({ file: flakyFile, before: flaky, next: `${flaky}${moved.flaky.map(id => `${id}\n`).join('')}` })
  yield* writeLines({ file: path.join(input.gates, `${input.gate}.known`), lines: moved.flaky })
  yield* replaceFile({ file: newFile, before, next: moved.newIds.map(id => `${id}\n`).join('') })
})

const gateFile = Effect.fn('lander gate file')(function* (input: { readonly gates: string; readonly name: string }) {
  const path = yield* Path.Path

  return path.join(input.gates, input.name)
})

const writeLines = Effect.fn('lander lines write')(function* (input: { readonly file: string; readonly lines: ReadonlyArray<string> }) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.writeFileString(input.file, input.lines.map(line => `${line}\n`).join(''))
})

const triageNew = Effect.fn('lander triage new reds')(function* (input: { readonly gates: string; readonly gate: string }) {
  const failing = yield* readLines(yield* gateFile({ gates: input.gates, name: `${input.gate}.failing` }))
  const mainReds = yield* readLines(yield* gateFile({ gates: input.gates, name: 'reds.main' }))
  yield* writeLines({ file: yield* gateFile({ gates: input.gates, name: `${input.gate}.new` }), lines: LanderTriage.newReds({ failing, mainReds }) })
})

/** The rerun alone's completed runs in their order (rerun-alone.ts writes each to `<log>.<number>-<host>`). */
const rerunRuns = Effect.fn('lander rerun runs')(function* (input: { readonly gates: string; readonly gate: string }) {
  const fs = yield* FileSystem.FileSystem
  const prefix = `${input.gate}-rerun.log.`
  const runs = (yield* fs.readDirectory(input.gates)).flatMap(name => {
    const [, order, host] = name.startsWith(prefix) ? (/^(\d+)-(.+)$/u.exec(name.slice(prefix.length)) ?? []) : []

    return order === undefined || host === undefined || host.endsWith('.json') ? [] : [{ name, order: Number(order), host }]
  })
  const read = yield* Effect.forEach(
    runs.toSorted((a, b) => a.order - b.order),
    ({ name, host }) =>
      gateFile({ gates: input.gates, name }).pipe(
        Effect.flatMap(readLog),
        Effect.map(log => ({ host, log })),
      ),
  )

  return read
    .filter(({ log }) => LanderTestLog.complete(log))
    .map(({ host, log }) => ({ host, files: LanderTestLog.ranFiles(log), redIds: LanderTestLog.failingIds(log) }))
})

/** `triage-rerun <gates> <gate> <code> [<the line's test file>...]`: prints why a red another host passed stays the line's. */
const triageRerun = Effect.fn('lander triage rerun split')(function* (input: {
  readonly gates: string
  readonly gate: string
  readonly rerunCode: number
  readonly tests: ReadonlyArray<string>
}) {
  const rerunIds = yield* inTree(LanderTestLog.failingIds(yield* readLog(yield* gateFile({ gates: input.gates, name: `${input.gate}-rerun.log` }))))
  const newFile = yield* gateFile({ gates: input.gates, name: `${input.gate}.new` })
  const newIds = yield* readLines(newFile)
  const split = LanderTriage.afterRerun({ newIds, rerunIds, rerunCode: input.rerunCode })
  const host = LanderTriage.hostReds({ flaky: split.flaky, runs: yield* rerunRuns(input), tests: input.tests })
  const stays = new Set([...split.newIds, ...host.own.map(red => red.id)])
  yield* writeLines({ file: yield* gateFile({ gates: input.gates, name: `${input.gate}.rerun` }), lines: rerunIds })
  yield* writeLines({ file: yield* gateFile({ gates: input.gates, name: `${input.gate}.flaky` }), lines: host.flaky })
  yield* writeLines({ file: yield* gateFile({ gates: input.gates, name: `${input.gate}.hostred` }), lines: host.hostRed.map(red => red.id) })
  yield* writeLines({
    file: yield* gateFile({ gates: input.gates, name: `${input.gate}.hostred.said` }),
    lines: LanderTriage.hostRedLines(host.hostRed),
  })
  yield* writeLines({ file: newFile, lines: newIds.filter(id => stays.has(id)) })

  return LanderTriage.hostRedTexts({ gate: input.gate, reds: host.own }).map(
    text => `${text}: the line changed this file, so the other machine's pass does not clear it`,
  )
})

/** `triage-rerun <gates> <gate> cut`: the deadline stopped the rerun; prints the files it did not finish. */
const triageCut = Effect.fn('lander triage cut rerun split')(function* (input: { readonly gates: string; readonly gate: string }) {
  const log = yield* readLog(yield* gateFile({ gates: input.gates, name: `${input.gate}-rerun.log` }))
  const redIds = yield* inTree(LanderTestLog.finishedRedIds(log))
  const newFile = yield* gateFile({ gates: input.gates, name: `${input.gate}.new` })
  const split = LanderTriage.afterCut({ newIds: yield* readLines(newFile), ranFiles: LanderTestLog.ranFiles(log), redIds })
  const flakyFile = yield* gateFile({ gates: input.gates, name: `${input.gate}.flaky` })
  yield* writeLines({ file: yield* gateFile({ gates: input.gates, name: `${input.gate}.rerun` }), lines: redIds })
  yield* writeLines({ file: newFile, lines: split.newIds })
  yield* writeLines({ file: flakyFile, lines: [...(yield* readLines(flakyFile)), ...split.flaky] })

  return split.unanswered
})

const triageFlakes = Effect.fn('lander triage flakes record')(function* (input: {
  readonly gates: string
  readonly gate: string
  readonly flakes: string
  readonly time: string
  readonly members: string
}) {
  const fs = yield* FileSystem.FileSystem
  const flaky = yield* readLines(yield* gateFile({ gates: input.gates, name: `${input.gate}.flaky` }))
  const known = yield* readLines(yield* gateFile({ gates: input.gates, name: `${input.gate}.known` }))
  const rows = LanderTriage.flakeRows({ time: input.time, members: input.members.split(','), flaky, known })
  if (rows !== '') yield* fs.writeFileString(input.flakes, rows, { flag: 'a' })
})

const triageVerdict = Effect.fn('lander triage verdict')(function* (input: { readonly gates: string; readonly gate: string; readonly strict: boolean }) {
  const fs = yield* FileSystem.FileSystem
  const read = (name: string) => gateFile({ gates: input.gates, name }).pipe(Effect.flatMap(readLines))
  const whereFile = yield* gateFile({ gates: input.gates, name: `${input.gate}.rerunwhere` })
  const rerunWhere = (yield* fs.exists(whereFile)) ? LanderTriage.rerunWhere(yield* readLog(whereFile)) : undefined

  return LanderTriage.verdict({
    gate: input.gate,
    failing: yield* read(`${input.gate}.failing`),
    mainReds: yield* read('reds.main'),
    newIds: yield* read(`${input.gate}.new`),
    flaky: yield* read(`${input.gate}.flaky`),
    hostRed: LanderTriage.saidHostReds((yield* read(`${input.gate}.hostred.said`)).join('\n')),
    strict: input.strict,
    rerunWhere,
  })
})

const triageEarly = Effect.fn('lander early triage')(function* (gates: string) {
  const fs = yield* FileSystem.FileSystem
  const file = (name: string) => gateFile({ gates, name })

  return LanderTriage.refusesEarly({
    newIds: yield* readLines(yield* file('floor.new')),
    untriaged: yield* fs.exists(yield* file('floor.untriaged')),
    rerunWhere: LanderTriage.rerunWhere(yield* readLog(yield* file('floor.rerunwhere'))),
    readsGenerated: LanderDerived.readsGenerated,
  })
})

const derivedOwned = Effect.fn('lander derived owned')(function* (gates: string) {
  const fs = yield* FileSystem.FileSystem
  const rcs = Object.fromEntries(
    yield* Effect.forEach(LanderDerived.steps, step =>
      gateFile({ gates, name: `${step}.rc` }).pipe(
        Effect.flatMap(file => fs.readFileString(file)),
        Effect.map(rc => [step, rc.trim()] as const),
        Effect.orElseSucceed(() => [step, undefined] as const),
      ),
    ),
  )

  return LanderDerived.owned({ rcs, newTests: yield* readLines(yield* gateFile({ gates, name: 'tests.new' })) })
})

const triageSkip = Effect.fn('lander triage skip')(function* (gates: string) {
  return LanderTriage.skipStep(yield* Effect.forEach(['typecheck', 'lint'], step => stepState({ gates, step })))
})

const hostSteps = ['typecheck', 'lint', 'fmt', 'regen', 'map', 'features', 'tests', 'system']

/** The unit floor is a part of the tests step: its whole answer, else the one of the part that started early. */
const rcFiles = (step: string) => (step === 'floor' ? ['tests.floor.rc', 'floor.early.rc'] : [`${step}.rc`])

const stepState = Effect.fn('lander step state read')(function* (input: { readonly gates: string; readonly step: string }) {
  const fs = yield* FileSystem.FileSystem
  const readRc = (name: string) =>
    gateFile({ gates: input.gates, name }).pipe(
      Effect.flatMap(file => fs.readFileString(file)),
      Effect.map(text => text.trim()),
    )

  return {
    step: input.step,
    rc: yield* Effect.firstSuccessOf(rcFiles(input.step).map(readRc)).pipe(Effect.orElseSucceed(() => undefined)),
    killed: yield* fs.exists(yield* gateFile({ gates: input.gates, name: `${input.step}.killed` })),
  }
})

const hostVerdict = Effect.fn('lander host verdict')(function* (input: { readonly step: string; readonly why: string; readonly gates: string }) {
  const fs = yield* FileSystem.FileSystem
  const state = yield* stepState({ gates: input.gates, step: input.step })
  if (state.rc === '0') return
  if (LanderTriage.hostDeath(state))
    yield* fs.writeFileString(yield* gateFile({ gates: input.gates, name: `${input.step}.host` }), LanderTriage.hostNote({ step: input.step, why: input.why }))

  return yield* new LanderRefused({ gate: input.step, hint: 'The retried step is still red: the gate names it.' })
})

const staticShadowRecord = Effect.fn('lander static shadow record')(function* (input: {
  readonly step: string
  readonly rc: number
  readonly gates: string
  readonly time: string
}) {
  const fs = yield* FileSystem.FileSystem
  const file = (name: string) => gateFile({ gates: input.gates, name })
  const record = LanderStaticShadow.record({ step: input.step, rc: input.rc, output: yield* readLog(yield* file(`${input.step}.m3.log`)), time: input.time })
  yield* fs.writeFileString(yield* file(`${input.step}.m3.rc`), `${input.rc}\n`)
  if (record.line !== '') yield* fs.writeFileString(yield* file(`${input.step}.m3`), `${record.line}\n`)
  yield* fs.writeFileString(yield* file('static-shadow.log'), record.shadowLog, { flag: 'a' })
  if (record.note !== '') yield* fs.writeFileString(yield* file('select.note'), record.note, { flag: 'a' })
})

/**
 * A checkout every lander tree takes after `git checkout` (the gate's, the main rerun's and main-check's): untracked files
 * go, and so does a package directory the tree deleted, which keeps its ignored content behind (`git clean -fd` never
 * removes an ignored file) so a walk over the tree reads a package that is not there. A directory under apps, packages
 * or plugins that git tracks no file in is not part of the build. Seq 3020: only the gate dropped them; the main
 * rerun kept `plugins/observability/node_modules` after main deleted the plugin, its feature-map test passed there, and
 * the gate blamed main's red on the line.
 *
 * It never deletes through a link. When `packages` itself is a link git does not track, the link goes and what it leads
 * to stays: its folders are not this tree's, git tracks nothing in them, and 2026-12-24 two scratch trees lost the
 * `packages` of the checkout they had linked to.
 */
const cleanCheckout = Effect.fn('lander checkout clean')(function* (work: string) {
  yield* LanderGit.gitOrFail({ work, args: ['clean', '-fdq', '-e', 'node_modules'] })
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const candidates = yield* Effect.forEach(['apps', 'packages', 'plugins'], root =>
    Effect.gen(function* () {
      if (Option.isSome(yield* fs.readLink(path.join(work, root)).pipe(Effect.option))) return [root]
      const names = yield* fs.readDirectory(path.join(work, root))

      return names.toSorted().map(name => `${root}/${name}`)
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])),
  )
  const stale = yield* Effect.filter(candidates.flat(), dir =>
    Effect.gen(function* () {
      const info = yield* fs.stat(path.join(work, dir)).pipe(Effect.option)
      if (Option.isNone(info) || info.value.type !== 'Directory') return false

      return Option.getOrElse(yield* LanderGit.git(work, ['ls-files', '--', dir]), () => 'tracked') === ''
    }),
  )
  yield* Effect.forEach(stale, dir => fs.remove(path.join(work, dir), { recursive: true }))

  return stale
})

const derivedCommit = Effect.fn('lander derived commit')(function* (input: { readonly work: string; readonly start: number }) {
  const elapsed = Clock.currentTimeMillis.pipe(Effect.map(now => Math.floor(now / 1000) - input.start))
  if (Option.getOrElse(yield* LanderGit.git(input.work, ['status', '--porcelain']), () => '') === '')
    return LanderDerived.note({ files: 0, seconds: yield* elapsed })
  yield* LanderGit.gitOrFail({ work: input.work, args: ['add', '-A'] })
  const files = (yield* LanderGit.gitOrFail({ work: input.work, args: ['diff', '--cached', '--name-only'] })).split('\n').filter(file => file !== '')
  yield* LanderGit.gitOrFail({
    work: input.work,
    args: [
      'commit',
      '-q',
      '-m',
      'chore(derived): regenerate what the line left stale',
      '-m',
      'Derived files come from source. The landing batch regenerates them on the staged tree and commits the result, so a stale copy never refuses a line; the gate checks the committed tree again.',
      '-m',
      `Files: ${files.join(' ').slice(0, 300)}`,
    ],
  })

  return LanderDerived.note({ files: files.length, seconds: yield* elapsed })
})

const decodeGuards = Schema.decodeUnknownOption(Schema.Array(Schema.String))

/** The gated tree's own tree guards among the files, by its own `tree-guards.ts`; none when the tree has no such module. */
const ownTreeGuards = Effect.fn('lander own tree guards')(function* (input: { readonly gates: string; readonly files: ReadonlyArray<string> }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const module = path.resolve('plugins/project-checks/src/tree-guards.ts')
  if (!(yield* fs.exists(module).pipe(Effect.orElseSucceed(() => false)))) return []
  const loaded: { readonly treeGuardsIn?: unknown } = yield* Effect.tryPromise(() => import(module)).pipe(Effect.orElseSucceed(() => ({})))
  const found = typeof loaded.treeGuardsIn === 'function' ? decodeGuards(loaded.treeGuardsIn(input.files)) : Option.none()
  const guards = Option.getOrElse(found, () => [])
  yield* fs.makeDirectory(input.gates, { recursive: true })
  yield* fs.writeFileString(path.join(input.gates, 'own-guards.txt'), guards.map(guard => `${guard}\n`).join(''))

  return guards
})

const recordAnswer = Effect.fn('lander record answer')(function* (input: {
  readonly map: string
  readonly base: string
  readonly repo: string
  readonly gates: string
  readonly files: ReadonlyArray<string>
}) {
  const ownGuards = yield* ownTreeGuards({ gates: input.gates, files: input.files })

  return yield* answerOnBase({ mapDir: input.map, base: input.base, repo: input.repo, ownGuards, files: input.files }).pipe(
    Effect.orElseSucceed(() => input.files.map(file => `unknown ${file}`)),
  )
})

const carryChangeIds = Effect.fn('lander change ids carry')(function* (input: {
  readonly work: string
  readonly base: string
  readonly tip: string
  /** WH25: `Work-Item` ids for each replayed commit that names no work, from the queuing thread's links. */
  readonly items: ReadonlyArray<string>
}) {
  const lines = (text: string) => text.split('\n').filter(line => line !== '')
  const identity = (sha: string) => LanderGit.gitOrFail({ work: input.work, args: ['log', '-1', '--format=%an%x1f%ae%x1f%at%x1f%B', sha] })
  const originals = yield* Effect.forEach(lines(yield* LanderGit.gitOrFail({ work: input.work, args: ['rev-list', `origin/main..${input.tip}`] })), sha =>
    Effect.all({ id: LanderGit.gitOrFail({ work: input.work, args: ['cat-file', 'commit', sha] }).pipe(Effect.map(LanderChangeIds.of)), key: identity(sha) }),
  )
  const ids = new Map(
    originals.flatMap((original): ReadonlyArray<readonly [string, string]> => (original.id === undefined ? [] : [[original.key, original.id]])).toReversed(),
  )
  const replayed = lines(yield* LanderGit.gitOrFail({ work: input.work, args: ['rev-list', '--first-parent', '--reverse', `${input.base}..HEAD`] }))

  return yield* Effect.reduce(
    replayed,
    () => input.base,
    (next: string, sha) =>
      Effect.gen(function* () {
        const id = ids.get(yield* identity(sha))
        const commit = yield* LanderGit.gitOrFail({ work: input.work, args: ['cat-file', 'commit', sha] })
        const parent = (yield* LanderGit.gitOrFail({ work: input.work, args: ['rev-parse', `${sha}^`] })).trim()
        const stamps = LanderChangeIds.stamps(commit, input.items)
        if (parent === next && (id === undefined || LanderChangeIds.of(commit) !== undefined) && !stamps) return sha
        const rewritten = LanderChangeIds.rewrite({ commit, parent: next, id, items: input.items })

        return (yield* LanderGit.gitOrFail({ work: input.work, args: ['hash-object', '-t', 'commit', '-w', '--stdin'], stdin: rewritten })).trim()
      }),
  )
})

const mapAgeNote = Effect.fn('lander map age note')(function* (input: { readonly work: string; readonly map: string; readonly stale: number }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const main = yield* LanderGit.git(input.work, ['rev-parse', 'origin/main'])
  if (Option.isNone(main)) return ''
  const shaFile = path.join(input.map, 'sha')
  const recorded = (yield* fs.exists(shaFile)) ? (yield* readLog(shaFile)).replace(/\s/gu, '') : undefined
  if (recorded === undefined || recorded === '')
    return LanderMapAge.note({ recorded, inClone: false, behind: undefined, stale: input.stale, date: '', foldedAgo: undefined })
  const inClone = Option.isSome(yield* LanderGit.git(input.work, ['cat-file', '-e', `${recorded}^{commit}`]))
  if (!inClone) return LanderMapAge.note({ recorded, inClone, behind: undefined, stale: input.stale, date: '', foldedAgo: undefined })
  const behind = Option.map(yield* LanderGit.git(input.work, ['rev-list', '--first-parent', '--count', `${recorded}..${main.value}`]), Number)
  const date = Option.getOrElse(yield* LanderGit.git(input.work, ['log', '-1', '--format=%cs', recorded]), () => '')

  const folded = Number((yield* readLog(path.join(input.map, 'folded'))).trim())
  const foldedAgo = folded > 0 ? (yield* Clock.currentTimeMillis) - folded : undefined

  return LanderMapAge.note({ recorded, inClone, behind: Option.getOrUndefined(behind), stale: input.stale, date, foldedAgo })
})

const readStepLog = Effect.fn('lander step log read')(function* (input: { readonly gates: string; readonly step: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(input.gates, `${input.step}.log`)

  return (yield* fs.exists(file)) ? yield* readLog(file) : undefined
})

const reproCommand = Effect.fn('lander repro build')(function* (input: {
  readonly gate: string
  readonly gates: string
  readonly reds: string
  readonly maxWorkers: number
  readonly sha: string
  readonly tests: ReadonlyArray<string>
}) {
  const commands = yield* Effect.forEach(LanderRefusal.redSteps(input), step =>
    readStepLog({ gates: input.gates, step }).pipe(
      Effect.map(log => LanderRefusal.stepCommand({ step, log: log ?? '', tests: input.tests, maxWorkers: input.maxWorkers }) ?? []),
    ),
  )

  return LanderRefusal.repro({ sha: input.sha, commands: commands.flat() })
})

const logTail = Effect.fn('lander log tail')(function* (input: { readonly gate: string; readonly gates: string; readonly reds: string }) {
  const logs = yield* Effect.forEach(LanderRefusal.redSteps(input), step => readStepLog({ gates: input.gates, step }).pipe(Effect.map(log => ({ step, log }))))

  return LanderRefusal.logTail({ logs })
})

const budgetSlow = Effect.fn('lander budget slow')(function* (input: {
  readonly results: string
  readonly maxSeconds: number
  readonly gates: string
  readonly files: ReadonlyArray<string>
}) {
  const split = LanderBudget.dropSlow({ durations: LanderBudget.durationsOf(yield* readLog(input.results)), maxSeconds: input.maxSeconds, files: input.files })
  yield* writeLines({ file: yield* gateFile({ gates: input.gates, name: 'slow.files' }), lines: split.slow })

  return split.kept
})

/** `host-times`: what each unit file costs on this host, for every later step that prices tests. */
const hostTimes = Effect.fn('lander host times price')(function* (input: {
  readonly gates: string
  readonly results: string
  readonly kept: string
  readonly maxSeconds: number
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const names = yield* fs.readDirectory(input.kept).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  // A name opens with the gate's time, so the last name is the newest gate; a dot opens one still being written.
  const newest = names.filter(name => !name.startsWith('.')).toSorted((a, b) => (a < b ? 1 : -1))
  const priced = LanderHostTimes.price({
    shared: yield* readLog(input.results),
    gates: yield* Effect.forEach(newest, name => readLog(path.join(input.kept, name)), { concurrency: 16 }),
    listing: yield* readLog(yield* gateFile({ gates: input.gates, name: 'test-blobs' })),
    maxSeconds: input.maxSeconds,
  })
  yield* writeLines({ file: yield* gateFile({ gates: input.gates, name: 'host-slow.files' }), lines: priced.slow })
  yield* fs.writeFileString(yield* gateFile({ gates: input.gates, name: 'host-times.json' }), priced.results)
})

/** `keep-times`: the rows of this gate the next ones price by. */
const keepTimes = Effect.fn('lander host times rows')(function* (input: { readonly gates: string; readonly hosts: string }) {
  const read = (name: string) => Effect.flatMap(gateFile({ gates: input.gates, name }), readLog)

  return LanderHostTimes.rows({
    logs: yield* Effect.forEach(['floor.log', 'tests.log'], read),
    hosts: yield* readLog(input.hosts),
    listing: yield* read('test-blobs'),
  })
})

const budgetFull = Effect.fn('lander budget full')(function* (input: {
  readonly results: string
  readonly gates: string
  readonly guards: string
  readonly budgetSeconds: number
  readonly maxFiles: number
  readonly overheadSeconds: number
  readonly unknownCost: number
  readonly changed: string
  readonly files: ReadonlyArray<string>
}) {
  const fs = yield* FileSystem.FileSystem
  const full = LanderBudget.full({
    durations: LanderBudget.durationsOf(yield* readLog(input.results)),
    budgetSeconds: input.budgetSeconds,
    maxFiles: input.maxFiles,
    overheadSeconds: input.overheadSeconds,
    unknownCost: input.unknownCost,
    always: [...(yield* readLines(input.guards)), ...input.changed.split(' ').filter(file => file !== '')],
    slow: yield* readLines(yield* gateFile({ gates: input.gates, name: 'slow.files' })),
    files: input.files,
  })
  yield* writeLines({ file: yield* gateFile({ gates: input.gates, name: 'deferred.full' }), lines: full.deferred })
  const unknownFile = yield* gateFile({ gates: input.gates, name: 'deferred.unknown' })
  if (full.unknown === undefined) yield* fs.remove(unknownFile, { force: true })
  else yield* writeLines({ file: unknownFile, lines: [full.unknown] })

  return full.kept
})

const budgetNote = Effect.fn('lander budget note')(function* (input: { readonly gates: string; readonly unknownCost: number; readonly budgetSeconds: string }) {
  const fs = yield* FileSystem.FileSystem
  const unknownFile = yield* gateFile({ gates: input.gates, name: 'deferred.unknown' })
  const unknown = (yield* fs.exists(unknownFile)) ? (yield* readLog(unknownFile)).replace(/\s/g, '') : undefined

  return LanderBudget.fullNote({
    deferred: yield* readLines(yield* gateFile({ gates: input.gates, name: 'deferred.full' })),
    unknown,
    unknownCost: input.unknownCost,
    budgetSeconds: input.budgetSeconds,
  })
})

const floorSplit = Effect.fn('lander floor split')(function* (input: {
  readonly gates: string
  readonly guards: string
  readonly changed: string
  readonly files: ReadonlyArray<string>
}) {
  const split = LanderBudget.floorSplit({ always: [...input.guards.split('\n'), ...input.changed.split(' ')], files: input.files })
  yield* writeLines({ file: yield* gateFile({ gates: input.gates, name: 'floor.files' }), lines: split.floor })
  yield* writeLines({ file: yield* gateFile({ gates: input.gates, name: 'extra.files' }), lines: split.extra })
})

/** The earlier gates kept under the gate logs that name a red test, oldest first; a folder without both files says nothing. */
const gateHistory = Effect.fn('lander gate history')(function* (gateLogs: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const folders = yield* fs.readDirectory(gateLogs).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const gates = yield* Effect.forEach(
    folders,
    folder =>
      Effect.all({
        changed: readLines(path.join(gateLogs, folder, 'changed.files')),
        red: Effect.map(readLines(path.join(gateLogs, folder, 'tests.failing')), ids => ids.map(LanderKnownReds.fileOf)),
      }),
    { concurrency: 16 },
  )

  return gates.filter(gate => gate.red.length > 0)
})

/**
 * The test files an earlier gate on this host refused a line for: its `tests.new`, which already leaves out main's reds
 * and what passed on a second try. This gate's own folder is not kept yet, so nothing here is later than its start.
 */
const redBefore = Effect.fn('lander red before')(function* (gateLogs: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const folders = yield* fs.readDirectory(gateLogs).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const reds = yield* Effect.forEach(folders, folder => readLines(path.join(gateLogs, folder, 'tests.new')), { concurrency: 16 })

  return LanderRedFirst.before(reds.map(ids => ids.map(LanderKnownReds.fileOf)))
})

/**
 * Moves the files most likely red to the front of the floor (2026-12-23): the deadline cuts the end of the rest, and the
 * rest ran longest first, so a red in a short file showed last or went to main-check. Prints them in order, for
 * `LAND_RED_FIRST`; with no scored file the floor and the rest stay as `floor-split` wrote them.
 */
const redFirst = Effect.fn('lander red first')(function* (input: {
  readonly gates: string
  readonly gateLogs: string
  readonly results: string
  readonly count: number
}) {
  const floorFile = yield* gateFile({ gates: input.gates, name: 'floor.files' })
  const extraFile = yield* gateFile({ gates: input.gates, name: 'extra.files' })
  const floor = yield* readLines(floorFile)
  const extra = yield* readLines(extraFile)
  const head = LanderRedFirst.head({
    files: [...floor, ...extra],
    changed: yield* readLines(yield* gateFile({ gates: input.gates, name: 'changed.files' })),
    history: yield* gateHistory(input.gateLogs),
    durations: LanderBudget.durationsOf(yield* readLog(input.results)),
    count: input.count,
  })
  if (head.length === 0) return head
  const first = new Set(head)
  yield* writeLines({ file: floorFile, lines: [...head, ...floor.filter(file => !first.has(file))] })
  yield* writeLines({ file: extraFile, lines: extra.filter(file => !first.has(file)) })

  return head
})

/** What each test step the deadline can cut keeps: the floor's own log (the system floor runs first into the step's log), the rest's files, the step's log. */
const cutFiles = {
  tests: { floor: 'floor.log', extra: 'extra.files', log: 'tests.log' },
  system: { floor: undefined, extra: 'system.extra.files', log: 'system.log' },
} as const

/**
 * A test step the deadline cut after a green floor (bd84b1eb, 2026-12-22): a rest file that finished red before the cut
 * counts and goes through triage, and only the files the rest never finished are untested. Writes the step's log (the
 * floor's, the rest's partial output, and a summary naming the finished reds, so triage reads them as any red) and prints
 * `<rc> <unfinished files>`.
 */
const deadlineCut = Effect.fn('lander deadline cut')(function* (input: {
  readonly gates: string
  readonly step: keyof typeof cutFiles
  readonly logs: ReadonlyArray<string>
}) {
  const files = cutFiles[input.step]
  const partial = (yield* Effect.forEach(input.logs, readLog)).join('\n')
  const floor = files.floor === undefined ? '' : `${yield* readLog(yield* gateFile({ gates: input.gates, name: files.floor }))}\n`
  const ended = new Set(LanderTestLog.endedFiles(partial))
  const unfinished = (yield* readLines(yield* gateFile({ gates: input.gates, name: files.extra }))).filter(file => !ended.has(file))
  const reds = yield* inTree(LanderTestLog.finishedRedIds(partial))
  // Whole or not at all: the log is one of its own inputs, and the gate asks again when this died.
  yield* replaceFile({
    file: yield* gateFile({ gates: input.gates, name: files.log }),
    before: partial,
    next: `${floor}${partial}\n${LanderTestLog.cutSummary(reds)}`,
  })
  yield* Console.log(`${reds.length === 0 ? 0 : 1} ${unfinished.length}`)
})

const redLine = Effect.fn('lander red line')(function* (input: { readonly gate: string; readonly gates: string }) {
  const file = (suffix: string) => gateFile({ gates: input.gates, name: `${input.gate}${suffix}` })
  const text = (suffix: string) =>
    file(suffix).pipe(
      Effect.flatMap(readLog),
      Effect.map(content => content.replace(/\n+$/u, '')),
    )
  const lines = (suffix: string) => file(suffix).pipe(Effect.flatMap(readLines))

  return LanderRedLine.of({
    gate: input.gate,
    log: yield* readLog(yield* file('.log')),
    rc: (yield* text('.rc')).trim(),
    failing: yield* lines('.failing'),
    mainReds: yield* readLines(yield* gateFile({ gates: input.gates, name: 'reds.main' })),
    newIds: yield* lines('.new'),
    flaky: yield* lines('.flaky'),
    rerunWhere: LanderTriage.rerunWhere(yield* text('.rerunwhere')),
    shadow: yield* text('.shadow'),
    m3: yield* text('.m3'),
  })
})

const existing = Effect.fn('lander existing files')(function* (files: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem

  return yield* Effect.filter(files, file => fs.exists(file).pipe(Effect.orElseSucceed(() => false)))
})

/** `reuse <gates>`: the verdict line's count of the checks this gate reused and ran, from its own logs, and the Node it ran on. */
const reuse = Effect.fn('lander reuse count')(function* (gates: string) {
  const fs = yield* FileSystem.FileSystem
  const log = (name: string) => gateFile({ gates, name }).pipe(Effect.flatMap(readLog))
  const steps = yield* Effect.forEach([...LanderReuse.staticSteps, 'tests', 'system'], name => Effect.map(log(`${name}.log`), text => [name, text] as const))
  const shards = yield* fs.readDirectory(`${gates}/shards`).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const runs = ['tests.log', 'floor.log', 'floor.late.log', 'system.log', ...shards.filter(name => name.endsWith('.log')).map(name => `shards/${name}`)]
  const plan = yield* log('cache-plan.json')
  const host = yield* Host

  return LanderReuse.line({
    logs: new Map(steps),
    ranFiles: LanderTestLog.ranFiles((yield* Effect.forEach(runs, log)).join('\n')),
    servedFiles: LanderSelection.cacheHits(plan === '' ? yield* log('floor.cache.json') : plan),
    node: host.nodeVersion === undefined ? 'unknown' : `v${host.nodeVersion}`,
  })
})

/** The test files an earlier gate refused a line for, as `red-before` listed them for this gate. */
const failedBefore = (gates: string) =>
  Effect.map(Effect.flatMap(gateFile({ gates, name: 'red-before.files' }), readLines), (files): ReadonlySet<string> => new Set(files))

/** A selection's files with the guards and re-gate files that exist, and the note the verdict carries; a refused one fails. */
const selectFiles = Effect.fn('lander select files')(function* (input: {
  readonly gates: string
  readonly fileMax: string
  readonly treeGuards: string
  readonly regate: ReadonlyArray<string>
}) {
  const fs = yield* FileSystem.FileSystem
  const selection = LanderSelection.decode(yield* readLog(`${input.gates}/select.json`))
  if (selection._tag === 'None' || selection.value._tag === 'Full') {
    return yield* new LanderRefused({ gate: 'select', hint: 'The selector refused: select-reason names why.' })
  }
  const files = LanderSelection.files({
    files: selection.value.files,
    added: selection.value.added,
    treeGuards: yield* existing(yield* readLines(input.treeGuards)),
    regate: yield* existing(input.regate),
  })
  const failed = yield* failedBefore(input.gates)
  const direct = LanderSelection.direct({ files, close: selection.value.close, failed })
  yield* fs.writeFileString(`${input.gates}/direct.files`, direct.map(file => `${file}\n`).join(''))
  yield* fs.writeFileString(
    `${input.gates}/failed.files`,
    direct
      .filter(file => failed.has(file))
      .map(file => `${file}\n`)
      .join(''),
  )
  yield* fs.writeFileString(
    `${input.gates}/select.note`,
    `${LanderSelection.note({
      count: files.length,
      fileMax: input.fileMax,
      added: selection.value.added,
      bounded: selection.value.bounded,
      deferred: selection.value.deferred,
      unrelated: selection.value.unrelated,
      fallbacks: selection.value.fallbacks,
    })}\n`,
  )

  return files
})

/** The files of a gate's rest that no log in `logs` shows ended. A file that skips itself ended too. */
const restWaiting = Effect.fn('lander rest waiting')(function* (input: { readonly gates: string; readonly logs: ReadonlyArray<string> }) {
  const rest = yield* readLines(yield* gateFile({ gates: input.gates, name: cutFiles.tests.extra }))
  const ended = new Set(LanderTestLog.endedFiles((yield* Effect.forEach(input.logs, readLog)).join('\n')))

  return rest.filter(file => !ended.has(file))
})

/** The files of `LanderSelection.direct` among them: what the gate's deadline waits for. */
const directWaiting = Effect.fn('lander direct waiting')(function* (input: { readonly gates: string; readonly logs: ReadonlyArray<string> }) {
  const direct = yield* readLines(yield* gateFile({ gates: input.gates, name: 'direct.files' }))
  if (direct.length === 0) return []
  const waiting = new Set(yield* restWaiting(input))

  return direct.filter(file => waiting.has(file))
})

/** `LanderSelection.directNote` of a finished gate, with the whole list in `direct.unrun`; `logs` are those of a rest that was cut. */
const directNote = Effect.fn('lander direct note')(function* (input: { readonly gates: string; readonly logs: ReadonlyArray<string> }) {
  const fs = yield* FileSystem.FileSystem
  const selection = LanderSelection.decode(yield* readLog(`${input.gates}/select.json`))
  if (selection._tag === 'None' || selection.value._tag === 'Full') return ''
  const cut = input.logs.length === 0 ? [] : yield* directWaiting(input)
  const failed = yield* failedBefore(input.gates)
  const close = selection.value.close ?? {}
  const deferred = selection.value.deferred?.files ?? []
  const left = selection.value.direct?.left ?? []
  const unrun = [...new Set([...cut, ...left, ...deferred.filter(file => failed.has(file))])]
  yield* fs.writeFileString(`${input.gates}/direct.unrun`, unrun.map(file => `${file}\n`).join(''))
  const counted = new Set(left)
  const failedOnly = [...new Set([...selection.value.files, ...deferred])].filter(file => failed.has(file) && close[file] === undefined && !counted.has(file))

  return LanderSelection.directNote({
    count: Math.max(unrun.length, (selection.value.direct?.count ?? 0) + failedOnly.length),
    unrun,
    why: selection.value.why,
    failed,
  })
})

/** `LanderSelection.linkedNote` of the other files the gate left out for time, with the whole list and its reasons in `linked.unrun`; every file it left out goes to `unrun.files`. */
const linkedNote = Effect.fn('lander linked note')(function* (input: { readonly gates: string; readonly logs: ReadonlyArray<string> }) {
  const fs = yield* FileSystem.FileSystem
  const selection = LanderSelection.decode(yield* readLog(`${input.gates}/select.json`))
  const cut = input.logs.length === 0 ? [] : yield* restWaiting(input)
  const selected = selection._tag === 'Some' && selection.value._tag === 'Selected' ? selection.value : undefined
  const overBudget =
    selected === undefined
      ? (yield* readLines(yield* gateFile({ gates: input.gates, name: 'deferred.full' }))).map(line => line.split(' ')[0] ?? line)
      : [...(selected.direct?.left ?? []), ...(selected.deferred?.files ?? [])]
  yield* fs.writeFileString(
    `${input.gates}/unrun.files`,
    [...new Set([...cut, ...overBudget])].map(file => `${[file, ...(selected?.why?.[file] ?? []).slice(0, 1)].join('\t')}\n`).join(''),
  )
  if (selected === undefined) return ''
  const close = selected.close ?? {}
  const failed = yield* failedBefore(input.gates)
  const unrun = [...new Set([...cut, ...(selected.deferred?.files ?? [])])].filter(file => close[file] === undefined && !failed.has(file))
  const linked = LanderSelection.linked({ unrun, why: selected.why })
  yield* fs.writeFileString(`${input.gates}/linked.unrun`, linked.files.map(({ file, reason }) => `${file}\t${reason}\n`).join(''))

  return LanderSelection.linkedNote(linked)
})

const printLines = (lines: ReadonlyArray<string>) => (lines.length === 0 ? Effect.void : Console.log(lines.join('\n')))

export const program = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args
  const [command, ...logs] = args
  const first = logs[0]
  if (command === 'clean-checkout') {
    const dropped = yield* cleanCheckout('.')

    return yield* printLines(dropped.length === 0 ? [] : [`STALE_PKGDIR dropped: ${dropped.join(' ')}`])
  }
  if (first === undefined) {
    return yield* new LanderUsage({
      message:
        'usage: lander-main.ts failing-ids|finished-red-ids|test-times|ended-files|complete <log>... | deadline-cut <gates> <log>... | kr-drop-passed <known reds> <log>... | kr-reds <known reds> | repro … | log-tail …',
      hint: 'Run it as land-git.sh does.',
    })
  }
  if (command === 'repro') {
    const [gates = '', reds = '', workers = '', sha = '', ...tests] = logs.slice(1)
    const maxWorkers = Number.parseInt(workers, 10)
    if (gates === '' || sha === '' || !Number.isInteger(maxWorkers))
      return yield* new LanderUsage({
        message: 'usage: lander-main.ts repro <gate> <gates dir> <reds> <max workers> <sha> [<test file>...]',
        hint: 'Run it as land-git.sh does.',
      })
    const repro = yield* reproCommand({ gate: first, gates, reds, maxWorkers, sha, tests: tests.filter(test => test !== '') })

    return yield* printLines(repro === undefined ? [] : [repro])
  }
  if (command === 'log-tail') {
    const [gates = '', reds = ''] = logs.slice(1)
    if (gates === '')
      return yield* new LanderUsage({ message: 'usage: lander-main.ts log-tail <gate> <gates dir> <reds>', hint: 'Run it as land-git.sh does.' })
    const tail = yield* logTail({ gate: first, gates, reds })

    return yield* printLines(tail === '' ? [] : [tail])
  }
  const [second = '', third = '', ...rest] = logs.slice(1)
  if (command === 'kr-for-main') return yield* forMain({ file: first, main: second, time: third })
  if (command === 'kr-main-run') return yield* mainRun({ file: first, main: second, time: third, rows: rest[0] ?? '', newer: rest[1] === 'newer' })
  if (command === 'kr-unchecked') return yield* printLines(LanderKnownReds.unchecked({ knownReds: yield* readLog(first), ids: yield* readLines(second) }))
  if (command === 'kr-record') return yield* printLines(yield* record({ file: first, answered: second }))
  if (command === 'kr-rerun') return yield* rerun({ file: first, log: second, files: [third, ...rest].filter(file => file !== '') })
  if (command === 'kr-main-reds') {
    const answers = LanderKnownReds.answers(yield* readLog(second))

    return yield* printLines(LanderKnownReds.mainReds({ knownReds: yield* readLog(first), greenFiles: answers.green }))
  }
  if (command === 'known-flaky') return yield* knownFlaky({ flakes: first, gates: second, gate: third, cut: rest[0] ?? '', tests: rest.slice(1) })
  if (command === 'triage-new') return yield* triageNew({ gates: first, gate: second })
  if (command === 'triage-rerun' && third === 'cut') return yield* printLines(yield* triageCut({ gates: first, gate: second }))
  if (command === 'triage-rerun')
    return yield* printLines(yield* triageRerun({ gates: first, gate: second, rerunCode: Number.parseInt(third, 10) || 0, tests: rest }))
  if (command === 'triage-flakes') return yield* triageFlakes({ gates: first, gate: second, flakes: third, time: rest[0] ?? '', members: rest[1] ?? '' })
  if (command === 'triage-verdict') {
    const verdict = yield* triageVerdict({ gates: first, gate: second, strict: third === '1' })
    yield* printLines(verdict.notes)
    if (verdict.pass) return

    return yield* new LanderRefused({ gate: second, hint: 'Fix the new reds the gate names, or quarantine a flaky test.' })
  }
  if (command === 'triage-early') {
    if (yield* triageEarly(first)) return

    return yield* new LanderRefused({ gate: 'floor', hint: 'No red of the floor refuses the line yet: the rest runs on.' })
  }
  if (command === 'derived-owned') {
    if (yield* derivedOwned(first)) return

    return yield* new LanderRefused({ gate: 'derived', hint: 'A red step derived_fix does not own refuses the line: fix it.' })
  }
  if (command === 'triage-skip') {
    const step = yield* triageSkip(first)
    if (step === undefined) return

    return yield* Console.log(step)
  }
  if (command === 'host-death') {
    if (LanderTriage.hostDeath(yield* stepState({ gates: second, step: first }))) return

    return yield* new LanderOwnRed({ gate: first, hint: 'The step failed on its own: the machine did not stop it.' })
  }
  if (command === 'host-retry-steps')
    return yield* printLines(LanderTriage.hostRetrySteps(yield* Effect.forEach(hostSteps, step => stepState({ gates: first, step }))))
  if (command === 'host-verdict') return yield* hostVerdict({ step: first, why: second, gates: third })
  if (command === 'static-shadow-steps')
    return yield* printLines(
      LanderStaticShadow.steps(yield* Effect.forEach(['typecheck', 'lint', 'fmt', 'regen', 'map', 'features'], step => stepState({ gates: first, step }))),
    )
  if (command === 'static-shadow-record') return yield* staticShadowRecord({ step: first, rc: Number(second), gates: third, time: rest.join(' ') })
  if (command === 'rebase-resolve') {
    const resolved = yield* LanderRebase.resolve({ work: '.', classify: first, mergeTool: second, budgetFiles: [third, ...rest].filter(file => file !== '') })
    yield* printLines([...(resolved.regen ? ['REGEN=1'] : []), ...(resolved.lockfile ? ['LOCKFILE=1'] : []), ...(resolved.budgets ? ['BUDGETS=1'] : [])])
    if (!resolved.handled)
      return yield* new LanderRefused({ gate: 'rebase', hint: 'A conflict classify.ts does not resolve: the line refuses with CONFLICTS.' })

    return
  }
  if (command === 'derived-commit') return yield* Console.log(yield* derivedCommit({ work: '.', start: Number(first) }))
  if (command === 'derived-rerun-files')
    return yield* printLines(LanderDerived.rerunFiles(yield* readLines(yield* gateFile({ gates: first, name: 'tests.new' }))))
  if (command === 'select-files') return yield* printLines(yield* selectFiles({ gates: first, fileMax: second, treeGuards: third, regate: rest }))
  if (command === 'select-reason') return yield* Console.log(LanderSelection.reason(LanderSelection.decode(yield* readLog(`${first}/select.json`))))
  if (command === 'shard-work') {
    return yield* Console.log(LanderSelection.work({ durations: LanderBudget.durationsOf(yield* readLog(first)), files: logs.slice(2), speed: Number(second) }))
  }
  if (command === 'direct-work') {
    const work = LanderSelection.directWork({
      durations: LanderBudget.durationsOf(yield* readLog(second)),
      direct: yield* readLines(yield* gateFile({ gates: first, name: 'direct.files' })),
      files: rest,
      speed: Number(third),
    })

    return yield* Console.log(`${String(work.count)} ${String(work.seconds)}`)
  }
  if (command === 'cache-hits') return yield* Console.log(LanderSelection.cacheHits(yield* readLog(first)))
  if (command === 'reuse') return yield* Console.log(yield* reuse(first))
  if (command === 'listed-files') {
    const fs = yield* FileSystem.FileSystem
    // vitest lists real paths, also when the worktree is reached through a link.
    const root = yield* fs.realPath(second).pipe(Effect.orElseSucceed(() => second))
    const files = LanderSelection.listedFiles({ json: yield* readLog(first), root })
    if (files.length === 0) return yield* new LanderRefused({ gate: 'list', hint: 'vitest listed no file: the gate runs the floor only.' })

    return yield* printLines(files)
  }
  if (command === 'record-answer') {
    const [gates = '', ...files] = rest

    return yield* printLines(yield* recordAnswer({ map: first, base: second, repo: third, gates, files }))
  }
  if (command === 'carry-change-ids') {
    const stamped = third === '' ? '' : Option.getOrElse(yield* Config.option(Config.String(WorkStamp.envName)), () => '')

    return yield* Console.log(yield* carryChangeIds({ work: '.', base: first, tip: second, items: WorkStamp.itemsOf(stamped, third) }))
  }
  if (command === 'map-age-note') {
    const note = yield* mapAgeNote({ work: first, map: second, stale: Number(third) })

    return yield* printLines(note === '' ? [] : [note])
  }
  if (command === 'red-line') return yield* Console.log(yield* redLine({ gate: first, gates: second }))
  if (command === 'host-times') return yield* hostTimes({ gates: first, results: second, kept: third, maxSeconds: Number(rest[0]) })
  if (command === 'keep-times') return yield* printLines(yield* keepTimes({ gates: first, hosts: second }))
  if (command === 'budget-slow') return yield* printLines(yield* budgetSlow({ results: first, maxSeconds: Number(second), gates: third, files: rest }))
  if (command === 'budget-full') {
    const [budget = '', maxFiles = '', overhead = '', unknownCost = '', changed = '', ...files] = rest

    return yield* printLines(
      yield* budgetFull({
        results: first,
        gates: second,
        guards: third,
        budgetSeconds: Number(budget),
        maxFiles: Number(maxFiles) || 0,
        overheadSeconds: Number(overhead) || 0,
        unknownCost: Number(unknownCost) || 0,
        changed,
        files,
      }),
    )
  }
  if (command === 'budget-note') {
    const note = yield* budgetNote({ gates: first, unknownCost: Number(second) || 0, budgetSeconds: third })

    return yield* Console.log(note)
  }
  if (command === 'floor-split') return yield* floorSplit({ gates: first, guards: second, changed: third, files: rest })
  if (command === 'red-first') return yield* printLines(yield* redFirst({ gates: first, gateLogs: second, results: third, count: Number(rest[0]) }))
  if (command === 'red-before') return yield* printLines(yield* redBefore(first))
  if (command === 'kr-drop-passed') return yield* dropPassed({ file: first, logs: logs.slice(1) })
  if (command === 'kr-reds') return yield* printLines(yield* carriedReds(first))
  if (command === 'finished-red-ids') return yield* printLines(yield* inTree(LanderTestLog.finishedRedIds(yield* readLog(first))))
  if (command === 'failing-ids') return yield* printLines(yield* inTree(LanderTestLog.failingIds(yield* readLog(first))))
  if (command === 'test-times') return yield* printLines(LanderTestLog.testTimes(yield* readLog(first)).map(({ id, ms }) => `${String(ms)}\t${id}`))
  if (command === 'deadline-cut') {
    const step = logs[1]
    if (step !== 'tests' && step !== 'system')
      return yield* new LanderUsage({ message: 'usage: deadline-cut <gates> tests|system <log...>', hint: 'Run it as land-git.sh does.' })
    return yield* deadlineCut({ gates: first, step, logs: logs.slice(2) })
  }
  if (command === 'direct-waiting') return yield* printLines(yield* directWaiting({ gates: first, logs: logs.slice(1) }))
  if (command === 'direct-note') {
    const note = yield* directNote({ gates: first, logs: logs.slice(1) })

    return yield* printLines(note === '' ? [] : [note])
  }
  if (command === 'linked-note') {
    const note = yield* linkedNote({ gates: first, logs: logs.slice(1) })

    return yield* printLines(note === '' ? [] : [note])
  }
  if (command === 'ended-files') return yield* printLines(LanderTestLog.endedFiles(yield* readLog(first)))
  if (command !== 'complete')
    return yield* new LanderUsage({
      message: `unknown command ${command ?? ''} (failing-ids, finished-red-ids, test-times, ended-files, deadline-cut, direct-waiting, direct-note, direct-work, linked-note, complete, kr-drop-passed, kr-reds, kr-for-main, kr-unchecked, kr-record, kr-rerun, kr-main-reds, kr-main-run, known-flaky, triage-new, triage-rerun, triage-flakes, triage-verdict, triage-early, triage-skip, host-death, host-retry-steps, host-verdict, static-shadow-steps, static-shadow-record, map-age-note, carry-change-ids, rebase-resolve, clean-checkout, derived-commit, derived-rerun-files, record-answer, select-files, select-reason, shard-work, cache-hits, reuse, listed-files, derived-owned, host-times, keep-times, budget-slow, budget-full, budget-note, floor-split, red-before, red-first, red-line, repro, log-tail)`,
      hint: 'Run it as land-git.sh does.',
    })
  if (LanderTestLog.complete(yield* readLog(first))) return

  return yield* new LanderIncomplete({ log: first, hint: 'Rerun the vitest step: the log ends before its Test Files summary.' })
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
