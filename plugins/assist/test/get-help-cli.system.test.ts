import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type DeviceCredentials, pairDevice, PairingLinks, relayCryptoLayer, RelaySocket } from '@notrecode/relay/client'
import { serveRelay } from '@notrecode/relay/node'
import { fsRead, fsWrite } from '@notrecode/tools-core/contracts'
import { connect } from '@notrecode/transport/client'
import { Duration, Effect, FileSystem, Fiber, Layer, Option, Path, Schedule, Schema, type Scope } from 'effect'
import { Socket } from 'effect/socket'
import { type CliStream, runCliIn, startCli } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/** Node services plus what a pairing handshake and a loopback relay need: the global WebSocket and the relay's crypto. */
const relayEnvironment = Layer.mergeAll(NodeServices.layer, Socket.layerWebSocketConstructorGlobal, relayCryptoLayer)

type TestServices = Layer.Success<typeof relayEnvironment> | Scope.Scope

const live = (name: string, test: () => Effect.Effect<void, unknown, TestServices>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(relayEnvironment), Effect.orDie), timeout)

const settle = (home: string, project: string, args: ReadonlyArray<string>) => runCliIn({ home, project, args })

/** Points a scratch installation at a loopback relay and turns on the plugins that pair through it, as a person would. */
const installRelay = (dirs: Scratch, relay: { readonly wsUrl: string }) =>
  Effect.gen(function* () {
    const settings = [
      ['relay.enabled', 'true'],
      ['relay.url', relay.wsUrl],
      ['relay.appUrl', 'https://app.notrecode.test/'],
    ] as const
    for (const [key, value] of settings) {
      const result = yield* settle(dirs.home, dirs.project, ['config', 'set', key, value])
      if (!result.success) throw new Error(`notre config set ${key} failed: ${result.output}`)
    }
    // `relay.enabled` configures the relay; the pairing methods `notre join` runs come from the plugins themselves.
    for (const plugin of ['pairing', 'relay']) {
      const enabled = yield* settle(dirs.home, dirs.project, ['plugins', 'enable', plugin])
      if (!enabled.success) throw new Error(`notre plugins enable ${plugin} failed: ${enabled.output}`)
    }
  })

/**
 * One running command as a failure message reads it: whether it already returned (a failed `runCli` prints nothing, so
 * a command that ended silently failed), what it wrote on stderr, and the stdout lines nobody read yet.
 */
const stateOf = (name: string, cli: CliStream) =>
  Effect.gen(function* () {
    const returned = Option.isSome(yield* Effect.timeoutOption(cli.done, Duration.millis(10)))
    const unread = Effect.timeoutOption(cli.nextLine, Duration.millis(10))
    const stdout: Array<string> = []
    for (let line = yield* unread; Option.isSome(line); line = yield* unread) stdout.push(line.value)
    const stderr = yield* cli.stderr

    return `${name} (${returned ? 'returned' : 'still running'}):\n  stderr: ${stderr}\n  stdout: ${stdout.join('\n')}`
  })

/**
 * Waits until the running command's status output contains `needle`. `startCli` exposes the status text as a snapshot,
 * so this waits on a signal the command writes (bounded: a line it never prints fails the test instead of hanging it).
 */
const awaitStatus = (help: CliStream, needle: string, others: ReadonlyArray<readonly [string, CliStream]> = []) =>
  help.stderr.pipe(
    Effect.repeat({ until: text => text.includes(needle), schedule: Schedule.spaced('20 millis') }),
    Effect.timeoutOrElse({
      duration: Duration.seconds(20),
      orElse: () =>
        Effect.flatMap(
          Effect.forEach([['this command', help] as const, ...others], ([name, each]) => stateOf(name, each)),
          states => Effect.die(new Error(`no "${needle}" within 20 s;\n${states.join('\n')}`)),
        ),
    }),
  )

/** The link the host printed, and the device that paired with it (the helper's side of the session). */
const join = (linkLine: string, name: string) =>
  Effect.gen(function* () {
    const link = PairingLinks.parse(linkLine)
    if (Option.isNone(link)) throw new Error(`the host printed a pairing link this test cannot parse: ${linkLine}`)
    return { link: link.value, credentials: yield* pairDevice({ link: link.value, name }) }
  })

/** The helper's own client: the encrypted transport to the installation that paired it. */
const clientOf = (credentials: DeviceCredentials) =>
  connect(RelaySocket.url(credentials), { token: credentials.token }).pipe(Effect.provide(RelaySocket.layer(credentials)))

