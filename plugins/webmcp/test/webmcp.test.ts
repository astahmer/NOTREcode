import { assert, describe, it } from '@effect/vitest'
import { layoutActions } from '@notrecode/docklayout/actions'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Host } from '@notrecode/host'
import { contribute } from '@notrecode/kernel/contribution'
import { OperationDenied } from '@notrecode/kernel/errors'
import { CallerSession, type CallerSessionShape, CurrentInvocation } from '@notrecode/kernel/invocation'
import { makeKernel as makeBareKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type ToolDescriptor, toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { ToolSurfaces } from '@notrecode/mcp'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { human } from '@notrecode/kernel-test/invocation'
import { Effect, FileSystem, Fiber, Layer, Option, Path, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { type ModelContextTool, WebMcpBridge } from '../src/bridge.ts'
import {
  defaultOrigins,
  type PageTool,
  pageAction,
  pageCallOp,
  pageToolsOp,
  webmcpOffers,
  webmcpPage,
  webmcpPairings,
  webmcpTab,
  WebMcpOptions,
} from '../src/contracts.ts'
import { originAllowed } from '../src/origins.ts'
import { makeWebMcpPlugin, settingsSection } from '../src/plugin.ts'
import { Devtools } from '../src/devtools.ts'
import { servedOriginPatterns } from '../src/served.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const { describeFailure, operationTool, pageTool } = WebMcpBridge

/** The plugin serves its `ui/` folder: its setup takes the platform's Path and FileSystem. */
const makeKernel = (plugins: Parameters<typeof makeBareKernel>[0]) =>
  makeBareKernel(plugins).pipe(Effect.provide(Layer.mergeAll(Path.layer, FileSystem.layerNoop({}))))

const loopback = ['http://localhost:*', 'http://127.0.0.1:*', 'http://[::1]:*']

describe('origins', () => {
  it('matches exact origins and any port of a `:*` pattern, nothing else', () => {
    assert.isTrue(originAllowed({ origin: 'http://127.0.0.1:5173', patterns: loopback }))
    assert.isTrue(originAllowed({ origin: 'http://[::1]:8080', patterns: loopback }))
    assert.isTrue(originAllowed({ origin: 'http://localhost', patterns: loopback }), 'the default port is a port')
    assert.isFalse(originAllowed({ origin: 'https://127.0.0.1:5173', patterns: loopback }), 'another scheme')
    assert.isFalse(originAllowed({ origin: 'http://127.0.0.1.evil.test:5173', patterns: loopback }), 'a longer host')
    assert.isFalse(originAllowed({ origin: 'http://192.168.1.10:3080', patterns: loopback }), 'a LAN origin needs an opt-in unless this installation serves it')
    assert.isTrue(originAllowed({ origin: 'http://192.168.1.10:3080', patterns: [...loopback, 'http://192.168.1.10:3080'] }))
    assert.isFalse(originAllowed({ origin: 'null', patterns: loopback }), 'an opaque origin')
  })
})

describe('served origins', () => {
  const lan = { address: '192.168.1.10', family: 'IPv4', internal: false } as const
  const tailscale = { address: '100.101.102.103', family: 'IPv4', internal: false } as const
  const loop = { address: '127.0.0.1', family: 'IPv4', internal: true } as const

  it('names the transport’s own address, whatever a `notre serve` page is served from', () => {
    assert.deepStrictEqual(servedOriginPatterns({ host: '192.168.1.10', port: 7340, publicUrl: undefined, addresses: [lan] }), ['http://192.168.1.10:7340'])
    assert.deepStrictEqual(servedOriginPatterns({ host: '127.0.0.1', port: 7340, publicUrl: undefined, addresses: [] }), ['http://127.0.0.1:7340'])
    assert.deepStrictEqual(servedOriginPatterns({ host: '::1', port: 7340, publicUrl: undefined, addresses: [] }), ['http://[::1]:7340'])
  })

  it('names every LAN address a wildcard bind is reachable at, and skips internal interfaces', () => {
    const patterns = servedOriginPatterns({ host: '0.0.0.0', port: 7340, publicUrl: undefined, addresses: [lan, loop, tailscale] })
    assert.deepStrictEqual(patterns, ['http://192.168.1.10:7340', 'http://100.101.102.103:7340'])
    assert.deepStrictEqual(servedOriginPatterns({ host: '::', port: 7340, publicUrl: undefined, addresses: [lan] }), ['http://192.168.1.10:7340'])
  })

  it('adds the federation public URL, and nothing when the port is picked at runtime', () => {
    assert.deepStrictEqual(servedOriginPatterns({ host: '0.0.0.0', port: 7340, publicUrl: 'https://notre.example.com', addresses: [lan] }), [
      'http://192.168.1.10:7340',
      'https://notre.example.com',
    ])
    assert.deepStrictEqual(
      servedOriginPatterns({ host: '127.0.0.1', port: 0, publicUrl: undefined, addresses: [lan] }),
      [],
      'server.port 0 means the bound port is not knowable here: no origin rather than a wrong one',
    )
    assert.deepStrictEqual(
      servedOriginPatterns({ host: '127.0.0.1', port: 7340, publicUrl: 'relays://abc', addresses: [] }),
      ['http://127.0.0.1:7340'],
      'a relay URL is no page origin',
    )
    assert.deepStrictEqual(servedOriginPatterns({ host: 'http://bad:1', port: 7340, publicUrl: undefined, addresses: [] }), [])
  })
})

/** A stand-in for the config plugin's `config.resolve`: the real contract, values from a map, so no storage boots. */
const configFixture = (values: Readonly<Record<string, Schema.Json>>) =>
  definePlugin({
    id: 'config-fixture',
    version: '0.0.0',
    operations: [configResolve],
    setup: Effect.succeed([
      contribute(configResolve).impl({
        name: 'fixture',
        run: input =>
          Effect.succeed({
            key: input.key,
            value: values[input.key] ?? null,
            source: values[input.key] === undefined ? ('default' as const) : ('installation' as const),
            apply: 'reconnect' as const,
            threadScoped: false,
          }),
      }),
    ]),
  })

/** The `tools.exposed` operation the plugin's exposure finalizes: an empty seam here, its entries alone matter. */
const exposedFixture = definePlugin({
  id: 'tools-exposed',
  version: '0.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'fixture', run: () => Effect.succeed([]) })]),
})

describe('webmcp.page', () => {
  it.effect('allows loopback by default and names the setting that opts another origin in', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([makeWebMcpPlugin()])
      const local = yield* kernel.invoke(webmcpPage, { origin: 'http://127.0.0.1:5173' })
      assert.deepStrictEqual(local, {
        allowed: true,
        reason: '',
        operations: true,
        pageActions: true,
        reads: false,
        surface: {},
        origins: defaultOrigins,
        autoPair: true,
        strip: 'folded',
      })
      const lan = yield* kernel.invoke(webmcpPage, { origin: 'http://192.168.1.10:3080' })
      assert.isFalse(lan.allowed)
      assert.include(lan.reason, 'webmcp.origins')
      assert.deepStrictEqual(lan.origins, defaultOrigins)
    }).pipe(Effect.scoped),
  )

  it.effect('follows its configuration', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([makeWebMcpPlugin({ origins: ['https://notre.example.com'], operations: false, surface: { mode: 'progressive' } })])
      assert.isFalse((yield* kernel.invoke(webmcpPage, { origin: 'http://127.0.0.1:5173' })).allowed, 'the list replaces the loopback default')
      const hosted = yield* kernel.invoke(webmcpPage, { origin: 'https://notre.example.com' })
      assert.deepStrictEqual(hosted, {
        allowed: true,
        reason: '',
        operations: false,
        pageActions: true,
        reads: false,
        surface: { mode: 'progressive' },
        origins: ['https://notre.example.com'],
        autoPair: false,
        strip: 'folded',
      })
    }).pipe(Effect.scoped),
  )

  it.effect('allows an origin this installation serves, without webmcp.origins', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([makeWebMcpPlugin(), configFixture({ 'server.host': '192.168.1.10', 'server.port': 7340 })])
      const own = yield* kernel.invoke(webmcpPage, { origin: 'http://192.168.1.10:7340' })
      assert.isTrue(own.allowed, 'the installation serves this address, so its pages are ours')
      assert.isTrue(own.origins.includes('http://192.168.1.10:7340'), `served origins: ${own.origins.join(', ')}`)
      assert.isFalse((yield* kernel.invoke(webmcpPage, { origin: 'http://192.168.1.99:7340' })).allowed, 'another machine’s LAN address is foreign')
      assert.isFalse((yield* kernel.invoke(webmcpPage, { origin: 'http://192.168.1.10:9999' })).allowed, 'another port is not served here')
    }).pipe(Effect.scoped),
  )

  it.effect('allows every LAN address of a wildcard bind, from the interfaces the host reports', () =>
    Effect.gen(function* () {
      const base = yield* Host
      const addresses = [
        { address: '127.0.0.1', family: 'IPv4' as const, internal: true },
        { address: '192.168.1.10', family: 'IPv4' as const, internal: false },
        { address: '10.8.0.2', family: 'IPv4' as const, internal: false },
      ]
      const kernel = yield* makeKernel([makeWebMcpPlugin(), configFixture({ 'server.host': '0.0.0.0', 'server.port': 3080 })]).pipe(
        Effect.provideService(Host, { ...base, networkAddresses: Effect.succeed(addresses) }),
      )
      for (const origin of ['http://192.168.1.10:3080', 'http://10.8.0.2:3080']) assert.isTrue((yield* kernel.invoke(webmcpPage, { origin })).allowed, origin)
      assert.isFalse((yield* kernel.invoke(webmcpPage, { origin: 'http://192.168.1.99:3080' })).allowed, 'a LAN address this machine does not hold')
    }).pipe(Effect.scoped),
  )

  it.effect('lets webmcp.origins replace the served list too', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([
        makeWebMcpPlugin({ origins: ['https://notre.example.com'] }),
        configFixture({ 'server.host': '192.168.1.10', 'server.port': 7340 }),
      ])
      assert.isFalse((yield* kernel.invoke(webmcpPage, { origin: 'http://192.168.1.10:7340' })).allowed, 'an explicit list is the whole list')
    }).pipe(Effect.scoped),
  )

  it('refuses an origin pattern that is not one, where the built-in decodes its config', () => {
    assert.isFalse(Schema.is(WebMcpOptions)({ origins: ['javascript:alert(1)'] }), 'a malformed pattern fails the config instead of matching nothing')
    assert.isFalse(Schema.is(WebMcpOptions)({ origins: ['http://a.test/path'] }), 'a path is not an origin')
    assert.isTrue(Schema.is(WebMcpOptions)({ origins: ['http://[::1]:*', 'https://notre.example.com'] }))
  })
})

