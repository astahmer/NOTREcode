import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { builtCli } from '@notrecode/cli-testing/served'
import { Duration, Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * VISION §5.11: a local agent turn and the threads it stored keep working with the network cut. Every `notre` call below
 * runs in its own Linux network namespace (`unshare --user --map-root-user --net`), as a fresh process on one scratch
 * home, with the scripted model so no provider is asked for anything. A turn, a thread read, a search or the boot
 * behind them that reached for DNS or HTTP would fail or hang with the network gone, and the step that names it carries
 * the command and its stderr.
 *
 * The namespace is Linux-only, and a Linux host that forbids unprivileged user namespaces (a GitHub runner) leaves the
 * whole block skipped with the reason. macOS confines the network per process with `sandbox-exec` instead, which is the
 * `@notrecode/host` isolation tests' claim, not this file's.
 */

/** The prefix that runs one command with no network at all: user and network namespaces, root inside. */
const namespace = ['unshare', '--user', '--map-root-user', '--net'] as const

/** One command's outcome: a non-zero exit is a value, so the caller decides what it means for its step. */
interface Outcome {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/**
 * Runs one command to its exit code in a process group killed after `ceilingMillis`. A hang is exactly the failure this
 * file exists for (a DNS or HTTP call with the network gone waits for a timeout nobody set), so the ceiling is a fact of
 * each call rather than the file's whole budget: the red names the command that hung.
 */
const run = (options: {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly env?: Readonly<Record<string, string>>
  readonly ceilingMillis: number
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(
        ChildProcess.make(options.command, options.args, {
          // The namespace inherits this process's environment (PATH for `node`, HOME for nothing this test reads) and
          // the step's own variables land on top of it.
          env: options.env ?? {},
          extendEnv: true,
          killSignal: 'SIGKILL',
          forceKillAfter: '1 second',
        }),
      )
      const [stdout, stderr, code] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )

      return { code: Number(code), stdout, stderr }
    }),
  ).pipe(Effect.timeoutOption(Duration.millis(options.ceilingMillis)))

/** A step that must exit 0: a red names the command, and carries the stderr of the child that failed or hung. */
const checked = (label: string, ceilingMillis: number) => (rawn: Option.Option<Outcome>) =>
  Option.match(rawn, {
    onNone: () =>
      Effect.fail(
        new Error(`\`${label}\` did not finish in ${ceilingMillis} ms: something in it is waiting on the network, which this namespace does not have.`),
      ),
    onSome: outcome =>
      outcome.code === 0 ? Effect.succeed(outcome) : Effect.fail(new Error(`\`${label}\` exited ${outcome.code} with no network: ${outcome.stderr.trim()}`)),
  })

/** Each `notre` call: a whole process of the built CLI, inside its own namespace, on the scratch home the steps share. */
const ceilingMillis = 20_000

/**
 * The probe behind the skip: `unshare` ships everywhere on Linux and is refused where unprivileged user namespaces are
 * restricted, so a host is asked rather than assumed. It runs at collection time because `skipIf` takes a boolean.
 */
const canUnshare =
  globalThis.process.platform === 'linux'
    ? await Effect.runPromise(
        run({ command: namespace[0], args: [...namespace.slice(1), '--', 'true'], ceilingMillis }).pipe(
          Effect.provide(NodeServices.layer),
          Effect.map(Option.exists(outcome => outcome.code === 0)),
          Effect.orElseSucceed(() => false),
        ),
      )
    : false

const unavailable =
  globalThis.process.platform !== 'linux'
    ? 'needs Linux with unprivileged user namespaces (unshare -rn): this platform is not Linux'
    : canUnshare
      ? undefined
      : 'needs Linux with unprivileged user namespaces (unshare -rn): `unshare --user --map-root-user --net true` failed here'

/** The fields these steps read; the rest of each row is not this file's claim. */
const Listed = Schema.Struct({
  threads: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
  next: Schema.NullOr(Schema.Number),
})
const Shown = Schema.Struct({ messages: Schema.Array(Schema.Unknown) })
const Found = Schema.Struct({ hits: Schema.Array(Schema.Struct({ thread: Schema.Struct({ id: Schema.String }) })) })
const parse = <A, I>(schema: Schema.Codec<A, I, never, never>, text: string): A => Schema.decodeUnknownSync(schema)(JSON.parse(text))