/**
 * `notre get-help` as a command: the consent screen is required before anything starts, the method/limits are refused with
 * their seam or bounds named, and a piped run never mistakes EOF for consent. The session machinery itself (minting the
 * scoped link, the match-code gate, the live log, the stop key) is proven in `plugins/assist/test/session.test.ts`; the
 * relay's `devices.*` behavior it pairs through is proven in `plugins/relay/test`.
 */
describe('notre get-help: the host side of a help session', () => {
  live(
    'a piped get-help without --yes starts nothing: no link is minted and no device exists',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const result = yield* settle(dirs.home, dirs.project, ['get-help', '--scope', 'read'])
        assert.isFalse(result.success)
        assert.include(result.failure?.message ?? '', 'no terminal to ask for consent')
        assert.include(result.failure?.hint ?? '', '--yes')
      }),
    20_000,
  )

  live(
    'scope defaults to files, and shell is only used when asked for, with the consent screen saying so',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // No relay: the consent screen prints first, then the relay requirement fails the run, which is all this checks.
        const implicit = yield* settle(dirs.home, dirs.project, ['get-help', '--yes'])
        assert.include(implicit.stderr, 'scope       files:')
        assert.notInclude(implicit.stderr, 'scope       shell:')
        assert.notInclude(implicit.stderr, 'caution')
        const explicit = yield* settle(dirs.home, dirs.project, ['get-help', '--yes', '--scope', 'shell'])
        assert.include(explicit.stderr, 'scope       shell:')
        assert.include(explicit.stderr, 'caution     shell was asked for explicitly')
      }),
    20_000,
  )

  live(
    '--method code runs the real pairing method, and --minutes bounds are checked before anything starts',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // No seam left for the code method: without a relay it fails on the relay requirement, not on the method.
        const code = yield* settle(dirs.home, dirs.project, ['get-help', '--yes', '--method', 'code'])
        assert.isFalse(code.success)
        assert.include(code.failure?.message ?? '', 'the relay is not enabled')
        const minutes = yield* settle(dirs.home, dirs.project, ['get-help', '--yes', '--minutes', '0'])
        assert.isFalse(minutes.success)
        assert.include(minutes.failure?.message ?? '', '--minutes must be between 1 and 525600')
      }),
    20_000,
  )

  live(
    '--method code: the host prints a code, the helper joins with notre join, one code on both screens, and the host approves',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const helper = yield* scratch
        const relay = yield* serveRelay({})
        yield* installRelay(dirs, relay)
        // The helper's own installation: it runs the pairing methods, so it needs the relay plugin on, not a relay URL.
        yield* installRelay(helper, relay)
        const help = yield* startCli({ home: dirs.home, project: dirs.project, args: ['get-help', '--yes', '--scope', 'read', '--method', 'code'] })
        const code = yield* help.nextLine
        assert.include(code, 'notre-door-1:')
        yield* awaitStatus(help, 'pairing code ready for read')
        // Nothing is paired before the helper asks, and nothing exists once it does: the owner's decision creates it.
        const before = yield* settle(dirs.home, dirs.project, ['devices', 'list'])
        assert.include(before.output, 'no paired device on this installation')

        const joining = yield* startCli({ home: helper.home, project: helper.project, args: ['join', code, '--name', 'laptop'] })
        yield* awaitStatus(help, 'helper laptop is joining', [['notre join', joining]])
        // Read BEFORE the owner answers: the joiner must show the code its own handshake fixed while the owner is still
        // deciding, otherwise comparing the two screens protects nothing (the core of a stranger's one-liner).
        yield* awaitStatus(joining, 'match code', [['notre get-help', help]])
        const helperCode = /match code ([0-9A-Z]{4}-[0-9A-Z]{4})/u.exec(yield* joining.stderr)?.[1] ?? ''
        assert.match(helperCode, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/u, 'the joiner printed its match code before the owner answered')
        // The owner has a code to compare but has not compared it: still no device to reach anything.
        const pending = yield* settle(dirs.home, dirs.project, ['devices', 'list'])
        assert.include(pending.output, 'no paired device on this installation', 'unapproved: the code admitted nothing')

        const hostScreen = yield* help.stderr
        const shown = /shows code ([0-9A-Z]{4}-[0-9A-Z]{4})/u.exec(hostScreen)?.[1] ?? ''
        assert.match(shown, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/u)
        assert.strictEqual(helperCode, shown, 'both screens show the same code before the owner decides')
        yield* help.send('y')
        yield* awaitStatus(help, 'session live')
        const joined = yield* joining.nextLine.pipe(Effect.timeout(Duration.seconds(20)))
        assert.match(joined, /\tdevice dev_/u)
        // Both screens show one code: the host compared its own with the helper's before answering.
        yield* awaitStatus(joining, shown)
        // The credential never reaches a terminal on either side.
        const helperScreen = yield* joining.stderr
        assert.notInclude(`${helperScreen}${joined}`, 'mrt_')
        yield* joining.stop

        const listed = yield* settle(dirs.home, dirs.project, ['devices', 'list'])
        assert.include(listed.stdout, '  name      laptop\n')
        assert.include(listed.stdout, ' · ✓ confirmed')
        yield* help.send('q')
        yield* awaitStatus(help, 'session ended; audit written to')
        yield* help.stop
        const after = yield* settle(dirs.home, dirs.project, ['devices', 'list', '--all'])
        assert.include(after.stdout, ' · revoked ')
      }),
    // Two installations boot a runtime each (config writes and the commands), a relay, a door and a decision.
    120_000,
  )
})