const descriptor = (overrides: Partial<ToolDescriptor>): ToolDescriptor => ({
  operation: 'threads.archive',
  kind: 'mutation',
  description: 'Archive a thread. Runs only when the user asked.',
  readOnly: false,
  destructive: false,
  inputSchema: { type: 'object', properties: { threadId: { type: 'string' } } },
  outputSchema: {},
  ...overrides,
})

const noKernel = { invoke: () => Effect.die('not called') }

describe('unpaired automation refusals', () => {
  it.effect('takes only an exact pairing id: a DevTools endpoint or a tab selector is not an input', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([makeWebMcpPlugin()])
      const listed = yield* Effect.flip(kernel.invokeEncoded(pageToolsOp.id, { devtools: 'https://elsewhere.invalid', page: 'Notrecode' }))
      assert.include(JSON.stringify(listed), 'pairing')
      const called = yield* Effect.flip(kernel.invokeEncoded(pageCallOp.id, { tool: 'page.state', page: 'Notrecode' }))
      assert.include(JSON.stringify(called), 'pairing')
    }).pipe(Effect.scoped),
  )

  it('does not treat a native callback as an authenticated caller of a page action or an operation', async () => {
    const kernel = { invoke: () => Effect.succeed({ ran: true }) }
    const forbidden = operationTool({ tool: descriptor({ operation: 'tools.call' }), kernel })
    const registered = new Map<string, ModelContextTool>()
    const registry = WebMcpBridge.makeRegistry({ registerTool: tool => registered.set(tool.name, tool) })
    await Effect.runPromise(registry.sync([forbidden, WebMcpBridge.stateTool(() => ({ visible: true }))]))
    assert.isTrue((await registered.get('tools.call')?.execute({ operation: 'secrets.list' }))?.isError)
    assert.isTrue((await registered.get('page.state')?.execute({}))?.isError)
  })
})

