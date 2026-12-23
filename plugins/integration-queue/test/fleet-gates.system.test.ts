import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { projectChecksPlugin } from '@notrecode/project-checks'
import { type CheckDefinition, checksGet, checksRuns, ProjectChecksOptions } from '@notrecode/project-checks/contracts'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { toolsCorePlugin } from '@notrecode/tools-core'
import { workspacePlugin } from '@notrecode/workspace'
import { workspacesCreate, workspacesSnapshot } from '@notrecode/workspace/contracts'
import { ConfigProvider, Effect, Fiber, FileSystem, Layer, Path, Record, Schema, Stream, Tracer } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { integrationQueuePlugin } from '../src/index.ts'
import { type IntegrationEntry, IntegrationQueueOptions, integrationsEnqueue } from '../src/contracts.ts'
import { asThread, boot, collect, database, gateTracer, initRepo, jj, platform, preparedThread } from './harness.ts'

/**
 * The production landing profile the fleet lander runs before it pushes: the eight gates `land-git.sh` runs on a Linux
 * worker (a frozen install, `typecheck:all`, lint, formatting, regeneration, the feature map, the feature checks and
 * the whole Vitest suite) plus the queue settings that gate a batch of six entries at once and refuse to land a thread
 * whose project declares no checks. `tooling/fleet-lead/landing-profile.json` publishes that profile as one portable
 * fragment; `docs/guide/fleet-landing-gates.md` is what an operator reads to apply it.
 *
 * The gates here are the profile's own ids, run by a fixture argv that records each id: what this suite proves is the
 * *selection* (every gate of the profile, every batch, once per gate run) and the landing it decides, not the compilers
 * and the test runner themselves — the profile's one real run on a disposable checkout is the cutover step the guide
 * documents.
 */

/** `NOTRECODE_STACK_REPAIR_ROOT`: the one trusted checkout whose regeneration may repair a stack conflict. */
const repairRootEnv = 'NOTRECODE_STACK_REPAIR_ROOT'

/** The eight gates of the production manifest, cheapest first: what the profile file must declare, byte for byte. */
const productionGates = [
  { id: 'install', command: 'pnpm', args: ['install', '--frozen-lockfile', '--prefer-offline'] },
  { id: 'typecheck', command: 'node', args: ['--run', 'typecheck:all'] },
  { id: 'lint', command: 'node', args: ['--run', 'lint'] },
  { id: 'fmt', command: 'node', args: ['--run', 'fmt:check'] },
  { id: 'regen', command: 'node', args: ['--run', 'regen', '--', '--check'] },
  { id: 'map', command: 'node', args: ['--run', 'map', '--', '--check'] },
  { id: 'features', command: 'node', args: ['--run', 'features:check'] },
  { id: 'tests', command: 'pnpm', args: ['exec', 'vitest', 'run', '--maxWorkers=4'] },
] as const

/** The same selection at one worker with no file parallelism: the timeout-only rerun, never a second suite. */
const timeoutOnlyRerun = ['exec', 'vitest', 'run', '--maxWorkers=1', '--no-file-parallelism'] as const

/**
 * `land-git.sh`'s `ALWAYS` list: the tests the legacy lander named on every batch. The profile runs the whole suite with
 * no file filter, so these are covered only if the unfiltered run collects them — which is what this suite checks,
 * instead of listing them as an exclusive filter that would hide everything they do not cover.
 */
const landGitAlwaysRun = [
  'apps/cli/test/render-parity.test.ts',
  'tooling/tree-rules/test/tree-rules.test.ts',
  'apps/cli/test/thin-import-graph.test.ts',
  'apps/web/test/bundle-budget.test.ts',
  'packages/runtime/test/builtins.test.ts',
  'apps/cli/test/w1.test.ts',
  'apps/cli/test/exposed-flag-descriptions.test.ts',
  'tooling/agents-md/test/agents-md.test.ts',
] as const

/** The published profile: two plugin config fragments, each decoded by the plugin's own contract. */
const LandingProfile = Schema.Struct({
  'integration-queue': IntegrationQueueOptions,
  'project-checks': ProjectChecksOptions,
})

const decodeProfile = Schema.decodeUnknownEffect(Schema.fromJsonString(LandingProfile), { onExcessProperty: 'error' })

const decodeFragment = Schema.decodeUnknownEffect(LandingProfile, { onExcessProperty: 'error' })

type LandingProfile = typeof LandingProfile.Type

/** The checkout this suite runs in: the profile and the always-run files are read from there, never from a copy. */
const checkoutRoot = Effect.gen(function* () {
  const path = yield* Path.Path

  return path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
})

const profilePath = Effect.gen(function* () {
  const path = yield* Path.Path

  return path.join(yield* checkoutRoot, 'tooling', 'fleet-lead', 'landing-profile.json')
})

/** The profile as published, decoded by the real contracts. */
const readProfile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* decodeProfile(yield* fs.readFileString(yield* profilePath))
})

