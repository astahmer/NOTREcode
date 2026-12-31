import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { type CliCommand, type CliFailure, type CliHostShape, cliHost, defineCliCommand } from '@notrecode/cli-plugin'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Redacted, Ref, Schema, Stdio, Stream, Terminal } from 'effect'
import { runContribution } from '../src/contributed-runtime.ts'
import { bufferedOutput } from '../src/output.ts'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'
import type { CliRequirements } from '../src/runtime.ts'

/**
 * The CLI's host (`apps/cli/src/cli-host.ts`): what a command contributed by a plugin manifest's `cli` rows — `notre tui`,
 * `notre logs`, `notre setup` — reads from this app and cannot reach through an operation. Every case below drives one
 * member the way such a command reaches it: a `CliCommand` built by `defineCliCommand`, run through `runContribution`,
 * which is the CLI's own contributed path (the same one `notre <command>` takes).
 *
 * A `boot: 'none'` prepare keeps the profile out of the way, so what a case proves is the host, not the boot: the members
 * that boot a runtime themselves (`withRuntime`, `serverToken`) do it in the scratch home, as they do in a real command.
 */

/** A terminal nothing reads: no case here prompts. */
const quietTerminal = Layer.effect(
  Terminal.Terminal,
  Effect.succeed(
    Terminal.make({
      columns: Effect.succeed(80),
      rows: Effect.succeed(24),
      size: Effect.die('not a terminal'),
      readInput: Effect.die('not a terminal'),
      readLine: Effect.die('not a terminal'),
      display: () => Effect.void,
    }),
  ),
)

/** What a case reads about its run: the scratch home, the transcript, and the context the member is provided. */
interface World {
  readonly dirs: Scratch
  readonly out: { readonly text: Effect.Effect<string>; readonly stderr: Effect.Effect<string> }
  readonly layer: Layer.Layer<CliRequirements>
}

/**
 * A contributed command run through the CLI's contributed path, answering what one host member gave it. The command is
 * the row a plugin ships: no profile of its own, so the host is the only installation service it reads.
 */
const drive = <A>(use: (host: CliHostShape) => Effect.Effect<A, CliFailure>) =>
  Effect.gen(function* () {
    const answers = yield* Ref.make<ReadonlyArray<A>>([])
    const command: CliCommand = defineCliCommand({
      args: Schema.Struct({}),
      flags: Schema.Struct({}),
      prepare: () => Effect.succeed({ boot: 'none' as const, value: undefined }),
      run: () =>
        Effect.flatMap(cliHost, use).pipe(
          Effect.tap(answer => Ref.update(answers, seen => [...seen, answer])),
          Effect.asVoid,
        ),
    })
    yield* runContribution({ command, input: { args: {}, flags: {}, usage: 'notre probe' }, target: { _tag: 'Local' }, entry: { plugin: 'test' } })
    const seen = yield* Ref.get(answers)
    assert.strictEqual(seen.length, 1, 'the contributed command ran once')

    // SAFETY: the assertion above proves the list holds exactly the one answer the command wrote.
    return seen[0] as A
  })

/**
 * One case: a scratch home, the CLI's own services around it, and the environment a command reads (`NOTRECODE_HOME`, the
 * project, and whatever the case adds — a secret the host resolves, `NOTRECODE_SAFE`).
 */
const test = (
  name: string,
  body: (world: World) => Effect.Effect<void, unknown, CliRequirements>,
  options: { readonly env?: Readonly<Record<string, string>>; readonly timeout?: number } = {},
) =>
  it.live(
    name,
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const out = yield* bufferedOutput
        const env = { HOME: dirs.root, NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project, ...options.env }
        const layer = Layer.mergeAll(
          NodeServices.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
          Stdio.layerTest({ stdin: Stream.make(new Uint8Array()), stdinIsTerminal: Effect.succeed(false) }),
          quietTerminal,
          out.layer,
        )
        yield* body({ dirs, out, layer }).pipe(Effect.provide(layer))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    options.timeout,
  )

/** The pairings `notre servers add` writes: `paired-servers.servers`, name, address and a `secret:` reference. */
const paired = (world: World, servers: ReadonlyArray<{ readonly name: string; readonly url: string }>) =>
  world.dirs.writeFile(
    `${world.dirs.home}/config.json`,
    JSON.stringify(
      { plugins: { builtin: { 'paired-servers': { enabled: true, config: { servers: servers.map(entry => ({ ...entry, token: 'secret:PROBE_TOKEN' })) } } } } },
      null,
      2,
    ),
  )