describe('current WebMCP authority', () => {
  /** The kernel's own declaration: an operation that decides a parked gate carries `approval: true`. */
  const decisionFixture = definePlugin({
    id: 'webmcp-decision-fixture',
    version: '1.0.0',
    operations: [defineOperation({ id: 'runs.approve', kind: 'mutation', approval: true, input: Schema.Struct({}), output: Schema.Struct({}) })],
    setup: Effect.succeed([]),
  })
  const owner = { id: 'owner', kind: 'human' } as const
  const exact = new Set([webmcpTab.id, webmcpOffers.id, pageToolsOp.id, pageCallOp.id, 'tools.call', 'runs.approve', 'reviews.accept'])
  /** One browser connection: the shape only matters for identity, never for authority. */
  type Connection = { readonly pairedAt: number }
  const source = {}
  const authority = (
    options: { readonly participant?: { readonly id: string; readonly kind: 'human' }; readonly grant?: ReadonlySet<string>; readonly owner?: boolean } = {},
  ) => ({
    participant: options.participant ?? owner,
    scope: {},
    owner: options.owner ?? true,
    grant: options.grant ?? exact,
  })
  const credential = (read: () => ReturnType<typeof authority>, connection?: Connection): CallerSessionShape => ({
    source,
    connection,
    check: operation =>
      Effect.suspend(() => {
        const live = read()
        return live.grant.has(operation)
          ? Effect.succeed(live)
          : Effect.fail(new OperationDenied({ operationId: operation, by: 'transport', reason: 'outside the current credential ceiling' }))
      }),
  })
  const withSession = (session: CallerSessionShape, effect: Effect.Effect<unknown, unknown>) =>
    effect.pipe(Effect.provideService(CallerSession, session), Effect.provideService(CurrentInvocation, human(owner.id, { correlationId: 'test' })))

  it.effect('rejects a narrower caller, indirect forbidden targets, synthetic approvals, and target substitution', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([makeWebMcpPlugin(), decisionFixture])
      const browser = credential(() => authority(), { pairedAt: 0 })
      const good = credential(() => authority())
      const low = credential(() => authority({ grant: new Set([pageCallOp.id, pageToolsOp.id]) }))
      const opened = yield* kernel
        .invoke(webmcpTab, { _tag: 'Open', origin: 'http://127.0.0.1' })
        .pipe(Effect.provideService(CallerSession, browser), Effect.provideService(CurrentInvocation, human(owner.id, { correlationId: 'test' })))
      if (opened._tag !== 'Opened') return yield* Effect.die('fixture failed to pair')
      const pairing = opened.pairing
      const refused = (session: CallerSessionShape, tool: string, input = {}, id = pairing) =>
        Effect.flip(withSession(session, kernel.invoke(pageCallOp, { tool, input, pairing: id })))
      assert.include(JSON.stringify(yield* refused(low, 'page.state')), 'credential ceiling')
      assert.include(JSON.stringify(yield* refused(good, 'tools.call', { operation: 'secrets.get', input: {} })), 'grant the requested operation')
      assert.include(JSON.stringify(yield* refused(good, 'tools.call', { operation: 'page.call' })), 'indirectly')
      // A decision is refused whether the kernel declares it or the channel names it, and `confirm: true` never answers one.
      for (const tool of [
        'page.approval.approve',
        'page.approval.reject',
        'page.reviews.accept',
        'runs.approve',
        'runs.reject',
        'reviews.reject',
        'reviews.requestChanges',
        'questions.answer',
      ])
        assert.include(JSON.stringify(yield* refused(good, tool, { confirm: true })), 'A person must decide')
      assert.include(JSON.stringify(yield* refused(good, 'page.state', {}, WallClock.randomId())), 'pairing')
      const substitute = yield* Effect.flip(
        withSession(
          credential(() => authority(), { pairedAt: 0 }),
          Stream.runHead(kernel.stream(webmcpOffers, { pairing })),
        ),
      )
      assert.include(JSON.stringify(substitute), 'different browser connection')
    }).pipe(Effect.scoped),
  )

  it.effect('pairs on load by default, only for the owner’s loopback tab on a loopback bind', () =>
    Effect.gen(function* () {
      const withPage = new Set([...exact, webmcpPage.id])
      const open = (options: { readonly kernel: Effect.Success<ReturnType<typeof makeKernel>>; readonly origin: string; readonly owner?: boolean }) =>
        options.kernel.invoke(webmcpTab, { _tag: 'Open', origin: options.origin, auto: true }).pipe(
          Effect.provideService(
            CallerSession,
            credential(() => authority({ grant: withPage, owner: options.owner ?? true }), { pairedAt: 0 }),
          ),
          Effect.provideService(CurrentInvocation, human(owner.id, { correlationId: 'test' })),
        )
      const turnedOff = yield* makeKernel([makeWebMcpPlugin({ autoPair: false })])
      assert.include(JSON.stringify(yield* Effect.flip(open({ kernel: turnedOff, origin: 'http://127.0.0.1:7340' }))), 'webmcp.autoPair')
      const lanBind = yield* makeKernel([makeWebMcpPlugin(), configFixture({ 'server.host': '0.0.0.0', 'server.port': 7340 })])
      const lanAccess = yield* withSession(
        credential(() => authority({ grant: withPage }), { pairedAt: 0 }),
        lanBind.invoke(webmcpPage, { origin: 'http://127.0.0.1:7340' }),
      )
      assert.deepInclude(lanAccess, { autoPair: false }, 'a server other machines reach never pairs on its own')
      assert.include(JSON.stringify(yield* Effect.flip(open({ kernel: lanBind, origin: 'http://127.0.0.1:7340' }))), 'loopback')
      const on = yield* makeKernel([
        makeWebMcpPlugin({ origins: ['http://127.0.0.1:*', 'http://192.168.1.10:7340'] }),
        configFixture({ 'server.host': '127.0.0.1', 'server.port': 7340 }),
      ])
      const access = yield* withSession(
        credential(() => authority({ grant: withPage }), { pairedAt: 0 }),
        on.invoke(webmcpPage, { origin: 'http://127.0.0.1:7340' }),
      )
      assert.deepInclude(access, { autoPair: true, strip: 'folded' })
      assert.include(
        JSON.stringify(yield* Effect.flip(open({ kernel: on, origin: 'http://192.168.1.10:7340' }))),
        'loopback',
        'an allowed LAN origin still clicks',
      )
      assert.include(
        JSON.stringify(yield* Effect.flip(open({ kernel: on, origin: 'http://127.0.0.1:7340', owner: false }))),
        'owner',
        'another person still clicks',
      )
      const opened = yield* open({ kernel: on, origin: 'http://127.0.0.1:7340' })
      assert.strictEqual(opened._tag, 'Opened')
    }).pipe(Effect.scoped),
  )

  it.effect('webmcp.pairings lists only the caller’s own tabs, and an omitted pairing resolves to the only one', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([makeWebMcpPlugin()])
      const withListing = new Set([...exact, webmcpPairings.id])
      const guest = { id: 'guest', kind: 'human' } as const
      const ownerTab = credential(() => authority({ grant: withListing }), { pairedAt: 0 })
      const guestTab = credential(() => authority({ grant: withListing, participant: guest, owner: false }), { pairedAt: 1 })
      const ownerCli = credential(() => authority({ grant: withListing }))
      const guestCli = credential(() => authority({ grant: withListing, participant: guest, owner: false }))
      const as = <A, E>(session: CallerSessionShape, who: { readonly id: string }, effect: Effect.Effect<A, E, never>) =>
        effect.pipe(Effect.provideService(CallerSession, session), Effect.provideService(CurrentInvocation, human(who.id, { correlationId: 'test' })))
      const open = (session: CallerSessionShape, who: { readonly id: string }) =>
        as(session, who, kernel.invoke(webmcpTab, { _tag: 'Open', origin: 'http://127.0.0.1:7340' }))
      const first = yield* open(ownerTab, owner)
      yield* open(guestTab, guest)
      if (first._tag !== 'Opened') return yield* Effect.die('fixture failed to pair')
      const listed = yield* as(ownerCli, owner, kernel.invoke(webmcpPairings, {}))
      assert.deepStrictEqual(
        listed.pairings.map(pairing => ({ id: pairing.id, origin: pairing.origin, participant: pairing.participant, auto: pairing.auto })),
        [{ id: first.pairing, origin: 'http://127.0.0.1:7340', participant: owner.id, auto: false }],
        'the guest’s tab is never listed to the owner',
      )
      assert.strictEqual((yield* as(guestCli, guest, kernel.invoke(webmcpPairings, {}))).pairings.length, 1)
      // No pairing named: the owner's only tab answers.
      const call = yield* as(ownerCli, owner, kernel.invoke(pageCallOp, { tool: 'page.state' })).pipe(Effect.forkScoped)
      const offered = yield* as(ownerTab, owner, Stream.runHead(kernel.stream(webmcpOffers, { pairing: first.pairing })))
      assert.isTrue(Option.isSome(offered), 'the call reached the owner’s only tab')
      yield* Fiber.interrupt(call)
      // A second owner tab: omitting the pairing is ambiguous, and the refusal names both and the list command.
      const second = yield* open(
        credential(() => authority({ grant: withListing }), { pairedAt: 2 }),
        owner,
      )
      if (second._tag !== 'Opened') return yield* Effect.die('fixture failed to pair')
      const ambiguous = JSON.stringify(yield* Effect.flip(as(ownerCli, owner, kernel.invoke(pageToolsOp, {}))))
      assert.include(ambiguous, first.pairing)
      assert.include(ambiguous, second.pairing)
      assert.include(ambiguous, 'notre webmcp pairings')
    }).pipe(Effect.scoped),
  )

  it.effect('rechecks caller ceiling at claim after discovery and expires the exact tab lease', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([makeWebMcpPlugin()])
      const session = (connection: Connection) => credential(() => authority(), connection)
      const connection = { pairedAt: 0 }
      const browser = session(connection)
      let grant: ReadonlySet<string> = exact
      const caller = credential(() => authority({ grant }))
      const tab = (input: typeof webmcpTab.input.Type) =>
        kernel
          .invoke(webmcpTab, input)
          .pipe(Effect.provideService(CallerSession, browser), Effect.provideService(CurrentInvocation, human(owner.id, { correlationId: 'test' })))
      const opened = yield* tab({ _tag: 'Open', origin: 'http://127.0.0.1' })
      if (opened._tag !== 'Opened') return yield* Effect.die('fixture failed to pair')
      const pairing = opened.pairing
      const offer = Effect.flatMap(
        Stream.runHead(kernel.stream(webmcpOffers, { pairing })).pipe(
          Effect.provideService(CallerSession, browser),
          Effect.provideService(CurrentInvocation, human(owner.id, { correlationId: 'test' })),
        ),
        Effect.fromOption,
      )
      const listing = yield* withSession(caller, kernel.invoke(pageToolsOp, { pairing })).pipe(Effect.forkScoped)
      const listed = yield* offer
      yield* tab({ _tag: 'Claim', pairing, ticket: listed.ticket })
      yield* tab({ _tag: 'Finish', pairing, ticket: listed.ticket, result: { _tag: 'Listed', tools: [] } })
      yield* Fiber.join(listing)
      yield* withSession(caller, kernel.invoke(pageCallOp, { pairing, tool: 'page.state' })).pipe(Effect.forkScoped)
      const offered = yield* offer
      grant = new Set([pageToolsOp.id])
      const revoked = yield* Effect.flip(tab({ _tag: 'Claim', pairing, ticket: offered.ticket }))
      assert.include(JSON.stringify(revoked), 'caller session is no longer authorized')
      grant = exact
      yield* TestClock.adjust('5 minutes')
      const expired = yield* Effect.flip(withSession(caller, kernel.invoke(pageCallOp, { pairing, tool: 'page.state' })))
      assert.include(JSON.stringify(expired), 'revoked, expired or from an earlier kernel generation')
    }).pipe(Effect.scoped),
  )

  it.effect('lasts while the paired tab follows its offers, and expires only once nobody follows them', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([makeWebMcpPlugin()])
      const browser = credential(() => authority(), { pairedAt: 0 })
      const caller = credential(() => authority())
      const tab = (input: typeof webmcpTab.input.Type) =>
        kernel
          .invoke(webmcpTab, input)
          .pipe(Effect.provideService(CallerSession, browser), Effect.provideService(CurrentInvocation, human(owner.id, { correlationId: 'test' })))
      const opened = yield* tab({ _tag: 'Open', origin: 'http://127.0.0.1' })
      if (opened._tag !== 'Opened') return yield* Effect.die('fixture failed to pair')
      assert.notProperty(opened, 'expiresAt', 'no end time to count down to')
      const pairing = opened.pairing
      const following = yield* kernel
        .stream(webmcpOffers, { pairing })
        .pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.provideService(CallerSession, browser),
          Effect.provideService(CurrentInvocation, human(owner.id, { correlationId: 'test' })),
          Effect.forkScoped,
        )
      // Twenty minutes, four times the five-minute abandonment: the open follow holds the pairing with no request.
      yield* TestClock.adjust('20 minutes')
      yield* withSession(caller, kernel.invoke(pageCallOp, { pairing, tool: 'page.state' })).pipe(Effect.forkScoped)
      const offered = yield* Fiber.join(following)
      assert.strictEqual(offered.length, 1, 'the pairing still carries calls after twenty idle minutes of following')
      // The tab closed: nobody follows, and the server lets the abandoned pairing go.
      yield* TestClock.adjust('5 minutes')
      const abandoned = yield* Effect.flip(withSession(caller, kernel.invoke(pageCallOp, { pairing, tool: 'page.state' })))
      assert.include(JSON.stringify(abandoned), 'revoked, expired or from an earlier kernel generation')
    }).pipe(Effect.scoped),
  )
})

