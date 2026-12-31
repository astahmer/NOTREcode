import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect, Schema } from 'effect'
import type { HostMetrics, HostProcess, HostTarget } from '../src/contracts.ts'
import { hostPanel } from '../src/ui-metadata.ts'
import HostIsland, { EndProcess, EndSurplus, Host, HostMessage, HostNoDeps, hostUrl, LoadHost, LoadTargets, panelDrawn } from '../src/ui/host.ts'

const gib = 1024 ** 3

const metrics: HostMetrics = {
  host: { name: 'mac-1', platform: 'darwin', cores: 10 },
  at: 1_700_000_004_000,
  cpuPercent: 34.5,
  load: { one: 3.2, five: 2.8, fifteen: 2.1 },
  memory: { totalBytes: 32 * gib, usedBytes: 21.4 * gib },
  disk: { path: '/Users/me/.notrecode', totalBytes: 994 * gib, availableBytes: 296 * gib },
  network: { receivedPerSecond: 2.1 * 1024 ** 2, sentPerSecond: 340 * 1024 },
  history: [0, 1, 2].map(index => ({
    at: 1_700_000_000_000 + index * 2000,
    cpuPercent: 20 + index * 7,
    memoryUsedBytes: (21 + index * 0.2) * gib,
    load1: 3,
    receivedPerSecond: index === 0 ? null : 1024 ** 2,
    sentPerSecond: index === 0 ? null : 200 * 1024,
    notrecodeCpuPercent: 9,
    notrecodeMemoryBytes: 1.6 * gib,
  })),
  notrecode: [
    { owner: { kind: 'harness', label: 'claude', thread: null }, processes: 3, cpuPercent: 61.2, memoryBytes: 0.9 * gib },
    { owner: { kind: 'server', label: 'NOTREcode server', thread: null }, processes: 1, cpuPercent: 12.4, memoryBytes: 0.4 * gib },
    { owner: { kind: 'supervised', label: 'dev', thread: 'th_web' }, processes: 2, cpuPercent: 3.1, memoryBytes: 0.3 * gib },
    { owner: { kind: 'supervised', label: 'Terminal p247', thread: 'th_api' }, processes: 1, cpuPercent: 0.5, memoryBytes: 0.1 * gib },
  ],
  threads: [
    { thread: 'th_api', title: 'Fix the flaky land queue', processes: 4, cpuPercent: 48.6, memoryBytes: 1.1 * gib },
    { thread: 'th_web', title: null, processes: 2, cpuPercent: 3.1, memoryBytes: 0.3 * gib },
  ],
  unavailable: [],
}

const process = (over: Partial<HostProcess> & Pick<HostProcess, 'pid' | 'name'>): HostProcess => ({
  ppid: 1,
  command: `/usr/bin/${over.name}`,
  cpuPercent: 1,
  memoryBytes: 64 * 1024 ** 2,
  cpuTimeMs: 61_500,
  owner: null,
  killable: false,
  ...over,
})

const claude = process({ pid: 900, name: 'claude', cpuPercent: 58.3, owner: { kind: 'harness', label: 'claude', thread: null }, killable: true })
const server = process({
  pid: 812,
  name: 'notre serve :7340',
  command: 'notre serve :7340',
  owner: { kind: 'server', label: 'NOTREcode server', thread: null },
})
const zed = process({ pid: 501, name: 'zed', cpuPercent: 4.2 })

const loaded = HostMessage.Loaded({ metrics, processes: [claude, server, zed], matched: 3, scope: 'notrecode', limits: [] })
const tsrs = (pid: number) =>
  process({ pid, name: 'tsrs', command: '/opt/bin/tsrs --lsp', owner: { kind: 'child', label: 'tsrs', thread: null }, killable: true })
const loadedSurplus = HostMessage.Loaded({
  metrics,
  processes: [claude, server, zed],
  matched: 3,
  scope: 'notrecode',
  limits: [{ command: 'tsrs', max: 1, running: 3, surplus: [tsrs(951), tsrs(952)], leftAlone: [] }],
})