/**
 * The whole command against a loopback relay, with a real paired helper: what the debt row AS1 asked for. The host runs
 * `notre get-help --yes`, the helper pairs from the printed link, both sides show one match code, and the helper makes real
 * calls through the encrypted transport — never a shortcut through the session object.
 */
describe('notre get-help over a relay: one session, end to end', () => {
  live(
    'a terminal that closes before the match code is compared admits nothing and revokes the device',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const relay = yield* serveRelay({})
        yield* installRelay(dirs, relay)
        const help = yield* startCli({ home: dirs.home, project: dirs.project, args: ['get-help', '--yes', '--scope', 'read'] })
        const { credentials } = yield* join(yield* help.nextLine, 'helper laptop')
        // The host has read the code off its own screen; its terminal closes instead of answering.
        yield* awaitStatus(help, credentials.sas)
        yield* help.closeInput
        yield* awaitStatus(help, 'nothing ran')
        yield* awaitStatus(help, 'session ended; audit written to')
        const screen = yield* help.stderr
        assert.notInclude(screen, 'session live', 'a closed terminal never admits the helper')
        yield* help.stop
        const listed = yield* settle(dirs.home, dirs.project, ['devices', 'list', '--all'])
        assert.include(listed.stdout, 'helper laptop')
        assert.include(listed.stdout, ' · revoked ')
      }),
    40_000,
  )

  live(
    'a terminal that closes while the session is live stops it like q and revokes the helper',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('hello.txt', 'hello world\n')
        const relay = yield* serveRelay({})
        yield* installRelay(dirs, relay)
        const help = yield* startCli({ home: dirs.home, project: dirs.project, args: ['get-help', '--yes', '--scope', 'read'] })
        const { credentials } = yield* join(yield* help.nextLine, 'helper laptop')
        yield* awaitStatus(help, credentials.sas)
        yield* help.send('y')
        yield* awaitStatus(help, 'session live')
        // Ctrl-D, not Enter: the host has no more answers to give, and the session must end on its own.
        yield* help.closeInput
        yield* awaitStatus(help, 'session ended; audit written to')
        const screen = yield* help.stderr
        assert.include(screen, 'the terminal closed', 'the host is told why the session ended')
        yield* help.stop
        const listed = yield* settle(dirs.home, dirs.project, ['devices', 'list', '--all'])
        assert.include(listed.stdout, ' · revoked ')
      }),
    // Boots the CLI runtime twice (the config writes and the session), a relay, and a pairing handshake.
    60_000,
  )

  live(
    'pairs, compares the code, logs the helper’s read without asking, waits for y on its write, then q revokes it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* dirs.write('hello.txt', 'hello world\n')
        const relay = yield* serveRelay({})
        yield* installRelay(dirs, relay)
        const help = yield* startCli({ home: dirs.home, project: dirs.project, args: ['get-help', '--yes', '--scope', 'files'] })
        const linkLine = yield* help.nextLine
        yield* awaitStatus(help, 'relay connected')
        const { link, credentials } = yield* join(linkLine, 'laptop').pipe(Effect.timeout(Duration.seconds(20)))

        // The host compares the code both screens show, then admits the device.
        yield* awaitStatus(help, credentials.sas)
        yield* help.send('y')
        yield* awaitStatus(help, 'session live')
        const helper = yield* clientOf(credentials).pipe(Effect.timeout(Duration.seconds(20)))

        // A read runs at once, is logged on the host's screen, and is never turned into a prompt.
        const read = yield* helper.invoke(fsRead, { path: 'hello.txt' }).pipe(Effect.timeout(Duration.seconds(20)))
        assert.include(read.content, 'hello world')
        yield* awaitStatus(help, 'read       fs.read')
        const afterRead = yield* help.stderr
        assert.notInclude(afterRead, '? fs.read', 'a read never asks the host')
        const auditName = (yield* fs.readDirectory(dirs.project)).find(name => name.startsWith('notre-get-help-') && name.endsWith('.log'))
        assert.isDefined(auditName, 'the session wrote its audit file')
        const auditPath = path.join(dirs.project, auditName ?? '')
        assert.include(yield* fs.readFileString(auditPath), '"operation":"fs.read","verdict":"read"')

        // A change parks until the host answers, and nothing runs before it does.
        const target = path.join(dirs.project, 'from-helper.txt')
        const call = yield* Effect.forkChild(helper.invoke(fsWrite, { path: 'from-helper.txt', content: 'written by the helper\n' }))
        yield* awaitStatus(help, '? fs.write (path=from-helper.txt)')
        assert.isFalse(yield* fs.exists(target), 'nothing ran before the host answered')
        yield* help.send('y')
        assert.isTrue((yield* Fiber.join(call).pipe(Effect.timeout(Duration.seconds(20)))).created)
        assert.strictEqual(yield* fs.readFileString(target), 'written by the helper\n')
        yield* awaitStatus(help, 'approved   fs.write')
        assert.include(yield* fs.readFileString(auditPath), '"operation":"fs.write","verdict":"approved"')

        // `q` stops the session and revokes the device.
        yield* help.send('q')
        yield* awaitStatus(help, 'session ended; audit written to')
        yield* help.stop
        const listed = yield* settle(dirs.home, dirs.project, ['devices', 'list', '--all'])
        assert.include(listed.stdout, '  name      laptop\n')
        assert.include(listed.stdout, ' · revoked ')

        // The installation comes back through `notre serve` (it serves the relay built-in, and needs a server token to
        // start), so the helper's next connection is refused by the device row instead of being left hanging.
        const configFile = path.join(dirs.home, 'config.json')
        const config = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(yield* fs.readFileString(configFile))
        yield* fs.writeFileString(
          configFile,
          JSON.stringify({ ...config, server: { tokens: [{ token: 'secret:HELP', participant: { id: 'owner', kind: 'human' } }] } }),
        )
        const serve = yield* startCli({
          home: dirs.home,
          project: dirs.project,
          args: ['serve', '--port', '0'],
          env: { NOTRECODE_SECRET_HELP: 'relay-host-token' },
        })
        assert.match(yield* serve.nextLine.pipe(Effect.timeout(Duration.seconds(30))), /^http:\/\//u)
        const refused = yield* Effect.flip(clientOf(credentials)).pipe(Effect.timeout(Duration.seconds(30)))
        assert.strictEqual(refused._tag, 'Unauthenticated')
        assert.include(refused._tag === 'Unauthenticated' ? refused.reason : '', 'revoked')
        yield* serve.stop

        // Golden rule 9: the recorded sample, refreshed with NOTRECODE_SCREENSHOTS=1.
        const screen = (yield* help.stderr)
          .split('\n')
          .flatMap(line => (line.startsWith('pairing link ready') ? [line, linkLine] : [line]))
          .join('\n')
        // The host's clock is the one thing a recording cannot reproduce: the audit file's name and every timestamp; the
        // helper's did comes from this throwaway pairing, like its match code.
        const undated = (text: string) =>
          text
            .replace(/notre-get-help-\S+\.log/gu, 'notre-get-help-<time>.log')
            .replace(/^\d{2}:\d{2}:\d{2} /gmu, '<time> ')
            .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z/gu, '<time>')
            .replace(/…[0-9A-Za-z]{23}/gu, '…<helper-did>')
        yield* recordOutput({
          directory: path.resolve(import.meta.dirname, '..', 'artifacts'),
          name: 'get-help',
          command:
            'notre get-help --yes --scope files (one session over a loopback relay: print the pairing link, compare the helper’s match code, log its read without asking, approve its write, stop with q)',
          text: undated(`${screen}\n$ notre devices list --all\n${listed.stdout}`),
          replace: [
            [dirs.root, '<tmp>'],
            [relay.wsUrl, 'wss://relay.example.com'],
            [encodeURIComponent(relay.wsUrl), encodeURIComponent('wss://relay.example.com')],
            // The one-time pairing secret (and the pairing it belongs to) never lands in a committed artifact.
            [link.secret, '<redacted>'],
            [link.pairing, '<pairing>'],
            [link.rendezvous, '<rendezvous>'],
            // This installation's did is a real public key, but a fresh home mints a new one: the sample names its slot.
            [encodeURIComponent(link.installation), '<installation>'],
            // The match code belongs to one throwaway handshake: the sample shows where it goes, not a live code.
            [credentials.sas, '<code>'],
            [credentials.deviceId, 'dev_<id>'],
          ],
        })
      }),
    // The whole session: two config writes, a relay, a pairing handshake, a read, a parked write, a stop, then `notre serve`
    // bringing the installation back for the refused reconnection.
    90_000,
  )
})