describe('page reads', () => {
  /** A page tool as the tab would report it: a read (or a wait) on what the page shows. */
  const listed = (name: string): PageTool => ({ name, description: name, readOnly: true, consequential: false })

  it.effect('are listed and called only when the installation opted in, and are refused otherwise', () =>
    Effect.gen(function* () {
      const owner = { id: 'owner', kind: 'human' } as const
      const exact = new Set([webmcpTab.id, webmcpOffers.id, pageToolsOp.id, pageCallOp.id, 'tools.call'])
      const authority = { participant: owner, scope: {}, owner: true, grant: exact }
      /** One transport: the tab and the caller must come from the same authenticated connection source. */
      const source = {}
      const credential = (connection?: { readonly pairedAt: number }): CallerSessionShape => ({
        source,
        connection,
        check: operation =>
          exact.has(operation)
            ? Effect.succeed(authority)
            : Effect.fail(new OperationDenied({ operationId: operation, by: 'transport', reason: 'outside the current credential ceiling' })),
      })
      const connection = { pairedAt: 0 }
      const browser = credential(connection)
      const asTab = <A, E>(effect: Effect.Effect<A, E>) =>
        effect.pipe(Effect.provideService(CallerSession, browser), Effect.provideService(CurrentInvocation, human(owner.id, { correlationId: 'test' })))
      type Kernel = Effect.Success<ReturnType<typeof makeKernel>>
      const paired = (kernel: Kernel) => asTab(kernel.invoke(webmcpTab, { _tag: 'Open', origin: 'http://127.0.0.1' }))
      /** The tab's answer to a list or a call: what a browser would send back. */
      const answerOnce = (kernel: Kernel, pairing: string, result: Extract<typeof webmcpTab.input.Type, { _tag: 'Finish' }>['result']) =>
        Effect.gen(function* () {
          const offered = yield* Effect.flatMap(asTab(Stream.runHead(kernel.stream(webmcpOffers, { pairing }))), Effect.fromOption)
          yield* asTab(kernel.invoke(webmcpTab, { _tag: 'Claim', pairing, ticket: offered.ticket }))
          yield* asTab(kernel.invoke(webmcpTab, { _tag: 'Finish', pairing, ticket: offered.ticket, result }))
        })
      const caller = credential()
      const listing = (kernel: Kernel, pairing: string, tools: ReadonlyArray<PageTool>) =>
        Effect.gen(function* () {
          const pending = yield* kernel
            .invoke(pageToolsOp, { pairing })
            .pipe(
              Effect.provideService(CallerSession, caller),
              Effect.provideService(CurrentInvocation, human(owner.id, { correlationId: 'test' })),
              Effect.forkScoped,
            )
          yield* answerOnce(kernel, pairing, { _tag: 'Listed', tools })

          return (yield* Fiber.join(pending)).tools.map(tool => tool.name)
        })
      const names = ['page.visibleErrors', 'page.accessibilitySnapshot', 'page.wait']

      const off = yield* makeKernel([makeWebMcpPlugin({ reads: false })])
      const offOpen = yield* paired(off)
      if (offOpen._tag !== 'Opened') return yield* Effect.die('fixture failed to pair')
      const withoutReads = yield* listing(off, offOpen.pairing, names.map(listed))
      assert.notInclude(withoutReads, 'page.visibleErrors', 'reads are opt-in: off unless the installation enables them')
      const refused = yield* Effect.flip(
        off
          .invoke(pageCallOp, { pairing: offOpen.pairing, tool: 'page.visibleErrors' })
          .pipe(Effect.provideService(CallerSession, caller), Effect.provideService(CurrentInvocation, human(owner.id, { correlationId: 'test' }))),
      )
      assert.include(JSON.stringify(refused), 'reads')

      const on = yield* makeKernel([makeWebMcpPlugin({ reads: true, pageActions: false })])
      const onOpen = yield* paired(on)
      if (onOpen._tag !== 'Opened') return yield* Effect.die('fixture failed to pair')
      const withReads = yield* listing(on, onOpen.pairing, names.map(listed))
      for (const name of names) assert.include(withReads, name, name + ' is a tool once reads are on')
      const pendingRead = yield* on
        .invoke(pageCallOp, { pairing: onOpen.pairing, tool: 'page.visibleErrors' })
        .pipe(
          Effect.provideService(CallerSession, caller),
          Effect.provideService(CurrentInvocation, human(owner.id, { correlationId: 'test' })),
          Effect.forkScoped,
        )
      yield* answerOnce(on, onOpen.pairing, { _tag: 'Called', text: 'ok' })
      assert.strictEqual((yield* Fiber.join(pendingRead)).text, 'ok')
    }).pipe(Effect.scoped),
  )
})