/**
 * What profile verification answers: every way the fragment below the production manifest, as findings a person acts on.
 * Empty is a profile the fleet may land with; a missing gate is refused by name, so an operator who deleted a line
 * reads which gate and what it proves rather than a schema error somewhere else.
 */
const verifyLandingProfile = (fragment: typeof Schema.Json.Type): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function* () {
    const decoded = yield* Effect.result(decodeFragment(fragment))

    if (decoded._tag === 'Failure') return [`the profile does not decode: ${decoded.failure.message}`]
    const profile = decoded.success
    const findings: Array<string> = []
    const queue = profile['integration-queue']
    if (queue.requireChecks !== true) findings.push('the queue does not set `requireChecks: true`, so a project that declares no checks would land unchecked')
    if (queue.batchSize !== 6) findings.push(`the queue batches ${queue.batchSize ?? 4} entries, not six`)
    if (queue.remote === undefined) findings.push('the queue names no remote, so the profile fetches no base and publishes nothing')
    else {
      if (queue.remote.fetch === false) findings.push('the queue does not fetch the base before stacking it')
      if (queue.remote.push === true) findings.push('the template publishes: `remote.push` is on, and a shared profile must leave it off')
    }
    const checks = profile['project-checks'].checks ?? []
    for (const gate of productionGates) {
      const declared = checks.find(check => check.id === gate.id)
      if (declared === undefined) findings.push(`the manifest does not declare the \`${gate.id}\` gate`)
      else {
        if (declared.command !== gate.command || (declared.args ?? []).join(' ') !== gate.args.join(' '))
          findings.push(
            `the \`${gate.id}\` gate runs \`${declared.command} ${(declared.args ?? []).join(' ')}\`, not \`${gate.command} ${gate.args.join(' ')}\``,
          )
        if (declared.required === false) findings.push(`the \`${gate.id}\` gate is not required, so a red one would not refuse the landing`)
      }
    }
    for (const check of checks) {
      if (!productionGates.some(gate => gate.id === check.id)) findings.push(`the manifest declares \`${check.id}\`, which the production profile does not run`)
    }
    const tests = checks.find(check => check.id === 'tests')
    if (tests !== undefined) {
      // A filter is a path or a glob the runner would narrow itself to; the runner's own words are not.
      const narrowed = (tests.args ?? []).filter(arg =>
        /\.test\.ts$|\*|^(packages|plugins|apps|tooling|docs|verification|poc|deploy|evals|acceptance)\//u.test(arg),
      )
      if (narrowed.length > 0) findings.push(`the \`tests\` gate is narrowed to ${narrowed.join(', ')} instead of running the whole suite`)
      if (tests.paths !== undefined && tests.paths.length > 0)
        findings.push(`the \`tests\` gate covers ${tests.paths.join(', ')}, so the rest of the suite would not run`)
      if (tests.timeoutRerunArgs?.join(' ') !== timeoutOnlyRerun.join(' '))
        findings.push(`the \`tests\` gate declares no timeout-only rerun at one worker and no file parallelism (\`${timeoutOnlyRerun.join(' ')}\`)`)
    }
    return findings
  })

/** `git <args>` in `cwd`: the remote side of a landing has no `--no-pager --color never` to pass. */
const git = (args: ReadonlyArray<string>, cwd: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make('git', args, { cwd, stdin: 'ignore' }))
        const [exitCode, stdout] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], { concurrency: 2 })
        if (Number(exitCode) !== 0) return yield* Effect.die(new Error(`git ${args.join(' ')} exited ${Number(exitCode)}: ${stdout}`))

        return stdout.trim()
      }),
    )
  })

/** The commit the project's `main` bookmark carries. */
const localBase = (command: string, root: string) => jj(command, ['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], root)

/** The commit the bare remote's `main` carries. */
const remoteBase = (remote: string, root: string) => git(['--git-dir', remote, 'rev-parse', 'main'], root)

/** A project repository whose `main` is already on a bare remote it names `origin`. */
const repoWithRemote = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { root, command } = yield* initRepo
  const remote = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-remote-' }), 'remote.git')
  yield* fs.makeDirectory(remote, { recursive: true })
  yield* git(['init', '--bare', remote], root)
  yield* jj(command, ['git', 'remote', 'add', 'origin', remote], root)
  yield* jj(command, ['git', 'push', '--remote', 'origin', '--bookmark', 'main'], root)

  return { root, command, remote }
})

/**
 * The profile's eight ids, run by a fixture argv that records each id before it exits: the selection a gate run made,
 * without the compilers and the test runner. `red` names a file whose presence in the stacked tree fails the `tests`
 * gate, so one member of a batch can be red for a reason a person reads in its note.
 */