const studio = 'notre://z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK/host/studio'
const targets: ReadonlyArray<HostTarget> = [
  { _tag: 'Local', name: 'coordinator-box' },
  { _tag: 'Paired', host: studio, name: 'studio' },
  {
    _tag: 'Worker',
    id: 'build-box',
    name: 'build-box',
    connected: true,
    freeDiskBytes: 200 * gib,
    freeMemoryBytes: 24 * gib,
  },
]

const PickerNode = Schema.Struct({
  _tag: Schema.Literal('Child'),
  key: Schema.String,
  props: Schema.Struct({ value: Schema.String, options: Schema.Array(Schema.Struct({ value: Schema.String, label: Schema.String })) }),
})
/** The props the header's SelectField (drawn as a stub in a scene) was handed. */
const pickerProps = (node: Locator.Node): (typeof PickerNode.Type)['props'] | undefined => {
  const select = Schema.decodeUnknownOption(PickerNode)(node)
  if (select._tag === 'Some' && select.value.key === 'host') return select.value.props
  for (const child of node.children ?? []) {
    const found = pickerProps(child)
    if (found !== undefined) return found
  }
  return undefined
}

/** The panel open on this machine, with `first` as its first reading. */
const openedOn = (first: typeof loaded) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(HostNoDeps, {})

    return s
      .expectMount(panelDrawn)
      .resolve(hostUrl.reading, hostUrl.defaults)
      .resolve(LoadTargets, HostMessage.TargetsLoaded({ targets: [targets[0] ?? { _tag: 'Local', name: 'This machine' }] }))
      .expectExact(LoadHost.make({ host: null, scope: null, sort: 'cpu', query: '' }))
      .resolve(LoadHost, first)
  })

const opened = openedOn(loaded)

const stopped = (failure: typeof HostMessage.Type) =>
  Effect.gen(function* () {
    const scene = yield* opened

    return scene.click(Locator.attr('data-host-sort', 'memory')).resolve(hostUrl.writing, undefined).resolve(LoadHost, failure)
  })

it.effect('Host access recovery describes pairing', () =>
  Effect.gen(function* () {
    const scene = yield* stopped(HostMessage.AccessChanged())
    scene
      .expect(Locator.attr('id', 'host-error'))
      .toHaveText(
        "This device can no longer read this machine's numbers.Ask for a new pairing link with access to the Machine panel. Open the link, pair this device, then reopen the Machine panel.",
      )
  }),
)

it.effect('Host connection recovery describes the server check', () =>
  Effect.gen(function* () {
    const scene = yield* stopped(HostMessage.Failed({ message: 'Connection lost.' }))
    scene.expect(Locator.attr('id', 'host-error')).toHaveText(/Connection lost\.\s*Check that the server is running, then reopen the panel\./u)
  }),
)

it.effect('a stopped Host feed dates the retained reading and hides Pause', () =>
  Effect.gen(function* () {
    const scene = yield* stopped(HostMessage.Failed({ message: 'Connection lost.' }))
    scene
      .expect(Locator.attr('id', 'host-last-reading'))
      .toHaveText(`Last reading at ${new Date(metrics.at).toLocaleTimeString()}`)
      .expect(Locator.attr('data-host-pause'))
      .toBeAbsent()
      .expect(Locator.attr('data-host-tile', 'cpu'))
      .toExist()
  }),
)

const withTargets = Effect.gen(function* () {
  const s = yield* HtmlScene.make(HostNoDeps, {})

  return s
    .expectMount(panelDrawn)
    .resolve(hostUrl.reading, hostUrl.defaults)
    .resolve(LoadTargets, HostMessage.TargetsLoaded({ targets }))
    .expectExact(LoadHost.make({ host: null, scope: null, sort: 'cpu', query: '' }))
    .resolve(LoadHost, loaded)
})

const inProcess = (pid: number, inner: Parameters<typeof Locator.inside>[1]) => Locator.inside(Locator.attr('data-host-process', String(pid)), inner)