describe('exposure', () => {
  it.effect('declares the page channel exactly once, for every channel: agents, MCP, the generated CLI and the palette', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([makeWebMcpPlugin(), exposedFixture])
      const exposed = yield* kernel.invoke(toolsExposed, {})
      const byOperation = new Map(exposed.flatMap(entry => (entry._tag === 'Tool' ? [[entry.operation, entry] as const] : [])))
      assert.deepInclude(byOperation.get('page.tools'), { operation: 'page.tools', cli: { capabilities: [] } })
      assert.deepInclude(byOperation.get('page.call'), { operation: 'page.call', cli: { positional: ['tool'], capabilities: [] } })
      assert.deepInclude(byOperation.get('webmcp.page'), { operation: 'webmcp.page' })
      assert.isTrue(Schema.is(toolsExposed.output)(exposed))
    }).pipe(Effect.scoped),
  )

  it('the two page operations take one channel and one tool, with a recovery hint on failure', () => {
    assert.strictEqual(pageToolsOp.kind, 'query')
    assert.strictEqual(pageCallOp.kind, 'mutation')
    assert.include(pageCallOp.description, 'Runs only when the user asked')
    assert.include(pageToolsOp.description, 'paired tab')
    const input = Schema.toJsonSchemaDocument(pageCallOp.input).schema
    assert.deepInclude(input, { type: 'object' })
    assert.include(JSON.stringify(input), 'tool')
    assert.include(JSON.stringify(input), 'pairing')
  })
})