/** What `serverAddress` answers for one address: the pairing's name, `'own'` for this machine's server, or the refusal. */
const addressOf = (url: string) =>
  drive(host => host.serverAddress({ url })).pipe(
    Effect.map(found => found.paired ?? 'own'),
    Effect.catch(error => Effect.succeed(`refused: ${error.code}`)),
  )

test('home: the installation this command runs in, resolved without booting it', world =>
  Effect.gen(function* () {
    assert.strictEqual(yield* drive(host => host.home), world.dirs.home)
  }))

test(
  'home: absent when nothing names one, so a command names the variable instead of guessing',
  _world =>
    Effect.gen(function* () {
      assert.isUndefined(yield* drive(host => host.home))
    }),
  { env: { HOME: '', NOTRECODE_HOME: '' } },
)

test(
  'withRuntime: this installation boots, and the kernel, the caller, the project and the invocation come back',
  world =>
    Effect.gen(function* () {
      const seen = yield* drive(host =>
        host.withRuntime(({ kernel, participant, project, invocation }) =>
          Effect.succeed({ kernel: typeof kernel.invoke, participant, project, invocation: invocation() }),
        ),
      )
      assert.strictEqual(seen.kernel, 'function', 'the kernel a command drives is the booted one')
      assert.isDefined(seen.participant, 'the caller identity crosses the seam')
      assert.strictEqual(seen.project, world.dirs.project)
      assert.deepStrictEqual(seen.invocation.scope, { project: world.dirs.project }, 'the invocation is a local call on the installation’s project')
    }),
  { timeout: 120_000 },
)

test(
  'serverToken: the variable --token-env names wins, and the token comes back redacted',
  () =>
    Effect.gen(function* () {
      const token = yield* drive(host => host.serverToken({ url: 'http://127.0.0.1:7340', tokenEnv: 'PROBE_TOKEN', envToken: 'probe-from-env' }))
      assert.strictEqual(Redacted.value(token), 'probe-from-env')
      assert.strictEqual(String(token), '<redacted>', 'a command that prints the value prints no credential')
    }),
  { timeout: 120_000 },
)

test(
  'serverToken: a stored secret is resolved on this machine, and no error or log line carries the token',
  world =>
    Effect.gen(function* () {
      const probe = 'probe-token-9f3a'
      const token = yield* drive(host => host.serverToken({ url: 'http://127.0.0.1:7340', tokenEnv: 'PROBE_TOKEN', envToken: 'secret:PROBE_TOKEN' }))
      assert.strictEqual(Redacted.value(token), probe, 'the alias resolved to the value the secret store holds')
      // A server this home paired answers with the pairing's own token, whichever way its address is written.
      yield* paired(world, [{ name: 'vps', url: 'http://127.0.0.1:7397' }])
      const stored = yield* drive(host => host.serverToken({ url: 'http://127.0.0.1:7397/', tokenEnv: 'PROBE_TOKEN', envToken: undefined }))
      assert.strictEqual(Redacted.value(stored), probe, 'the pairing answered for its own address')
      // The same command, on an address this home never paired: the failure names the address and the command that pairs it.
      const refused = yield* drive(host => host.serverToken({ url: 'http://nowhere:7340', tokenEnv: 'PROBE_TOKEN', envToken: undefined })).pipe(Effect.flip)
      assert.strictEqual(refused.code, 'invalid_value')
      assert.match(refused.message, /http:\/\/nowhere:7340 is not a server this installation is paired with/u)
      for (const line of [refused.message, refused.hint, yield* world.out.text, yield* world.out.stderr])
        assert.notInclude(line, probe, 'neither the failure nor the transcript carries the token')
    }),
  { env: { NOTRECODE_SECRET_PROBE_TOKEN: 'probe-token-9f3a' }, timeout: 120_000 },
)

test('sharedServer: attach joins a daemon that runs and answers none when none does, never starting one', world =>
  Effect.gen(function* () {
    const attached = yield* drive(host => host.sharedServer({ project: world.dirs.project, mode: 'attach', env: { HOME: world.dirs.root } }))
    assert.isTrue(Option.isNone(attached), 'a home with no daemon stays in-process')
    assert.match(yield* world.out.stderr, /warning: shared server unavailable/u, 'and the terminal is told why, with its hint')
  }))

test('daemonBuild: the build of the daemon answering that address, and none when nothing answers', () =>
  Effect.gen(function* () {
    assert.isTrue(Option.isNone(yield* drive(host => host.daemonBuild({ url: 'http://127.0.0.1:1', token: Redacted.make('probe') }))))
  }))