describe('Host panel', () => {
  it('is an installation-wide panel kind loaded as its own island', () => {
    assert.strictEqual(hostPanel.source.module, '@notrecode/host-monitor/ui/host')
    assert.strictEqual(hostPanel.icon, 'activity')
    assert.isFalse('params' in hostPanel)
    assert.strictEqual(HostIsland.component, Host)
  })

  it.effect('scene: five tiles over their history, what notrecode causes, and the processes with their owners', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.expect(Locator.attr('data-host-tile', 'cpu'))
        .toHaveText('CPU35%notrecode 9.0% · 10 cores')
        .expect(Locator.attr('data-host-tile', 'memory'))
        .toHaveText('Memory21 GBof 32 GB · notrecode 1.6 GB')
        .expect(Locator.attr('data-host-tile', 'load'))
        .toHaveText('Load3.202.80 · 2.10 over 10 cores')
        .expect(Locator.attr('data-host-tile', 'network'))
        .toHaveText('Network↓ 2.1 MB/s↑ 340 KB/s')
        .expect(HtmlLocator.role('meter', { name: 'Disk used' }))
        .toHaveAttribute('aria-valuenow', '70')
        .expect(Locator.attr('data-owner-row', 'claude'))
        .toExist()
        .expect(inProcess(900, Locator.attr('data-owner-kind', 'harness')))
        .toExist()
        // Only what notrecode owns, and never the server itself, can be ended.
        .expect(inProcess(900, Locator.attr('data-process-end', '900')))
        .toExist()
        .expect(inProcess(812, Locator.attr('data-process-end', '812')))
        .toBeAbsent()
        .expect(inProcess(501, Locator.attr('data-process-end', '501')))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a panel behind a tab or folded away ends its feed, and reads at once when drawn again', () =>
    Effect.gen(function* () {
      const s = yield* opened
      const following = 'readings:"|notrecode|cpu|"'
      assert.include(s.subscriptions, following)
      s.mounted(panelDrawn, false)
      assert.notInclude(s.subscriptions, following)
      s.expectNone()
        .mounted(panelDrawn, true)
        .expectExact(LoadHost.make({ host: null, scope: 'notrecode', sort: 'cpu', query: '' }))
        .resolve(LoadHost, loaded)
      assert.include(s.subscriptions, following)
    }),
  )

  it.effect('scene: a process link restores this panel, typing replaces its filter and Back restores the configured scope', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostNoDeps, {})
      const link = hostUrl.decode({
        instance: 'left',
        search: '?p.host-monitor.left.scope=all&p.host-monitor.left.sort=pid&p.host-monitor.left.query=a%26b&p.host-monitor.right.query=other',
      })
      const all = HostMessage.Loaded({ metrics, processes: [zed], matched: 1, scope: 'all', limits: [] })
      s.expectMount(panelDrawn)
        .resolve(hostUrl.reading, link)
        .resolve(LoadTargets, HostMessage.TargetsLoaded({ targets }))
        .expectExact(LoadHost.make({ host: null, scope: 'all', sort: 'pid', query: 'a&b' }))
        .resolve(LoadHost, all)
        .type(Locator.attr('id', 'host-filter'), 'zed')
        .expectExact(hostUrl.save({ query: 'zed' }, 'replace'), LoadHost.make({ host: null, scope: 'all', sort: 'pid', query: 'zed' }))
        .resolve(hostUrl.writing, undefined)
        .resolve(LoadHost, all)
        .subscription('hostUrl', HostMessage.ReadUrl(hostUrl.defaults))
        .expectExact(LoadHost.make({ host: null, scope: null, sort: 'cpu', query: '' }))
        .resolve(LoadHost, loaded)
    }),
  )

  it.effect('scene: a header sorts, the filter and an owner row narrow the table, each with one read', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.click(Locator.attr('data-host-sort', 'memory'))
        .expectExact(hostUrl.save({ sort: 'memory' }, 'push'), LoadHost.make({ host: null, scope: 'notrecode', sort: 'memory', query: '' }))
        .resolve(hostUrl.writing, undefined)
        .resolve(LoadHost, loaded)
        .click(Locator.attr('data-host-scope', 'all'))
        .expectExact(hostUrl.save({ scope: 'all' }, 'push'), LoadHost.make({ host: null, scope: 'all', sort: 'memory', query: '' }))
        .resolve(hostUrl.writing, undefined)
        .resolve(LoadHost, HostMessage.Loaded({ metrics, processes: [claude, server, zed], matched: 3, scope: 'all', limits: [] }))
        .click(Locator.attr('data-owner-row', 'dev'))
        .expectExact(
          hostUrl.save({ scope: 'notrecode', query: 'dev' }, 'push'),
          LoadHost.make({ host: null, scope: 'notrecode', sort: 'memory', query: 'dev' }),
        )
        .resolve(hostUrl.writing, undefined)
        .resolve(LoadHost, HostMessage.Loaded({ metrics, processes: [], matched: 0, scope: 'notrecode', limits: [] }))
        .expect(Locator.attr('data-host-empty', ''))
        .toHaveText('No process matches “dev”')
    }),
  )

  it.effect('scene: opens on the setting’s scope and leads with what each thread costs; a thread row filters the table to it', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.expect(Locator.attr('data-host-scope', 'notrecode'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-thread-row', 'th_api'))
        .toHaveText(/Fix the flaky land queue4\.9%1\.1 GB4/)
        // No title known: the id stands in, never an empty row.
        .expect(Locator.attr('data-thread-row', 'th_web'))
        .toHaveText(/th_web/)
        .click(Locator.attr('data-thread-row', 'th_api'))
        .expectExact(
          hostUrl.save({ scope: 'notrecode', query: 'th_api' }, 'push'),
          LoadHost.make({ host: null, scope: 'notrecode', sort: 'cpu', query: 'th_api' }),
        )
        .resolve(hostUrl.writing, undefined)
        .resolve(LoadHost, HostMessage.Loaded({ metrics, processes: [claude], matched: 1, scope: 'notrecode', limits: [] }))
    }),
  )

  // Owner 2026-12-20: a live thread the Host page names could not be opened from there.
  it.effect('scene: a By thread row, an owner row and a process naming a thread open that thread in a tab', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.click(Locator.inside(Locator.attr('data-host-threads'), Locator.attr('data-open-thread', 'th_api'))).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'th_api', newTab: true } }),
      )
      s.click(Locator.inside(Locator.attr('data-host-notrecode'), Locator.attr('data-open-thread', 'th_api'))).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'th_api', newTab: true } }),
      )
      const dev = process({ pid: 777, name: 'vite', owner: { kind: 'supervised', label: 'dev', thread: 'th_web' } })
      s.click(Locator.attr('data-host-scope', 'all'))
        .resolve(hostUrl.writing, undefined)
        .resolve(LoadHost, HostMessage.Loaded({ metrics, processes: [dev], matched: 1, scope: 'all', limits: [] }))
        .click(inProcess(777, Locator.attr('data-open-thread', 'th_web')))
        .emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'th_web', newTab: true } }))
    }),
  )

  it.effect('scene: each table ends on a totals row, and an owner row names its thread by title', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.expect(Locator.attr('data-host-total', 'owners'))
        // The header's unit, a share of the whole machine: 77 % of one core over 10 cores.
        .toHaveText('Total7.7%1.7 GB7')
        .expect(Locator.attr('data-host-total', 'threads'))
        .toHaveText('Total5.2%1.4 GB6')
        .expect(Locator.attr('data-owner-row', 'Terminal p247'))
        .toHaveText(/Terminal p247 · Fix the flaky land queue/)
        // No title known: the thread id stands in.
        .expect(Locator.attr('data-owner-row', 'dev'))
        .toHaveText(/dev · th_web/)
    }),
  )

  it.effect('scene: processes nobody could read are shown as not read, never as 0', () =>
    Effect.gen(function* () {
      const reason = { reason: 'ps answered in a form this version cannot read', hint: 'Update NOTREcode on this machine.' }
      const s = yield* openedOn(
        HostMessage.Loaded({
          metrics: {
            ...metrics,
            cpuPercent: null,
            notrecode: [],
            threads: [],
            history: metrics.history.map(sample => ({ ...sample, cpuPercent: null, notrecodeCpuPercent: null, notrecodeMemoryBytes: null })),
            unavailable: [{ probe: 'processes', ...reason }],
          },
          processes: [],
          matched: 0,
          scope: 'notrecode',
          limits: [],
        }),
      )
      s.expect(Locator.attr('data-host-tiles', ''))
        .toHaveText(/notrecode not read · 10 cores.*notrecode not read/u)
        .expect(Locator.attr('data-host-matched', '0'))
        .toHaveText('—')
        .expect(Locator.attr('data-host-empty', ''))
        .toHaveText(/The processes could not be read/u)
        .expect(Locator.attr('data-host-notrecode', ''))
        .toHaveText(/^notrecode on mac-1not read.*could not be read, so what NOTREcode uses here is unknown\.$/u)
        .expect(Locator.attr('data-host-unavailable', ''))
        .toHaveText(/cannot read/u)
    }),
  )

  it.effect('scene: with only this machine to read there is no picker', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.expect(Locator.attr('data-host-picker', '')).toBeAbsent()
    }),
  )

  it.effect('scene: the picker names this machine as the current one, and picking it back after a worker reads it again', () =>
    Effect.gen(function* () {
      const s = yield* withTargets
      const picker = pickerProps(s.get(Locator.attr('data-host-picker', '')))
      assert.strictEqual(picker?.value, 'local')
      assert.deepStrictEqual(picker?.options[0], { value: 'local', label: 'coordinator-box · this machine' })
      s.childEmit(SelectField, 'host', SelectFieldEvents.Changed({ value: 'worker:build-box' }))
        .expectExact(
          hostUrl.save({ host: 'worker:build-box' }, 'push'),
          LoadHost.make({ host: 'worker:build-box', scope: 'notrecode', sort: 'cpu', query: '' }),
        )
        .resolve(hostUrl.writing, undefined)
        .resolve(LoadHost, loaded)
        .childEmit(SelectField, 'host', SelectFieldEvents.Changed({ value: 'local' }))
        .expectExact(hostUrl.save({ host: '' }, 'push'), LoadHost.make({ host: null, scope: 'notrecode', sort: 'cpu', query: '' }))
        .resolve(hostUrl.writing, undefined)
        .resolve(LoadHost, loaded)
        .expect(Locator.attr('data-host-tile', 'cpu'))
        .toExist()
    }),
  )

  it.effect('scene: a fleet worker picked from the header is read through the coordinator; one that does not answer says how to check it', () =>
    Effect.gen(function* () {
      const s = yield* withTargets
      s.childEmit(SelectField, 'host', SelectFieldEvents.Changed({ value: 'worker:build-box' }))
        .expectExact(
          hostUrl.save({ host: 'worker:build-box' }, 'push'),
          LoadHost.make({ host: 'worker:build-box', scope: 'notrecode', sort: 'cpu', query: '' }),
        )
        .resolve(hostUrl.writing, undefined)
        .resolve(LoadHost, HostMessage.Failed({ message: 'build-box did not answer: silent for 30000 ms' }))
        .expect(Locator.attr('id', 'host-error'))
        .toHaveText(/build-box did not answer.*notre fleet workers.*Retry/u)
        .click(HtmlLocator.role('button', { name: 'Retry' }))
        .expectExact(LoadHost.make({ host: 'worker:build-box', scope: 'notrecode', sort: 'cpu', query: '' }))
        .resolve(LoadHost, loaded)
        .expect(Locator.attr('data-host-tile', 'cpu'))
        .toExist()
        .expect(inProcess(900, Locator.attr('data-process-end', '900')))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a paired host is read through its resource; one that does not answer is not reachable, with Retry', () =>
    Effect.gen(function* () {
      const s = yield* withTargets
      s.childEmit(SelectField, 'host', SelectFieldEvents.Changed({ value: studio }))
        .expectExact(hostUrl.save({ host: studio }, 'push'), LoadHost.make({ host: studio, scope: 'notrecode', sort: 'cpu', query: '' }))
        .resolve(hostUrl.writing, undefined)
        .resolve(LoadHost, HostMessage.Failed({ message: 'did not answer: PeerUnreachable' }))
        .expect(Locator.attr('id', 'host-error'))
        .toHaveText(/studio is not reachable: did not answer: PeerUnreachable.*notre peers list.*Retry/u)
        .click(HtmlLocator.role('button', { name: 'Retry' }))
        .expectExact(LoadHost.make({ host: studio, scope: 'notrecode', sort: 'cpu', query: '' }))
        .resolve(LoadHost, loaded)
        .expect(Locator.attr('data-host-tile', 'cpu'))
        .toExist()
        // End is offered on the machine a process runs on, never through the peer.
        .expect(inProcess(900, Locator.attr('data-process-end', '900')))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a link naming a worker opens on it and reads it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostNoDeps, {})
      s.expectMount(panelDrawn)
        .resolve(hostUrl.reading, { ...hostUrl.defaults, host: 'worker:build-box' })
        .resolve(LoadTargets, HostMessage.TargetsLoaded({ targets }))
        .expectExact(LoadHost.make({ host: 'worker:build-box', scope: null, sort: 'cpu', query: '' }))
        .resolve(LoadHost, loaded)
        .expect(Locator.attr('data-host-tile', 'cpu'))
        .toExist()
    }),
  )

  it.effect('scene: surplus over a spawn limit shows a notice and one-click End surplus ends it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostNoDeps, {})
      s.expectMount(panelDrawn)
        .resolve(hostUrl.reading, hostUrl.defaults)
        .resolve(LoadTargets, HostMessage.TargetsLoaded({ targets: [targets[0] ?? { _tag: 'Local', name: 'This machine' }] }))
        .expectExact(LoadHost.make({ host: null, scope: null, sort: 'cpu', query: '' }))
        .resolve(LoadHost, loadedSurplus)
        .expect(Locator.attr('data-surplus-notice', 'tsrs'))
        .toHaveText('3 tsrs running · limit 1')
        .expect(Locator.attr('data-surplus-end', 'tsrs'))
        .toHaveText('Stop 2 surplus')
        .click(Locator.attr('data-surplus-end', 'tsrs'))
        .expectExact(EndSurplus.make({ command: 'tsrs' }))
        .resolve(EndSurplus, HostMessage.EndedSurplus({ ended: 2, skipped: 0 }))
        .expectExact(LoadHost.make({ host: null, scope: 'notrecode', sort: 'cpu', query: '' }))
        .expect(Locator.attr('id', 'host-notice'))
        .toHaveText('Ended 2 surplus processes.')
        .resolve(LoadHost, loadedSurplus)
    }),
  )

  it.effect('scene: an agent over a limit is left alone, its row says why, and End there still asks first', () =>
    Effect.gen(function* () {
      const s = yield* openedOn(
        HostMessage.Loaded({
          metrics,
          processes: [claude, server, zed],
          matched: 3,
          scope: 'notrecode',
          limits: [{ command: 'claude', max: 1, running: 2, surplus: [], leftAlone: [claude] }],
        }),
      )
      s.expect(Locator.attr('data-surplus-notice', 'claude'))
        .toHaveText('2 claude running · limit 1 · 1 left alone, an agent may be working in it')
        .expect(Locator.attr('data-surplus-end', 'claude'))
        .toBeAbsent()
        .expect(inProcess(900, Locator.attr('data-left-alone', '900')))
        .toHaveText('Stop surplus leaves this one alone: an agent may be working in it. You can still stop it here.')
        .expect(Locator.attr('data-left-alone', '812'))
        .toBeAbsent()
        .click(inProcess(900, Locator.attr('data-process-end', '900')))
        .expectNone()
        .expect(Locator.attr('data-end-confirm', '900'))
        .toExist()
    }),
  )

  it.effect('scene: End asks on the row, Cancel leaves it, the confirm ends that one pid and reads again', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.click(inProcess(900, Locator.attr('data-process-end', '900')))
        .expectNone()
        .expect(Locator.attr('data-end-confirm', '900'))
        .toExist()
        .click(Locator.attr('data-end-cancel', ''))
        .expect(Locator.attr('data-end-confirm', '900'))
        .toBeAbsent()
        .click(inProcess(900, Locator.attr('data-process-end', '900')))
        .click(Locator.attr('data-end-confirm-button', ''))
        .expectExact(EndProcess.make({ pid: 900 }))
        .resolve(EndProcess, HostMessage.Ended({ pid: 900, name: 'claude' }))
        .expectExact(LoadHost.make({ host: null, scope: 'notrecode', sort: 'cpu', query: '' }))
        .expect(Locator.attr('id', 'host-notice'))
        .toHaveText('Ended claude (900).')
        .resolve(LoadHost, loaded)
    }),
  )
})