describe('operation tools', () => {
  it('keep the operation id, its schema, and say what a destructive call needs', () => {
    const read = operationTool({ tool: descriptor({ operation: 'threads.list', kind: 'query', readOnly: true }), kernel: noKernel })
    assert.strictEqual(read.name, 'threads.list')
    assert.deepStrictEqual(read.annotations, { readOnlyHint: true, untrustedContentHint: true, consequentialHint: false })
    const destructive = operationTool({ tool: descriptor({ operation: 'plugins.remove', destructive: true }), kernel: noKernel })
    assert.include(destructive.description, 'confirmation field')
    assert.isTrue(destructive.annotations?.consequentialHint)
  })

  it('call the kernel with a webmcp correlation id and answer with the output or the failure', () =>
    Effect.gen(function* () {
      const seen: Array<string> = []
      const kernel = {
        invoke: (call: { readonly operation: string; readonly correlationId: string }) => {
          seen.push(call.correlationId)
          return call.operation === 'threads.archive'
            ? Effect.succeed({ archived: true })
            : Effect.fail({ _tag: 'ThreadNotFound', message: 'no thread t9', hint: 'list threads first' })
        },
      }
      const ok = yield* Effect.promise(() => operationTool({ tool: descriptor({}), kernel }).execute({ threadId: 't1' }))
      assert.deepStrictEqual(ok, { content: [{ type: 'text', text: '{\n  "archived": true\n}' }], structuredContent: { archived: true } })
      const failed = yield* Effect.promise(() => operationTool({ tool: descriptor({ operation: 'threads.unarchive' }), kernel }).execute({ threadId: 't9' }))
      assert.deepStrictEqual(failed, { content: [{ type: 'text', text: 'ThreadNotFound: no thread t9: list threads first' }], isError: true })
      assert.match(seen[0] ?? '', /^webmcp:threads\.archive:\d+$/u)
    }).pipe(Effect.runPromise))

  it('tools.call sends the named operation itself, so the server checks its exposure and guards as for a registered tool', () =>
    Effect.gen(function* () {
      const seen: Array<{ readonly operation: string; readonly input: unknown; readonly correlationId: string }> = []
      const kernel = {
        invoke: (call: { readonly operation: string; readonly input: unknown; readonly correlationId: string }) =>
          Effect.sync(() => (seen.push(call), { ran: call.operation })),
      }
      const call = operationTool({ tool: descriptor({ operation: 'tools.call' }), kernel })
      const ran = yield* Effect.promise(() => call.execute({ operation: 'backlog.list', input: { status: 'todo' } }))
      assert.deepStrictEqual(ran.structuredContent, { ran: 'backlog.list' })
      assert.strictEqual(seen[0]?.operation, 'backlog.list')
      assert.deepStrictEqual(seen[0]?.input, { status: 'todo' })
      assert.match(seen[0]?.correlationId ?? '', /^webmcp:backlog\.list:\d+$/u)
      const itself = yield* Effect.promise(() => call.execute({ operation: 'tools.call', input: {} }))
      assert.isTrue(itself.isError)
      const malformed = yield* Effect.promise(() => call.execute({ tool: 'backlog.list' }))
      assert.isTrue(malformed.isError)
      assert.strictEqual(seen.length, 1)
    }).pipe(Effect.runPromise))

  it('the registered set follows the surface: opening another view registers its tools and aborts the signals of the old ones', () =>
    Effect.gen(function* () {
      const registered = new Map<string, AbortSignal>()
      const modelContext = {
        registerTool: (tool: { readonly name: string }, options?: { readonly signal?: AbortSignal }) => {
          const signal = options?.signal ?? new AbortController().signal
          registered.set(tool.name, signal)
          signal.addEventListener('abort', () => registered.delete(tool.name))
          return Promise.resolve()
        },
      }
      const catalog = [
        'tools.search',
        'tools.describe',
        'tools.call',
        'threads.list',
        ...['backlog', 'reviews', 'usage', 'goals'].flatMap(area => ['list', 'get', 'create', 'update', 'search', 'report'].map(verb => `${area}.${verb}`)),
        ...Array.from({ length: 30 }, (_, index) => `extra${index}.run`),
      ].map(operation => descriptor({ operation, description: `${operation}: a capability described at the length real ones are.`.repeat(8) }))
      const registry = WebMcpBridge.makeRegistry(modelContext)
      const toolsFor = (view: ReadonlyArray<string>) =>
        ToolSurfaces.select({ channel: 'webmcp', tools: catalog, view }).tools.map(tool => operationTool({ tool, kernel: noKernel }))
      yield* registry.sync(toolsFor(['backlog']))
      assert.includeMembers([...registered.keys()], ['tools.search', 'tools.call', 'threads.list', 'backlog.update'])
      assert.notInclude([...registered.keys()], 'reviews.list')
      const backlog = registered.get('backlog.list')
      yield* registry.sync(toolsFor(['reviews']))
      assert.isTrue(backlog?.aborted, 'the tool of the closed view was unregistered through its AbortSignal')
      assert.include([...registered.keys()], 'reviews.list')
      assert.notInclude([...registered.keys()], 'backlog.list')
      assert.isBelow(registered.size, catalog.length / 3)
    }).pipe(Effect.runPromise))
})