const fixtureGates = (record: string, red?: string): ReadonlyArray<CheckDefinition> =>
  productionGates.map(gate => ({
    id: gate.id,
    label: gate.id,
    command: '/bin/sh',
    args: [
      '-c',
      [
        `printf '%s\\n' '${gate.id}' >> '${record}'`,
        ...(red !== undefined && gate.id === 'tests' ? [`if test -f '${red}'; then echo '${red} is in the stacked tree' >&2; exit 1; fi`] : []),
      ].join('; '),
    ],
    required: true,
  }))

/** A file the gate runs append their ids to, one line per check: the record of what each gate run selected. */
const gateRecord = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-gate-record-' }), 'gates.txt')
})

const recordedIds = (record: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(record).pipe(Effect.orElseSucceed(() => ''))

    return text
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0)
  })

/** One queued unit: the title of its thread, the file it changes and the description its revision carries. */
const unit = (title: string, file?: string) => ({
  title,
  file: file ?? `${title}.txt`,
  content: `${title}\n`,
  message: `adds ${file ?? `${title}.txt`}`,
})

/**
 * Queues one entry per unit on a paused kernel, then boots a draining one on the same database with the profile's
 * settings: the batch the pump claims is exactly what the queue holds when it looks, with no sleep and no race with the
 * enqueues.
 */
const queueThenDrain = (input: {
  readonly filename: string
  readonly root: string
  readonly units: ReadonlyArray<ReturnType<typeof unit>>
  readonly options: IntegrationQueueOptions & { readonly declared?: ReadonlyArray<CheckDefinition> }
}) =>
  Effect.gen(function* () {
    const threads = yield* Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* boot({ filename: input.filename, paused: true })
        const prepared = yield* Effect.forEach(
          input.units,
          current => preparedThread(kernel, { root: input.root, title: current.title, file: current.file, content: current.content, message: current.message }),
          { concurrency: 1 },
        )
        yield* Effect.forEach(prepared, thread => kernel.invoke(integrationsEnqueue, { thread: thread.id }).pipe(withInvocation(asThread(thread.id))), {
          discard: true,
          concurrency: 1,
        })

        return prepared
      }).pipe(Effect.provide(platform)),
    )
    const kernel = yield* boot({ filename: input.filename, ...input.options })

    return { kernel, threads }
  })

/** The entry a thread's queue position settled, whatever id the queue minted for it. */
const entryOf = (entries: ReadonlyMap<string, IntegrationEntry>, thread: { readonly id: string } | undefined) =>
  [...entries.values()].find(entry => entry.thread === thread?.id)

/** The settled status of each thread, in the order it was queued: what the batch decided about each entry. */
const statuses = (entries: ReadonlyMap<string, IntegrationEntry>, threads: ReadonlyArray<{ readonly id: string }>) =>
  threads.map(thread => entryOf(entries, thread)?.status ?? 'missing')

/** The receipt one entry was decided on, or `undefined` when it settled without one. */
const receiptOf = (kernel: KernelShape, thread: { readonly id: string }, entry: IntegrationEntry | undefined) =>
  Effect.gen(function* () {
    const runId = entry?.checkRunId
    if (runId === null || runId === undefined) return undefined
    return yield* kernel.invoke(checksGet, { threadId: thread.id, runId })
  }).pipe(Effect.orDie)

