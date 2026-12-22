import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Array, Console, Effect, Option, Runtime, Schema, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { makeRegateStore, RegateScope } from './landing-regate.ts'

/**
 * `node plugins/integration-queue/src/landing-regate-main.ts <command> --dir <lander regate folder> …`, run by
 * `land-git.sh` in the staged tree behind `LAND_REGATE=1` (land-10x R5):
 *
 *   record --branch B --tip SHA --rerun a,b [--failing f1,f2]   after a refusal of a batch of one
 *   plan --branch B [--main origin/main] [--ttl 172800]          before the gate: `REGATE_*='…'` lines to evaluate;
 *                                                                anything it cannot read answers a full gate, exit 0
 *   failing --branch B                                           the files the branch's last refusal saw fail, one
 *                                                                per line (they join the floor of its next gate), and
 *                                                                on stderr one line saying what was found
 *   clear --branch B...                                          after the line landed
 */

/** A command line this tool cannot read: exit 64, as the shell's usage errors. */
class RegateUsage extends Schema.TaggedError<RegateUsage>()('RegateUsage', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 64
}

const usageHint = 'Run it as land-git.sh does: record, plan or clear, with --dir and --branch.'

const flag = (args: ReadonlyArray<string>, name: string) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? undefined : args[index + 1]
}

const list = (value: string | undefined) => Array.filter((value ?? '').split(/[,\s]+/u), item => item !== '')

/** One git command in the staged tree: its trimmed stdout, or none when it failed. */
const git = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make('git', [...args], { stdin: 'ignore', stderr: 'ignore' }))
    const text = yield* Stream.mkString(Stream.decodeText(handle.stdout))
    if ((yield* handle.exitCode) !== 0) return Option.none<string>()

    return Option.some(text.trim())
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => Option.none<string>()),
  )

const program = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args
  const command = args[0]
  const directory = flag(args, 'dir')
  const branch = flag(args, 'branch')
  if (directory === undefined || branch === undefined || command === undefined) {
    return yield* new RegateUsage({ message: 'usage: landing-regate-main.ts record|plan|failing|clear --dir <folder> --branch <branch> …', hint: usageHint })
  }
  const ttl = Number(flag(args, 'ttl') ?? 172_800)
  const store = yield* makeRegateStore({ directory, ttlSeconds: Number.isFinite(ttl) && ttl > 0 ? ttl : 172_800 })

  if (command === 'record') {
    const tip = flag(args, 'tip')
    if (tip === undefined) return yield* new RegateUsage({ message: 'usage: record --branch B --tip SHA --rerun a,b', hint: usageHint })
    yield* store.write({ branch, tip, rerun: list(flag(args, 'rerun')), failing: list(flag(args, 'failing')) })
    return
  }
  if (command === 'clear') {
    yield* store.clear(branch)
    return
  }
  if (command === 'failing') {
    const found = yield* store.lookup(branch)
    if (found._tag !== 'Found')
      return yield* Console.error(
        `${branch}: ${found._tag === 'Missing' ? 'no record' : found._tag === 'Expired' ? 'record expired' : 'record unreadable'}, none added`,
      )
    yield* Console.error(`${branch}: ${String(found.record.failing.length)} file(s) from the refusal of ${found.record.tip.slice(0, 12)}`)
    if (!Array.isReadonlyArrayEmpty(found.record.failing)) yield* Console.log(found.record.failing.join('\n'))
    return
  }
  if (command !== 'plan') return yield* new RegateUsage({ message: `unknown command ${command} (record, plan, failing, clear)`, hint: usageHint })

  const main = flag(args, 'main') ?? 'origin/main'
  const answer = Effect.gen(function* () {
    const found = yield* store.read(branch)
    if (Option.isNone(found)) return RegateScope.fullShell('no refusal of this branch recorded here')
    const record = found.value
    if (Option.isNone(yield* git(['cat-file', '-e', `${record.tip}^{commit}`])))
      return RegateScope.fullShell(`the refused tip ${record.tip.slice(0, 12)} is not in this clone`)
    // The refused line on today's main: a merge that conflicts there leaves nothing to compare the fix against.
    const merged = yield* git(['merge-tree', '--write-tree', main, record.tip])
    const tree = Option.flatMap(merged, text => Option.fromNullishOr(text.split('\n')[0]))
    if (Option.isNone(tree) || !/^[0-9a-f]{40,64}$/u.test(tree.value))
      return RegateScope.fullShell('the refused tip does not merge cleanly onto main (or git has no merge-tree --write-tree)')
    const base = yield* git(['commit-tree', tree.value, '-p', main, '-m', `regate base: ${branch} refused at ${record.tip}`])
    if (Option.isNone(base)) return RegateScope.fullShell('could not write the refused tree as a commit')
    const changed = yield* git(['diff', '--name-only', base.value, 'HEAD'])
    if (Option.isNone(changed)) return RegateScope.fullShell('could not diff the refused tree against the staged one')

    return RegateScope.shell(RegateScope.plan({ record, fixPaths: changed.value.split('\n') }), base.value)
  })
  yield* Console.log(yield* answer)
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