const byName = <A extends { readonly name: string }>(actions: ReadonlyArray<A>) => new Map(actions.map(action => [action.name, action]))

describe('page actions', () => {
  const open = pageAction({
    name: 'thread.open',
    title: 'Open a thread',
    description: 'Shows a thread.',
    input: Schema.Struct({ threadId: Schema.String }),
    messages: input => [`open ${input.threadId}`],
  })

  it('decode the input before building Messages, and refuse what does not decode', () => {
    assert.deepStrictEqual(open.messages({ threadId: 't1' }), ['open t1'])
    assert.isString(open.messages({ thread: 't1' }))
  })

  it('dispatch through the page and answer with its state; a refused input dispatches nothing', () =>
    Effect.gen(function* () {
      const dispatched: Array<string> = []
      const page = {
        dispatch: (messages: ReadonlyArray<string>) => Effect.sync(() => void dispatched.push(...messages)),
        state: () => ({ open: dispatched.length }),
      }
      const tool = pageTool({ action: open, page })
      assert.strictEqual(tool.name, 'page.thread.open')
      assert.deepStrictEqual(tool.inputSchema, {
        type: 'object',
        properties: { threadId: { type: 'string' } },
        required: ['threadId'],
        additionalProperties: true,
      })
      assert.deepStrictEqual((yield* Effect.promise(() => tool.execute({ threadId: 't1' }))).valueOf(), {
        content: [{ type: 'text', text: '{\n  "open": 1\n}' }],
        structuredContent: { open: 1 },
      })
      const refused = yield* Effect.promise(() => tool.execute({}))
      assert.deepInclude(refused, { isError: true })
      assert.deepStrictEqual(dispatched, ['open t1'])
    }).pipe(Effect.runPromise))

  it('a refused input answers one line naming the tool, not a multi-line schema error', () =>
    Effect.gen(function* () {
      const close = byName(layoutActions).get('layout.close')
      assert.isDefined(close)
      const tool = pageTool({ action: close!, page: { dispatch: () => Effect.void, state: () => ({ layout: 'unchanged' }) } })
      const answer = yield* Effect.promise(() => tool.execute({}))
      const text = answer.content[0]?.text ?? ''
      assert.isTrue(answer.isError)
      assert.notInclude(text, '\n')
      assert.include(text, 'page.layout.close:')
      assert.include(text, 'panel')
    }).pipe(Effect.runPromise))

  it('the layout declares its actions as data, keyboard commands included', () => {
    const byName = new Map(layoutActions.map(action => [action.name, action]))
    assert.deepStrictEqual(byName.get('layout.command')?.messages({ command: 'splitRight' }), [{ _tag: 'Pressed', command: 'splitRight' }])
    assert.include(byName.get('layout.command')?.description ?? '', 'splitRight', 'the description lists the key bindings')
    assert.isString(byName.get('layout.command')?.messages({ command: 'explode' }), 'an unknown command is refused')
    assert.isString(byName.get('layout.close')?.messages({}), 'close needs a panel')
    assert.deepStrictEqual(byName.get('layout.close')?.messages({ panel: 'p1' }), [{ _tag: 'ClosedTab', panel: 'p1' }])
    assert.deepStrictEqual(byName.get('layout.menu')?.messages({ menu: 'tabs:phone' }), [{ _tag: 'ToggledMenu', menu: 'tabs:phone' }])
    assert.deepStrictEqual(byName.get('layout.menu')?.messages({ menu: null }), [{ _tag: 'ToggledMenu', menu: null }])
  })
})