test('buildKey: the key that names this checkout’s shared-server slot', () =>
  Effect.gen(function* () {
    assert.match(yield* drive(host => host.buildKey), /^source-[\da-f]{16}$/u)
  }))

test('sharedServerMode: the variable wins over the file, and an unreadable value means auto', () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* drive(host => host.sharedServerMode({ env: { NOTRECODE_SHARED_SERVER: 'off' } })), 'off')
    assert.strictEqual(yield* drive(host => host.sharedServerMode({ env: { NOTRECODE_SHARED_SERVER: 'sometimes' } })), 'auto')
  }))

test(
  'asksOtherBoot: a terminal that asks for a profile, --safe or a rollback stays in-process',
  () =>
    Effect.gen(function* () {
      assert.isTrue(yield* drive(host => host.asksOtherBoot))
    }),
  { env: { NOTRECODE_SAFE: '1' } },
)

test('serverSlots: every slot this home’s daemons left, with the log a command reads', world =>
  Effect.gen(function* () {
    const slot = {
      schema: 2 as const,
      pid: 4242,
      url: 'http://127.0.0.1:0/?project=x',
      build: 'a1b2c3-0123abcd',
      builtAt: null,
      envKey: 'plain',
      startedAt: 1_700_000_000,
    }
    const directory = `${world.dirs.home}/servers/${slot.build}-${slot.envKey}`
    yield* (yield* FileSystem.FileSystem).makeDirectory(directory, { recursive: true })
    yield* world.dirs.writeFile(`${directory}/server.json`, JSON.stringify(slot))
    const slots = yield* drive(host => host.serverSlots)
    assert.deepStrictEqual(
      slots.map(each => ({ directory: each.directory, log: each.log, build: each.build, pid: each.pid, startedAt: each.startedAt })),
      [{ directory, log: `${directory}/server.log`, build: slot.build, pid: slot.pid, startedAt: slot.startedAt }],
    )
  }))

test(
  'serverAddress: a paired address and this machine’s own server answer, and no other address does',
  world =>
    Effect.gen(function* () {
      yield* paired(world, [
        { name: 'vps', url: 'http://Worker-A.example:3000/' },
        { name: 'plain', url: 'http://box' },
      ])
      // The several ways a person writes one address: host case, a default port, a trailing slash.
      assert.strictEqual(yield* addressOf('http://worker-a.example:3000'), 'vps')
      assert.strictEqual(yield* addressOf('HTTP://WORKER-A.EXAMPLE:3000//'), 'vps')
      assert.strictEqual(yield* addressOf('http://box:80'), 'plain')
      // This machine's own server: loopback on the port the installation serves (7340 when nothing configures one).
      assert.strictEqual(yield* addressOf('http://127.0.0.1:7340'), 'own')
      assert.strictEqual(yield* addressOf('http://localhost:7340/'), 'own')
      // A look-alike host, another port, another scheme and a value that is no URL are none of those.
      for (const look of [
        'http://worker-a.example.evil.test:3000',
        'http://worker-a.example:3001',
        'https://worker-a.example:3000',
        'http://127.0.0.1:7341',
        'worker-a.example:3000',
      ])
        assert.strictEqual(yield* addressOf(look), 'refused: invalid_value', `${look} is not a server this home may call`)
    }),
  { timeout: 120_000 },
)

test(
  'serverAddress: the refusal names the address, says it is not paired and gives the command that pairs it',
  world =>
    Effect.gen(function* () {
      const refused = yield* drive(host => host.serverAddress({ url: 'http://worker-a.example:3000' })).pipe(Effect.flip)
      assert.strictEqual(refused.code, 'invalid_value')
      assert.match(refused.message, /http:\/\/worker-a\.example:3000 is not a server this installation is paired with/u)
      assert.match(refused.hint, /notre servers add <name> http:\/\/worker-a\.example:3000 --code <code>/u)
      assert.match(refused.hint, /notre web sign-in/u)
      assert.notInclude(refused.message, world.dirs.home, 'no path is a command a person can copy')
    }),
  { timeout: 120_000 },
)

it.effect('a command run outside `notre` gets the next step as a typed failure, never a crash', () =>
  Effect.gen(function* () {
    const refused = yield* Effect.flip(cliHost)
    assert.strictEqual(refused.code, 'operation_failed')
    assert.match(refused.message, /needs the `notre` CLI/u)
    assert.match(refused.hint, /Run this command through `notre`/u)
  }),
)