describe.skipIf(unavailable !== undefined)(
  unavailable === undefined ? 'a local turn and the stored threads with no network' : `a local turn and the stored threads with no network (${unavailable})`,
  () => {
    it.live(
      'a scripted turn, the thread list, show, search and a second turn all work inside a network namespace',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const cli = yield* builtCli
          const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-offline-' })
          const first = path.join(home, 'turns.json')
          const second = path.join(home, 'turns-again.json')
          yield* fs.writeFileString(first, JSON.stringify([{ text: ['offline answer'] }]))
          yield* fs.writeFileString(second, JSON.stringify([{ text: ['still offline'] }]))
          // One home for every process: nothing else is shared between them.
          const env = { NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, NOTRECODE_OPEN: '0' }
          const notre = (args: ReadonlyArray<string>, extra: Readonly<Record<string, string>> = {}) =>
            run({
              command: namespace[0],
              args: [...namespace.slice(1), '--', globalThis.process.execPath, cli, ...args],
              env: { ...env, ...extra },
              ceilingMillis,
            }).pipe(
              Effect.flatMap(checked(`notre ${args.join(' ')}`, ceilingMillis)),
              Effect.map(outcome => outcome.stdout),
            )

          // (a) The control: this is what "no network" means here. A connect to a routable address that the namespace
          // has no route out of fails at once, and the child reports it with exit 3.
          const control = yield* run({
            command: namespace[0],
            args: [
              ...namespace.slice(1),
              '--',
              globalThis.process.execPath,
              '-e',
              "fetch('http://1.1.1.1').then(() => process.exit(0), () => process.exit(3))",
            ],
            ceilingMillis,
          })
          assert.isTrue(Option.isSome(control), 'the control itself hung: this host is not a namespace that fails fast')
          assert.strictEqual(
            Option.getOrThrow(control).code,
            3,
            `the control reached the network from inside the namespace: ${Option.getOrThrow(control).stdout}`,
          )

          // (b) A local turn: the scripted model, the agent loop, the tool list and the run bookkeeping, none of which
          // should ask the network for anything.
          const turn = yield* notre(['chat', 'new', 'offline hello'], { NOTRECODE_SCRIPTED_MODEL: first })
          assert.include(turn, 'offline answer', 'the turn ran and printed its answer with no network')

          // (c) The stored thread, read by another process.
          const listed = parse(Listed, yield* notre(['threads', 'list', '--json']))
          assert.lengthOf(listed.threads, 1, 'the turn recorded exactly one thread')
          const [thread] = listed.threads
          assert.isDefined(thread)
          const id = thread?.id ?? ''
          assert.strictEqual(thread?.title, 'offline hello')

          // (d) Both messages, as a person reads them.
          const shown = yield* notre(['threads', 'show', id])
          assert.include(shown, 'offline hello', 'the prompt is in the thread')
          assert.include(shown, 'offline answer', 'the answer is in the thread')

          // (e) Full-text search over those messages.
          const found = parse(Found, yield* notre(['threads', 'search', 'offline', '--json']))
          assert.includeMembers(
            found.hits.map(hit => hit.thread.id),
            [id],
            'search found the thread offline',
          )

          // (f) A second turn on the same thread, from a third process: the history is read back and appended to.
          const again = yield* notre(['chat', id, 'again'], { NOTRECODE_SCRIPTED_MODEL: second })
          assert.include(again, 'still offline', 'the second turn ran offline too')
          const after = parse(Shown, yield* notre(['threads', 'show', id, '--json']))
          assert.lengthOf(after.messages, 4, 'two turns: prompt, answer, prompt, answer')
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      // Six CLI processes from source, each with its own namespace and plugin graph: ~1-3 s apiece. Their own ceiling
      // is 20 s; this covers the six plus the scratch setup.
      120_000,
    )
  },
)