describe('devtools', () => {
  type Listed = Parameters<typeof Devtools.chooseTarget>[0][number]
  const page = (overrides: Partial<Listed>): Listed => ({
    id: '1',
    title: 'Notrecode',
    url: 'http://127.0.0.1:5173/',
    type: 'page',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1',
    ...overrides,
  })

  it('reads a bare port, a scheme-less host and a full endpoint the same way', () => {
    assert.strictEqual(Devtools.base('9222'), 'http://127.0.0.1:9222')
    assert.strictEqual(Devtools.base('127.0.0.1:9222'), 'http://127.0.0.1:9222')
    assert.strictEqual(Devtools.base('http://127.0.0.1:9222/'), 'http://127.0.0.1:9222')
    assert.strictEqual(Devtools.base('ws://127.0.0.1:9222/devtools/page/1'), 'ws://127.0.0.1:9222/devtools/page/1')
  })

  it('picks the open app page, by match when given, and never a worker or a devtools target', () => {
    const targets = [
      page({ id: 'inspector', title: 'devtools://…', url: 'devtools://devtools/bundled/inspector.html', type: 'other' }),
      page({ id: 'blank', title: 'New tab', url: 'about:blank' }),
      page({ id: 'app', url: 'http://127.0.0.1:5173/' }),
      page({ id: 'docs', title: 'Catalog', url: 'http://127.0.0.1:5174/catalog/webmcp/' }),
      { id: 'waiting', title: '', url: 'http://127.0.0.1:5175/', type: 'page' },
    ]
    assert.strictEqual(Devtools.chooseTarget(targets, undefined)?.id, 'app', 'the first page with an http URL')
    assert.strictEqual(
      Devtools.chooseTarget(
        targets.filter(target => target.id !== 'app'),
        undefined,
      )?.id,
      'docs',
      'about:blank is no app page',
    )
    assert.strictEqual(
      Devtools.chooseTarget(
        targets.filter(target => target.id !== 'app' && target.id !== 'docs'),
        undefined,
      )?.id,
      'blank',
      'the first page target is the fallback',
    )
    assert.strictEqual(Devtools.chooseTarget(targets, 'catalog')?.id, 'docs', 'a URL substring')
    assert.strictEqual(Devtools.chooseTarget(targets, 'NOTRECODE')?.id, 'app', 'a title substring, case-insensitive')
    assert.isUndefined(Devtools.chooseTarget(targets, 'nowhere'), 'no match is no page, not a wrong one')
  })
})

describe('failures', () => {
  it('read as the tag, message and hint the server sent', () => {
    assert.strictEqual(describeFailure({ _tag: 'Unauthorized', message: 'not exposed' }), 'Unauthorized: not exposed')
    assert.strictEqual(describeFailure('boom'), 'boom')
  })
})

/** The layout's `ui.contributions` seam, empty: only what plugins finalize into it matters here. */
const contributionsFixture = definePlugin({
  id: 'ui-contributions',
  version: '0.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'fixture', run: () => Effect.succeed([]) })]),
})

describe('Settings › WebMCP', () => {
  it.effect('the plugin contributes its polyfill switch as an island Settings section, and nothing once it is gone', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([makeWebMcpPlugin(), contributionsFixture])
      const sections = (yield* kernel.invoke(uiContributions, {})).filter(entry => entry._tag === 'SettingsSection')
      assert.deepStrictEqual(sections, [settingsSection])
      assert.deepStrictEqual(settingsSection.source, { _tag: 'Island', module: '@notrecode/webmcp/ui/settings' }, 'a Frame has no page localStorage')
      const without = yield* makeKernel([contributionsFixture])
      assert.deepStrictEqual(
        (yield* without.invoke(uiContributions, {})).filter(entry => entry._tag === 'SettingsSection'),
        [],
      )
    }).pipe(Effect.scoped),
  )
})