describe('landing profile', () => {
  it.effect('publishes the production gate manifest with publication off', () =>
    Effect.gen(function* () {
      const profile = yield* readProfile
      const findings = yield* verifyLandingProfile(profile)
      assert.deepStrictEqual(findings, [], `the published profile is the production manifest: ${findings.join('; ')}`)

      const queue = profile['integration-queue']
      assert.isTrue(queue.requireChecks, 'a project that declares no checks is refused, not landed unchecked')
      assert.strictEqual(queue.batchSize, 6, 'six entries are stacked and gated once')
      assert.deepStrictEqual(queue.remote, { name: 'origin', fetch: true, push: false }, 'the template fetches the base and publishes nothing')

      const checks = profile['project-checks'].checks ?? []
      assert.deepStrictEqual(
        checks.map(check => check.id),
        productionGates.map(gate => gate.id),
        'every production gate, cheapest first',
      )
      for (const check of checks) assert.isNotFalse(check.required, `${check.id} is required`)
      const tests = checks.find(check => check.id === 'tests')
      assert.deepStrictEqual(tests?.args, ['exec', 'vitest', 'run', '--maxWorkers=4'], 'the whole suite at four workers, with no file filter')
      assert.isUndefined(tests?.paths, 'no path narrows the suite')
      assert.deepStrictEqual(tests?.timeoutRerunArgs, [...timeoutOnlyRerun], 'the same selection at one worker is the timeout-only rerun')
      assert.strictEqual(checks.filter(check => check.timeoutRerunArgs !== undefined).length, 1, 'only the suite is rerun in isolation')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a profile that drops a gate, narrows the suite or publishes', () =>
    Effect.gen(function* () {
      const profile = yield* readProfile
      const checks = profile['project-checks'].checks ?? []
      const without = (id: string) => ({
        'integration-queue': profile['integration-queue'],
        'project-checks': { ...profile['project-checks'], checks: checks.filter(check => check.id !== id) },
      })

      // The map gate is the one a hand-merged ledger quietly loses: a manifest without it must not verify.
      const missing = yield* verifyLandingProfile(without('map'))
      assert.isNotEmpty(missing, 'a manifest without the map gate does not verify')
      assert.include(missing.join('\n'), 'map', 'the finding names the gate that is missing')

      const missingTests = yield* verifyLandingProfile(without('tests'))
      assert.include(missingTests.join('\n'), 'does not declare the `tests` gate', 'the suite is not optional either')

      const narrowed = yield* verifyLandingProfile({
        'integration-queue': profile['integration-queue'],
        'project-checks': {
          ...profile['project-checks'],
          checks: checks.map(check =>
            check.id === 'tests' ? { ...check, args: ['exec', 'vitest', 'run', '--maxWorkers=4', 'apps/cli/test/w1.test.ts'] } : check,
          ),
        },
      })
      assert.include(narrowed.join('\n'), 'apps/cli/test/w1.test.ts', 'a reduced suite is refused by the file it left out, and names it')

      const publishing = yield* verifyLandingProfile({
        'integration-queue': { ...profile['integration-queue'], remote: { name: 'origin', fetch: true, push: true } },
        'project-checks': profile['project-checks'],
      })
      assert.include(publishing.join('\n'), 'the template publishes', 'a shared profile never carries write access')

      const unchecked = yield* verifyLandingProfile({
        'integration-queue': { ...profile['integration-queue'], requireChecks: false },
        'project-checks': profile['project-checks'],
      })
      assert.include(unchecked.join('\n'), 'requireChecks', 'a profile that lands unchecked projects is refused')

      const typo = yield* verifyLandingProfile({
        'integration-queue': { ...profile['integration-queue'], batchsize: 6 },
        'project-checks': profile['project-checks'],
      })
      assert.include(typo.join('\n'), 'does not decode', 'an unknown key fails instead of limiting nothing')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('covers the land-git always-run files in the unfiltered suite', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* checkoutRoot
      for (const file of landGitAlwaysRun) {
        assert.isTrue(yield* fs.exists(path.join(root, file)), `${file} exists and the unfiltered run collects it`)
        assert.isFalse(file.endsWith('.system.test.ts'), `${file} is a unit file, so the default run runs it`)
        assert.include(file, '/test/', `${file} sits in a collected test directory`)
      }
      const profile = yield* readProfile
      const tests = (profile['project-checks'].checks ?? []).find(check => check.id === 'tests')
      assert.deepStrictEqual(tests?.args, ['exec', 'vitest', 'run', '--maxWorkers=4'], 'no always-run file is passed as a filter: the suite is not reduced')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('landing profile (batches)', () => {
  it.live(
    'lands six entries on one gate run and publishes the exact commit the receipt checked',
    () => {
      const gates = gateTracer()
      return Effect.gen(function* () {
        const profile = yield* readProfile
        const { root, command, remote } = yield* repoWithRemote
        const record = yield* gateRecord
        const { kernel, threads } = yield* queueThenDrain({
          filename: yield* database,
          root,
          units: ['one', 'two', 'three', 'four', 'five', 'six'].map(title => unit(title)),
          // The published profile leaves publication off; a lander turns it on for its own remote, which is what a batch
          // that must move origin does. Nothing else about the profile changes.
          options: { ...profile['integration-queue'], remote: { name: 'origin', fetch: true, push: true }, declared: fixtureGates(record) },
        })

        const watched = yield* collect(kernel, 6)
        const outcome = yield* Fiber.join(watched)

        assert.deepStrictEqual(statuses(outcome.latest, threads), ['landed', 'landed', 'landed', 'landed', 'landed', 'landed'], 'one gate run lands all six')
        assert.deepStrictEqual(gates.gates(), [{ batch: 6, depth: 0 }], 'the six were gated once, at depth 0')
        const ids = yield* recordedIds(record)
        assert.deepStrictEqual([...ids].sort(), productionGates.map(gate => gate.id).sort(), 'the gate run selected every gate of the profile, exactly once')

        const receipts = yield* Effect.forEach(threads, thread => receiptOf(kernel, thread, entryOf(outcome.latest, thread)), { concurrency: 1 })
        const shared = new Set(receipts.map(receipt => receipt?.id))
        assert.strictEqual(shared.size, 1, 'the six entries were decided on one receipt')
        const receipt = receipts[0]
        assert.strictEqual(receipt?.status, 'passed', 'that receipt passed')
        assert.strictEqual(receipt?.trigger, 'integration-queue', 'the gate, not a person, ran it')
        assert.deepStrictEqual(
          (receipt?.results ?? []).map(result => result.checkId).sort(),
          productionGates.map(gate => gate.id).sort(),
          'the receipt holds every gate of the profile',
        )
        assert.isTrue(
          (receipt?.results ?? []).every(result => result.status === 'passed'),
          'and every one of them passed',
        )

        const landed = yield* localBase(command, root)
        assert.strictEqual(yield* remoteBase(remote, root), landed, 'origin carries the commit the landing moved the base to')
        // The receipt names the commit the gate read and the landing publishes the stack top; jj rewrites a commit id
        // when the working copy is snapped again, so the claim that survives is the one a person acts on: the tree the
        // receipt checked is byte for byte the tree origin now carries.
        assert.isString(receipt?.revision)
        assert.strictEqual(
          yield* jj(command, ['diff', '--from', `${receipt?.revision}`, '--to', landed, '--summary'], root),
          '',
          'origin carries exactly the tree the receipt checked',
        )
        assert.strictEqual(yield* git(['--git-dir', remote, 'show', 'main:six.txt'], root), 'six', 'origin carries the file the last entry added')
      }).pipe(Effect.provide(platform), Effect.provideService(Tracer.Tracer, gates.tracer))
    },
    180_000,
  )

  it.live(
    'parks the red member of six and moves the siblings only after a fresh gate',
    () => {
      const gates = gateTracer()
      return Effect.gen(function* () {
        const profile = yield* readProfile
        const { root, command, remote } = yield* repoWithRemote
        const record = yield* gateRecord
        const { kernel, threads } = yield* queueThenDrain({
          filename: yield* database,
          root,
          units: [unit('one'), unit('two'), unit('three'), unit('bad', 'bad.txt'), unit('five'), unit('six')],
          options: { ...profile['integration-queue'], remote: { name: 'origin', fetch: true, push: true }, declared: fixtureGates(record, 'bad.txt') },
        })

        const watched = yield* collect(kernel, 6)
        const outcome = yield* Fiber.join(watched)

        const red = entryOf(outcome.latest, threads[3])
        assert.strictEqual(red?.status, 'refused', red?.note ?? undefined)
        assert.deepStrictEqual([...(red?.failedChecks ?? [])], ['tests'], 'the culprit names the gate that failed')
        assert.include(red?.note ?? '', 'bad.txt is in the stacked tree', 'the verdict carries the first failing line')
        assert.deepStrictEqual(
          statuses(outcome.latest, threads).filter((_, index) => index !== 3),
          ['landed', 'landed', 'landed', 'landed', 'landed'],
          'the other five landed',
        )

        const runs = gates.gates()
        assert.isAtLeast(runs.length, 2, 'the red batch was probed again instead of landed')
        assert.deepStrictEqual(runs[0], { batch: 6, depth: 0 }, 'the whole batch was gated first')
        assert.isTrue(
          runs.slice(1).every(run => Number(run.batch) < 6),
          'every later gate ran on a smaller stack, without the culprit',
        )
        const ids = yield* recordedIds(record)
        assert.strictEqual(ids.length, productionGates.length * runs.length, 'each gate run selected the whole manifest once')
        for (const gate of productionGates) assert.strictEqual(ids.filter(id => id === gate.id).length, runs.length, `${gate.id} ran in every gate run`)

        // The batch's own receipt is the first one: it failed over all six. Every sibling was decided on a later run,
        // over the smaller stack the bisection built, never on the red batch's receipt.
        const receipts = yield* Effect.forEach(threads, thread => kernel.invoke(checksRuns, { threadId: thread.id }), { concurrency: 1 })
        const ordered = receipts.flat().sort((left, right) => left.startedAt - right.startedAt)
        const batch = ordered[0]
        assert.strictEqual(batch?.status, 'failed', 'the first gate run of the batch failed')
        assert.strictEqual(
          red?.checkRunId,
          ordered.filter(receipt => receipt.status === 'failed').at(-1)?.id,
          'the refused entry keeps the receipt that proved it',
        )
        for (const thread of threads.filter((_, index) => index !== 3)) {
          const receipt = yield* receiptOf(kernel, thread, entryOf(outcome.latest, thread))
          assert.strictEqual(receipt?.status, 'passed', 'a landed sibling was decided on a passing receipt')
          assert.notStrictEqual(receipt?.id, batch?.id, 'never on the receipt the red batch produced')
          assert.isAbove(receipt?.startedAt ?? 0, batch?.startedAt ?? 0, 'and only on a run that started after the red batch ended')
        }

        assert.strictEqual(yield* remoteBase(remote, root), yield* localBase(command, root), 'origin carries what landed')
        const tree = yield* git(['--git-dir', remote, 'ls-tree', '--name-only', 'main'], root)
        assert.notInclude(tree, 'bad.txt', 'the red member never reached origin')
        for (const file of ['one.txt', 'two.txt', 'three.txt', 'five.txt', 'six.txt']) assert.include(tree, file, `${file} landed`)
      }).pipe(Effect.provide(platform), Effect.provideService(Tracer.Tracer, gates.tracer))
    },
    240_000,
  )
})

/**
 * The trusted checkout half of the profile: R7 lets the stack repair an append-only ledger and a generated file, but
 * only in the one checkout the installation names, and only when that checkout is trusted. These two cases prove that a
 * batch the profile lands still carries both sides' rows and regenerated bytes onto origin, and that a genuine source
 * conflict parks instead.
 */

/** The fixture checkout's only generated file. */
const generatedOutput = 'out/greeting.gen.ts'

/** The table both append-only units extend. */
const workTable = ['# Working plans', '', '| #   | Work       | State  |', '| --- | ---------- | ------ |', '| 1   | Base row   | landed |', ''].join('\n')
const alphaRow = '| 100 | Alpha work | landed |'
const betaRow = '| 101 | Beta work  | landed |'

/** The bytes the fixture generator writes for two source values, so a test states exactly what it expects. */
const greetingOf = (a: string, b: string) => `export const greeting = 'a:${a} b:${b}'\n`

/**
 * The fixture checkout's `tooling/regen/main.ts`: one generator with the surface the real tool has (`--check`, `--only`,
 * `--root`, `--no-cache`). It reads both source files and writes one `.gen.ts`, so a repaired candidate regenerates from
 * both clean source edits.
 */
const regenMain = String.raw`import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Path } from 'effect'

const output = '${generatedOutput}'
const usage = 'node tooling/regen/main.ts [--check] [--only <file>]... [--root <dir>] [--no-cache]'

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const args = process.argv.slice(2)
  let check = false
  let root
  const only = []
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]
    if (flag === '--check') check = true
    else if (flag === '--no-cache') continue
    else if (flag === '--only') only.push(args[++index])
    else if (flag === '--root') root = args[++index]
    else return yield* Effect.fail(new Error('unknown argument ' + String(flag) + '\n' + usage))
  }
  const unknown = only.filter(value => value !== output)
  if (unknown.length > 0) return yield* Effect.fail(new Error('--only names no generated file: ' + unknown.join(', ') + '\n' + usage))
  const directory = path.resolve(root ?? path.resolve(import.meta.dirname, '..', '..'))
  const value = text => {
    const match = / = '([^']*)'/u.exec(text)
    return match === null ? '' : match[1]
  }
  const a = value(yield* fs.readFileString(path.join(directory, 'src/a.ts')))
  const b = value(yield* fs.readFileString(path.join(directory, 'src/b.ts')))
  const expected = "export const greeting = 'a:" + a + " b:" + b + "'\n"
  const target = path.join(directory, output)
  if (check) {
    const current = (yield* fs.exists(target)) ? yield* fs.readFileString(target) : ''
    if (current !== expected) return yield* Effect.fail(new Error('stale: ' + output))
    yield* Effect.log('greeting: current')
  } else {
    yield* fs.writeFileString(target, expected)
    yield* Effect.log('greeting: updated ' + output)
  }
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
`

/** The part of a runtime's `trust.status` answer a stack repair reads. */
const TrustReport = Schema.Struct({ project: Schema.String, status: Schema.Literals(['trusted', 'untrusted', 'changed']) })

class TrustUnreadable extends Schema.TaggedError<TrustUnreadable>()('TrustUnreadable', { reason: Schema.String }) {}

const trustStatus = defineOperation({
  id: 'trust.status',
  kind: 'query',
  description: 'Whether a project directory is trusted; the fixture registration a stack repair asks before it regenerates.',
  input: Schema.Struct({ project: Schema.optionalKey(Schema.String) }),
  output: TrustReport,
  error: TrustUnreadable,
})

/** The `trust.status` peer: this fixture's checkout is the installation's trusted one. */
const trustPeer = definePlugin({
  id: 'fleet-gates-trust-peer',
  version: '0.0.0',
  operations: [trustStatus],
  setup: Effect.succeed([
    contribute(trustStatus).impl({ name: 'fixture', run: input => Effect.succeed({ project: input.project ?? '', status: 'trusted' as const }) }),
  ]),
})

/** The absolute path of an installed binary: a spawned command gets one, which keeps these tests fast on Nix. */
const executable = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    for (const directory of (globalThis.process.env.PATH ?? '').split(':')) {
      if (directory.length === 0) continue
      const candidate = path.join(directory, name)
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) return candidate
    }
    return yield* Effect.die(new Error(`${name} is not installed on PATH`))
  }).pipe(Effect.provide(NodeServices.layer))

const jjEnvironment = { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' }
const gitEnvironment = {
  ...jjEnvironment,
  GIT_AUTHOR_NAME: 'Notrecode Test',
  GIT_AUTHOR_EMAIL: 'test@notrecode.local',
  GIT_COMMITTER_NAME: 'Notrecode Test',
  GIT_COMMITTER_EMAIL: 'test@notrecode.local',
  GIT_ALLOW_PROTOCOL: 'file',
}

/** The environment plus the repair root: the process's own, so no other setting changes under the layer. */
const environmentOf = (root: string) => ({
  ...Record.filter(globalThis.process.env, (value): value is string => value !== undefined),
  [repairRootEnv]: root,
})

/** A kernel like the harness's, plus the `trust.status` peer and the config naming the trusted checkout. */
const bootWithTrust = (
  input: { readonly filename: string; readonly repairRoot: string; readonly declared: ReadonlyArray<CheckDefinition> } & IntegrationQueueOptions,
) => {
  // The provider is built here, not inside the effect: the kernel and the queue's pump both fork beneath it, so every
  // generation reads the same trusted checkout.
  const configuration = ConfigProvider.layer(ConfigProvider.fromEnv({ env: environmentOf(input.repairRoot) }))
  const { filename, declared, ...options } = input
  return Effect.gen(function* () {
    const command = yield* executable('jj')
    const gitCommand = yield* executable('git')
    const services = yield* Layer.build(SqlitePlatform.node({ filename }))
    return yield* makeKernelWithBus([
      runsPlugin(),
      threadsPlugin,
      workspacePlugin({ command, git: { command: gitCommand }, environment: gitEnvironment }),
      toolsCorePlugin(),
      projectChecksPlugin({ checks: [...declared] }),
      trustPeer,
      integrationQueuePlugin(options),
    ]).pipe(Effect.provideContext(services))
  }).pipe(Effect.provide(configuration))
}

/**
 * The fixture checkout: a jj project whose only generated file is `out/greeting.gen.ts`, written by its own
 * `tooling/regen/main.ts` from `src/a.ts` and `src/b.ts`, with that base already on a bare `origin`. `node_modules`
 * links to this repository's, so the fixture generator runs under the same Effect a real checkout's would.
 */
const repairFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const checkout = yield* checkoutRoot
  const { root: created, command } = yield* initRepo
  // `NOTRECODE_STACK_REPAIR_ROOT` names the checkout the way an installation does, canonically: a temporary directory on
  // macOS is reached through `/var` -> `/private/var`, and the repair refuses that shorter spelling.
  const root = yield* fs.realPath(created)
  const write = (file: string, text: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
      yield* fs.writeFileString(path.join(root, file), text)
    })
  yield* write('plans/work/README.md', workTable)
  yield* write('src/a.ts', "export const a = 'base'\n")
  yield* write('src/b.ts', "export const b = 'base'\n")
  yield* write(generatedOutput, greetingOf('base', 'base'))
  yield* write('tooling/regen/main.ts', regenMain)
  yield* write('.gitignore', 'node_modules\n')
  yield* fs.symlink(path.join(checkout, 'node_modules'), path.join(root, 'node_modules'))
  // The fixture files belong to the base commit; the working copy starts empty on top of it, as on a real checkout. A
  // commit jj has no description for is refused at push time, so the base is described before it becomes `main`.
  yield* jj(command, ['describe', '-m', 'fixture base'], root)
  yield* jj(command, ['bookmark', 'set', 'main', '-r', '@'], root)
  // The base is pushed before the empty working copy is created on top: a working-copy commit is never pushed.
  const remote = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-remote-' }), 'remote.git')
  yield* fs.makeDirectory(remote, { recursive: true })
  yield* git(['init', '--bare', remote], root)
  yield* jj(command, ['git', 'remote', 'add', 'origin', remote], root)
  yield* jj(command, ['new'], root)
  yield* jj(command, ['git', 'push', '--remote', 'origin', '--bookmark', 'main'], root)

  return { root, command, remote }
})

/**
 * A unit that writes several files at once: one ledger row, or a source edit together with the generated bytes both
 * sides of a stack move. `preparedThread` writes a single file, which a generated-file drift is not.
 */
const preparedFiles = (kernel: KernelShape, input: { readonly root: string; readonly title: string; readonly files: Record.ReadonlyRecord<string, string> }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const thread = yield* kernel.invoke(threadsCreate, { title: input.title })
    const workspace = yield* kernel.invoke(workspacesCreate, { thread: thread.id, project: input.root }).pipe(withInvocation(asThread(thread.id)))
    for (const [file, text] of Object.entries(input.files)) {
      yield* fs.makeDirectory(path.dirname(path.join(workspace.path, file)), { recursive: true })
      yield* fs.writeFileString(path.join(workspace.path, file), text)
    }
    yield* kernel.invoke(workspacesSnapshot, { thread: thread.id, message: input.title }).pipe(withInvocation(asThread(thread.id)))

    return { id: thread.id, workspace: workspace.path }
  })

/** Queues every unit on a paused kernel of the same database, so the draining kernel claims exactly what was queued. */
const queueUnits = (input: {
  readonly filename: string
  readonly root: string
  readonly repairRoot: string
  readonly options: IntegrationQueueOptions & { readonly declared: ReadonlyArray<CheckDefinition> }
  readonly units: ReadonlyArray<{ readonly title: string; readonly files: Record.ReadonlyRecord<string, string> }>
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const paused = yield* bootWithTrust({ filename: input.filename, repairRoot: input.repairRoot, paused: true, ...input.options })
      const prepared = yield* Effect.forEach(input.units, current => preparedFiles(paused, { root: input.root, ...current }), { concurrency: 1 })
      yield* Effect.forEach(prepared, thread => paused.invoke(integrationsEnqueue, { thread: thread.id }).pipe(withInvocation(asThread(thread.id))), {
        discard: true,
        concurrency: 1,
      })

      return prepared
    }).pipe(Effect.provide(platform)),
  )

describe('landing profile (trusted repair)', () => {
  it.live(
    'lands both appended index rows and the regenerated file on origin',
    () => {
      const gates = gateTracer()
      return Effect.gen(function* () {
        const profile = yield* readProfile
        const { root, command, remote } = yield* repairFixture
        const record = yield* gateRecord
        const filename = yield* database
        const options = { ...profile['integration-queue'], remote: { name: 'origin', fetch: true, push: true }, declared: fixtureGates(record) }
        // Two append-only edits to the ledger and two edits whose generated bytes both sides move: the pairs that
        // conflict, and the only two conflicts R7 repairs.
        const threads = yield* queueUnits({
          filename,
          root,
          repairRoot: root,
          options,
          units: [
            { title: 'alpha', files: { 'plans/work/README.md': `${workTable}${alphaRow}\n` } },
            { title: 'beta', files: { 'plans/work/README.md': `${workTable}${betaRow}\n` } },
            { title: 'one', files: { 'src/a.ts': "export const a = 'one'\n", [generatedOutput]: greetingOf('one', 'base') } },
            { title: 'two', files: { 'src/b.ts': "export const b = 'two'\n", [generatedOutput]: greetingOf('base', 'two') } },
          ],
        })
        const kernel = yield* bootWithTrust({ filename, repairRoot: root, ...options })
        const watched = yield* collect(kernel, 4)
        const outcome = yield* Fiber.join(watched)

        assert.deepStrictEqual(statuses(outcome.latest, threads), ['landed', 'landed', 'landed', 'landed'], 'every repaired unit landed')
        assert.deepStrictEqual(gates.gates(), [{ batch: 4, depth: 0 }], 'one gate run covered the repaired stack')
        assert.strictEqual(yield* remoteBase(remote, root), yield* localBase(command, root), 'origin carries the landed stack')
        const readme = yield* git(['--git-dir', remote, 'show', 'main:plans/work/README.md'], root)
        assert.include(readme, alphaRow, 'the first appended row is on origin')
        assert.include(readme, betaRow, 'the independently appended row is merged in, not dropped')
        assert.include(readme, '| 1   | Base row   | landed |', 'the row both sides started from is untouched')
        assert.strictEqual(
          (yield* git(['--git-dir', remote, 'show', `main:${generatedOutput}`], root)).trim(),
          greetingOf('one', 'two').trim(),
          'origin carries the regenerated file',
        )
      }).pipe(Effect.provide(platform), Effect.provideService(Tracer.Tracer, gates.tracer))
    },
    300_000,
  )

  it.live(
    'parks a genuine source conflict instead of repairing it',
    () => {
      const gates = gateTracer()
      return Effect.gen(function* () {
        const profile = yield* readProfile
        const { root, remote } = yield* repairFixture
        const baseline = yield* remoteBase(remote, root)
        const record = yield* gateRecord
        const filename = yield* database
        const options = { ...profile['integration-queue'], remote: { name: 'origin', fetch: true, push: true }, declared: fixtureGates(record) }
        const threads = yield* queueUnits({
          filename,
          root,
          repairRoot: root,
          options,
          units: [
            { title: 'lead', files: { 'src/a.ts': "export const a = 'lead'\n" } },
            { title: 'second', files: { 'src/a.ts': "export const a = 'second'\n" } },
          ],
        })
        const kernel = yield* bootWithTrust({ filename, repairRoot: root, ...options })
        const watched = yield* collect(kernel, 2)
        const outcome = yield* Fiber.join(watched)

        const conflicted = entryOf(outcome.latest, threads[1])
        assert.strictEqual(conflicted?.status, 'conflicted', conflicted?.note ?? undefined)
        assert.isAtLeast(conflicted?.conflicts.length ?? 0, 1, 'the entry keeps the conflicting revisions')
        assert.strictEqual(entryOf(outcome.latest, threads[0])?.status, 'landed', 'the unit before the conflict landed')
        assert.strictEqual(
          yield* git(['--git-dir', remote, 'show', 'main:src/a.ts'], root),
          "export const a = 'lead'",
          'origin carries the first unit and nothing the repair would have invented',
        )
        assert.isBelow(gates.gates().length, 2, 'a conflict the repair does not own is never gated again')
        assert.notStrictEqual(yield* remoteBase(remote, root), baseline, 'the base moved forward with the unit that landed')
      }).pipe(Effect.provide(platform), Effect.provideService(Tracer.Tracer, gates.tracer))
    },
    300_000,
  )
})
