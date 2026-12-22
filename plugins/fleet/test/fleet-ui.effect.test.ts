import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect, Schema } from 'effect'
import { FleetHost } from '../src/contracts.ts'
import { FleetChipMessage, FleetChipNoDeps, PollHosts } from '../src/ui/fleet-chip.ts'
import {
  CopyJoin,
  Enroll,
  ForgetHost,
  HostsMessage,
  HostsPanelNoDeps,
  ListenAndEnroll,
  LoadCandidates,
  LoadHosts,
  LoadReadings,
  LoadTitles,
  SetHost,
  Tick,
} from '../src/ui/hosts-panel.ts'
import { fleetChip, fleetHostsPanel } from '../src/ui-metadata.ts'
import scenes from '../ui/scenes.ts'

/**
 * The Fleet panel (dshfiles' Hosts page, Tailscale's Machines list) and the status bar's host count, as Effect UI islands
 * driven through their commands: every control is a fleet.hostSet, fleet.hostForget or fleet.enroll call.
 */

const at = 1_796_490_000_000
const Hosts = Schema.Struct({ hosts: Schema.Array(FleetHost) })
const populated = scenes.scenes.find(scene => scene.id === 'fleet-hosts-populated')
const answer = populated?.fixtures.find(fixture => fixture.operation === 'fleet.hosts')?.reply
const roster = Schema.decodeUnknownSync(Hosts)(answer?.ok === true ? answer.output : null).hosts

const host = (id: string) => Locator.attr('data-fleet-host', id)
const inHost = (id: string, locator: Locator.Locator) => Locator.inside(host(id), locator)
const toggle = (id: string) => inHost(id, Locator.attr('aria-expanded'))
const join = 'notre worker join ws://100.64.0.7:7341 --token 0f1e2d'
const untitled = HostsMessage.Titled({ titles: { 't-1': '' } })
const unread = HostsMessage.Read({ readings: {}, missed: [], at, local: null })
// The populated scene's own `host.metrics` answers, keyed by the worker each one answers for (none: this machine).
const sceneReadings =
  populated?.fixtures.flatMap(fixture => {
    if (fixture.operation !== 'host.metrics' || fixture.reply.ok !== true) return []
    const worker = Schema.decodeUnknownOption(Schema.Struct({ worker: Schema.String }))(fixture.input)
    return [{ worker: worker._tag === 'Some' ? worker.value.worker : null, output: fixture.reply.output }]
  }) ?? []
const readAt = (input: { readonly answered: ReadonlyArray<string>; readonly missed: ReadonlyArray<string>; readonly at: number }) =>
  Schema.decodeUnknownSync(HostsMessage)({
    _tag: 'Read',
    readings: Object.fromEntries(
      sceneReadings.flatMap(entry => (entry.worker === null || !input.answered.includes(entry.worker) ? [] : [[entry.worker, entry.output]])),
    ),
    missed: input.missed,
    at: input.at,
    local: sceneReadings.find(entry => entry.worker === null)?.output ?? null,
  })
const read = readAt({ answered: ['linux-tower', 'mac-mini'], missed: [], at })
const meter = (id: string, kind: string) => inHost(id, Locator.inside(Locator.attr('data-fleet-meter', kind), Locator.attr('data-fleet-meter-value')))

describe('fleet: declared as islands', () => {
  it('declares the panel kind and the status bar item as islands of the plugin', () => {
    assert.deepInclude(fleetHostsPanel, {
      _tag: 'PanelKind',
      id: 'fleet.hosts',
      multiple: true,
      source: { _tag: 'Island', module: '@notrecode/fleet/ui/hosts-panel' },
    })
    assert.deepInclude(fleetChip, { _tag: 'SlotItem', slot: 'statusbar.items', source: { _tag: 'Island', module: '@notrecode/fleet/ui/fleet-chip' } })
  })

  it('declares every entry state, and the populated roster decodes as fleet.hosts', () => {
    assert.deepStrictEqual(scenes.scenes.map(scene => scene.state).sort(), ['empty', 'error', 'loading', 'phone', 'populated'])
    assert.deepStrictEqual(
      roster.map(entry => entry.status),
      ['busy', 'paused', 'offline'],
    )
  })
})

describe('fleet: the Fleet panel', () => {
  it.effect('lists each host with its status, resources, work and note, and says when none joined', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.expectHas(LoadHosts.make({ delayMillis: 0 }))
        .expect(Locator.text('Loading hosts…'))
        .toHaveCount(1)
        .resolve(LoadHosts, HostsMessage.Seen({ hosts: roster, now: at }))
        .expectHas(LoadTitles.make({ ids: ['t-1'] }))
        .resolve(LoadTitles, HostsMessage.Titled({ titles: { 't-1': 'Shard the web system tests' } }))
        .resolve(LoadReadings, unread)
        .expect(Locator.attr('data-fleet-count'))
        .toHaveText('3 hosts · 2 connected · 1 paused')
        .expect(inHost('linux-tower', Locator.attr('data-fleet-status')))
        .toHaveText('Busy · 3/4')
        .expect(inHost('linux-tower', Locator.attr('data-fleet-weight-badge')))
        .toHaveText('Weight ×4')
        .expect(inHost('linux-tower', Locator.attr('data-fleet-threads')))
        .toHaveText('Working on Shard the web system tests')
        .expect(inHost('mac-mini', Locator.attr('data-fleet-status')))
        .toHaveText('Paused · 2h left')
        .expect(inHost('wsl-box', Locator.attr('data-fleet-status')))
        .toHaveText('Never connected')
        .expect(inHost('wsl-box', Locator.attr('data-fleet-name')))
        .toHaveText('WSL box')
        .expect(inHost('wsl-box', Locator.attr('data-fleet-id')))
        .toHaveText('wsl-box')
        .expect(inHost('wsl-box', Locator.attr('data-fleet-note')))
        .toHaveText('Windows; at most one suite')
        // The poll that keeps the list true ends on a failure, which polls no more.
        .expectExact(LoadHosts.make({ delayMillis: 5_000 }))
        .resolve(LoadHosts, HostsMessage.Seen({ hosts: [], now: at }))
        .expect(Locator.attr('data-fleet-state', 'empty'))
        .toHaveText('No machine has joined yet. Add a machine to run tests and turns on it.')
        .resolve(LoadCandidates, HostsMessage.CandidatesSeen({ candidates: { candidates: [], notes: [] } }))
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'no coordinator runs on this server — retry, or ⌘K › Traces to see why' }))
        .expect(Locator.attr('data-fleet-state', 'error'))
        .toHaveText('no coordinator runs on this server — retry, or ⌘K › Traces to see why')
        .expectNone()
    }),
  )

  it.effect('says what a host with no worker runs for the landing queue, not just offline', () =>
    Effect.gen(function* () {
      const landing = roster.map(entry =>
        entry.id === 'wsl-box' ? { ...entry, lastSeenAt: at - 3_600_000, landing: [{ lane: 2, bookmark: 'l-port-claim' }] } : entry,
      )
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: landing, now: at }))
        .resolve(LoadTitles, untitled)
        .resolve(LoadReadings, unread)
        .expect(inHost('wsl-box', Locator.attr('data-fleet-status')))
        .toHaveText('Landing · lane 2 · no worker')
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
    }),
  )

  it.effect('says a host whose credential the coordinator refused needs enrolling, not just offline', () =>
    Effect.gen(function* () {
      const refused = roster.map(entry =>
        entry.id === 'wsl-box' ? { ...entry, lastSeenAt: at - 3_600_000, denied: { reason: 'enrollment token unknown or expired', at: at - 300_000 } } : entry,
      )
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: refused, now: at }))
        .resolve(LoadTitles, untitled)
        .resolve(LoadReadings, unread)
        .expect(inHost('wsl-box', Locator.attr('data-fleet-status')))
        .toHaveText('Needs enrolling · refused 5m ago')
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
    }),
  )

  it.effect('reads each connected host and this machine, and draws their CPU, memory, load, disk and slots as meters', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: roster, now: at }))
        .resolve(LoadTitles, untitled)
        .expectHas(LoadReadings.make({ workers: ['linux-tower', 'mac-mini'] }))
        .expect(Locator.attr('data-fleet-local'))
        .toBeAbsent()
        .resolve(LoadReadings, read)
        .expect(Locator.inside(Locator.attr('data-fleet-local'), Locator.attr('data-fleet-name')))
        .toHaveText('studio')
        .expect(
          Locator.inside(Locator.attr('data-fleet-local'), Locator.inside(Locator.attr('data-fleet-meter', 'slots'), Locator.attr('data-fleet-meter-value'))),
        )
        .toHaveText('—')
        .expect(meter('mac-mini', 'slots'))
        .toHaveText('—')
        .expect(Locator.attr('data-fleet-count'))
        .toHaveText('4 hosts · 3 connected · 1 paused')
        .expect(meter('linux-tower', 'cpu'))
        .toHaveText('93%')
        .expect(meter('linux-tower', 'load'))
        .toHaveText('15.10')
        .expect(meter('linux-tower', 'slots'))
        .toHaveText('1/4 free')
        .expect(meter('mac-mini', 'disk'))
        .toHaveText('97%')
        .expect(meter('mac-mini', 'memory'))
        .toHaveText('56%')
        // Beszel's thresholds: amber from 65 %, red from 90 %.
        .expect(inHost('linux-tower', Locator.inside(Locator.attr('data-fleet-meter', 'cpu'), Locator.attr('data-tone', 'danger'))))
        .toExist()
        .expect(inHost('linux-tower', Locator.inside(Locator.attr('data-fleet-meter', 'slots'), Locator.attr('data-tone', 'warning'))))
        .toExist()
        .expect(inHost('mac-mini', Locator.inside(Locator.attr('data-fleet-meter', 'memory'), Locator.attr('data-tone', 'accent'))))
        .toExist()
        // One never connected is never asked: its cells stay empty so the columns line up.
        .expect(inHost('wsl-box', Locator.attr('data-fleet-meters', 'none')))
        .toHaveCount(1)
        .expect(meter('wsl-box', 'cpu'))
        .toHaveText('—')
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  it.effect('says why a meter has no number instead of a bare dash, in the machine’s words and with a way out', () =>
    Effect.gen(function* () {
      // A worker whose PATH cannot find `sysctl` reports no memory total and no load average, and its probe says why.
      const wayOut = 'Check that `/usr/sbin/sysctl` answers in a shell on this machine (it ships with macOS); until then this reading stays empty.'
      const noSysctl = Schema.decodeUnknownSync(HostsMessage)({
        _tag: 'Read',
        readings: {
          'mac-mini': {
            host: { name: 'mac-mini', cores: 10 },
            cpuPercent: 12,
            load: null,
            memory: null,
            disk: null,
            unavailable: [{ probe: 'cpu', reason: '/usr/sbin/sysctl could not be started', hint: wayOut }],
          },
        },
        missed: [],
        at,
        local: null,
      })
      const said = `/usr/sbin/sysctl could not be started ${wayOut}`
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: roster, now: at }))
        .resolve(LoadTitles, untitled)
        .resolve(LoadReadings, noSysctl)
        .expect(meter('mac-mini', 'memory'))
        .toHaveText('—')
        .expect(inHost('mac-mini', Locator.inside(Locator.attr('data-fleet-meter', 'memory'), Locator.attr('title', said))))
        .toHaveCount(1)
        .expect(inHost('mac-mini', Locator.inside(Locator.attr('data-fleet-meter', 'load'), Locator.attr('title', said))))
        .toHaveCount(1)
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  it.effect('says why a host that never answered has no numbers at all, in its worker’s words', () =>
    Effect.gen(function* () {
      // Nothing read the machine, so every cell is a dash: the reason its worker sent with no reading is all there is.
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(
        LoadHosts,
        HostsMessage.Seen({
          hosts: roster.map(entry => (entry.id === 'mac-mini' ? { ...entry, unavailable: { reason: 'no reading', hint: 'Restart the worker.' } } : entry)),
          now: at,
        }),
      )
        .resolve(LoadTitles, untitled)
        .resolve(LoadReadings, readAt({ answered: [], missed: ['linux-tower', 'mac-mini'], at }))
        .expect(meter('mac-mini', 'slots'))
        .toHaveText('—')
        .expect(inHost('mac-mini', Locator.inside(Locator.attr('data-fleet-meter', 'cpu'), Locator.attr('title', 'no reading Restart the worker.'))))
        .toHaveCount(1)
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  it.effect('keeps a host that stops answering on its last reading, dimmed with a stale chip, until it answers again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: roster, now: at }))
        .resolve(LoadTitles, untitled)
        .resolve(LoadReadings, read)
        .expect(inHost('linux-tower', Locator.attr('data-fleet-stale')))
        .toBeAbsent()
        .resolve(LoadHosts, HostsMessage.Seen({ hosts: roster, now: at + 5_000 }))
        .resolve(LoadReadings, readAt({ answered: ['mac-mini'], missed: ['linux-tower'], at: at + 5_000 }))
        .expect(meter('linux-tower', 'cpu'))
        .toHaveText('93%')
        .expect(inHost('linux-tower', Locator.attr('data-fleet-meters', 'stale')))
        .toHaveCount(1)
        .expect(inHost('linux-tower', Locator.attr('data-fleet-stale')))
        .toHaveCount(1)
        .expect(inHost('mac-mini', Locator.attr('data-fleet-stale')))
        .toBeAbsent()
        // A read that answers nothing new for longer than two polls is stale too, failed or not.
        .resolve(LoadHosts, HostsMessage.Seen({ hosts: roster, now: at + 16_000 }))
        .expect(inHost('mac-mini', Locator.attr('data-fleet-stale')))
        .toHaveCount(1)
        .resolve(LoadReadings, readAt({ answered: ['linux-tower', 'mac-mini'], missed: [], at: at + 16_000 }))
        .expect(Locator.attr('data-fleet-stale'))
        .toBeAbsent()
        .expect(inHost('linux-tower', Locator.attr('data-fleet-meters', '')))
        .toHaveCount(1)
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  it.effect('renames, weighs, pauses, resumes and annotates the open host through fleet.hostSet, then reads the roster again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: roster, now: at }))
        .resolve(LoadTitles, untitled)
        .resolve(LoadReadings, unread)
        .click(toggle('wsl-box'))
        .expect(Locator.attr('data-fleet-controls', 'wsl-box'))
        .toHaveCount(1)
        .expect(Locator.attr('data-fleet-name-save', 'wsl-box'))
        .toBeDisabled()
        .type(Locator.attr('data-fleet-name-input', 'wsl-box'), ' Windows box ')
        .click(Locator.attr('data-fleet-name-save', 'wsl-box'))
        .expectHas(SetHost.make({ input: { host: 'wsl-box', name: 'Windows box' } }))
        .resolve(SetHost, HostsMessage.Changed())
        .expectExact(LoadHosts.make({ delayMillis: 0 }))
        .click(inHost('wsl-box', Locator.attr('data-fleet-weight', '4')))
        .resolve(SetHost.make({ input: { host: 'wsl-box', weight: 4 } }), HostsMessage.Changed())
        .click(inHost('wsl-box', Locator.attr('data-fleet-pause', '0')))
        .resolve(SetHost.make({ input: { host: 'wsl-box', pauseMinutes: 0 } }), HostsMessage.Changed())
        .type(Locator.attr('data-fleet-note-input', 'wsl-box'), 'Windows; never lands')
        .click(Locator.attr('data-fleet-note-save', 'wsl-box'))
        .resolve(SetHost.make({ input: { host: 'wsl-box', note: 'Windows; never lands' } }), HostsMessage.Changed())
        .click(toggle('mac-mini'))
        .expect(Locator.attr('data-fleet-controls', 'wsl-box'))
        .toBeAbsent()
        .click(Locator.attr('data-fleet-resume', 'mac-mini'))
        .resolve(SetHost.make({ input: { host: 'mac-mini', resume: true } }), HostsMessage.Changed())
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  it.effect('pauses and resumes a host with one press on its row, without opening it, and offers no Pause to one that never joined', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: roster, now: at }))
        .resolve(LoadTitles, untitled)
        .resolve(LoadReadings, unread)
        .expect(Locator.attr('data-fleet-quick-pause', 'wsl-box'))
        .toBeAbsent()
        .expect(Locator.attr('data-fleet-quick-resume', 'linux-tower'))
        .toBeAbsent()
        .click(Locator.attr('data-fleet-quick-pause', 'linux-tower'))
        .resolve(SetHost.make({ input: { host: 'linux-tower', pauseMinutes: 0 } }), HostsMessage.Changed())
        .expect(Locator.attr('data-fleet-controls', 'linux-tower'))
        .toBeAbsent()
        .click(Locator.attr('data-fleet-quick-resume', 'mac-mini'))
        .resolve(SetHost.make({ input: { host: 'mac-mini', resume: true } }), HostsMessage.Changed())
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  it.effect('previews what Forget removes, forgets only once confirmed, and shows the refusal for a connected host', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: roster, now: at }))
        .resolve(LoadTitles, untitled)
        .resolve(LoadReadings, unread)
        .click(toggle('wsl-box'))
        .click(Locator.attr('data-fleet-forget', 'wsl-box'))
        .resolve(
          ForgetHost.make({ host: 'wsl-box', confirm: false }),
          HostsMessage.ForgetPreviewed({ host: 'wsl-box', summary: 'would forget WSL box (wsl-box) with its note' }),
        )
        .expect(Locator.attr('data-fleet-forget-preview', 'wsl-box'))
        .toHaveText('Would forget WSL box (wsl-box) with its note.ForgetCancel')
        .click(Locator.attr('data-fleet-forget-confirm', 'wsl-box'))
        .resolve(ForgetHost.make({ host: 'wsl-box', confirm: true }), HostsMessage.Changed())
        .expect(Locator.attr('data-fleet-controls'))
        .toBeAbsent()
        .resolve(LoadHosts, HostsMessage.Seen({ hosts: roster.filter(entry => entry.id !== 'wsl-box'), now: at }))
        .resolve(LoadReadings, unread)
        .click(toggle('linux-tower'))
        .click(Locator.attr('data-fleet-forget', 'linux-tower'))
        .resolve(ForgetHost, HostsMessage.Failed({ message: 'linux-tower is connected — notre fleet drain linux-tower --confirm' }))
        .expect(Locator.attr('data-fleet-state', 'error'))
        .toHaveText('linux-tower is connected — notre fleet drain linux-tower --confirm')
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  // Owner 2026-12-14: an empty Fleet said only "No machine has joined yet"; the tailnet machines showed up behind Add a machine.
  it.effect('offers the machines that could join in the empty state, and one press sets one up', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: [], now: at }))
        .expectHas(LoadCandidates.make())
        .resolve(
          LoadCandidates,
          HostsMessage.CandidatesSeen({
            candidates: { candidates: [{ name: 'studio', address: 'studio.tail0000.ts.net', os: 'macOS', online: true, source: 'tailscale' }], notes: [] },
          }),
        )
        .expect(Locator.attr('data-fleet-join'))
        .toBeAbsent()
        .expect(Locator.attr('data-fleet-candidate', 'studio'))
        .toHaveCount(1)
        .click(Locator.attr('data-fleet-setup', 'studio'))
        .expectHas(Enroll.make())
        .resolve(Enroll, HostsMessage.JoinShown({ command: join, expiresAt: at + 600_000, now: at }))
        .expect(Locator.attr('data-fleet-join-target', 'studio'))
        .toHaveText('On studio, run:')
        .expect(Locator.inside(Locator.attr('data-fleet-join'), Locator.tag('pre')))
        .toHaveText(`${join} --id studio`)
        .click(Locator.text('Done'))
        .resolve(Tick, HostsMessage.Ticked({ now: at + 1_000 }))
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  it.effect('shows the join command with a countdown, copies it, names a suggested machine and renews it once it expires', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: [], now: at }))
        .resolve(
          LoadCandidates,
          HostsMessage.CandidatesSeen({
            candidates: { candidates: [{ name: 'studio', address: 'studio.tail0000.ts.net', os: 'macOS', online: true, source: 'tailscale' }], notes: [] },
          }),
        )
        .click(Locator.attr('data-fleet-add'))
        .expectHas(Enroll.make())
        .resolve(Enroll, HostsMessage.JoinShown({ command: join, expiresAt: at + 600_000, now: at }))
        .expect(Locator.inside(Locator.attr('data-fleet-join'), Locator.tag('pre')))
        .toHaveText(join)
        .expect(Locator.attr('data-fleet-join-expiry'))
        .toHaveText('Expires in 10:00 · joins under its hostname; --id <name> picks another')
        .expect(Locator.attr('data-fleet-join-loopback'))
        .toBeAbsent()
        .click(Locator.attr('data-fleet-join-copy'))
        .resolve(CopyJoin.make({ text: join }), HostsMessage.JoinCopied({ copied: true }))
        .expect(Locator.attr('data-fleet-join-copy'))
        .toHaveAttribute('aria-label', 'Copied')
        .click(Locator.attr('data-fleet-setup', 'studio'))
        .expect(Locator.attr('data-fleet-join-target', 'studio'))
        .toHaveText('On studio, run:')
        .expect(Locator.inside(Locator.attr('data-fleet-join'), Locator.tag('pre')))
        .toHaveText(`${join} --id studio`)
        .resolve(Tick, HostsMessage.Ticked({ now: at + 600_000 }))
        .expect(Locator.attr('data-fleet-join-expiry'))
        .toHaveText('Expired · issuing a new command…')
        .expectHas(Enroll.make())
        .resolve(Enroll, HostsMessage.JoinShown({ command: `${join}aa`, expiresAt: at + 1_200_000, now: at + 600_000 }))
        .expect(Locator.inside(Locator.attr('data-fleet-join'), Locator.tag('pre')))
        .toHaveText(`${join}aa --id studio`)
        .click(Locator.text('Done'))
        .expect(Locator.attr('data-fleet-join'))
        .toBeAbsent()
        .resolve(Tick, HostsMessage.Ticked({ now: at + 601_000 }))
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  it.effect('names the setting when the join command points at loopback, which no other machine reaches', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: [], now: at }))
        .resolve(LoadCandidates, HostsMessage.CandidatesSeen({ candidates: { candidates: [], notes: [] } }))
        .click(Locator.attr('data-fleet-add'))
        .resolve(Enroll, HostsMessage.JoinShown({ command: 'notre worker join ws://127.0.0.1:7341 --token 0f', expiresAt: at + 60_000, now: at }))
        .expect(Locator.attr('data-fleet-join-loopback'))
        .toHaveText(/can't reach this server: it listens on 127\.0\.0\.1 only.*notre config set fleet\.listen/u)
        .click(Locator.text('Done'))
        .resolve(Tick, HostsMessage.Ticked({ now: at + 1_000 }))
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  // Owner 2026-12-14: the loopback note only told him which command to type; the tailnet address is known, so one press fixes it.
  it.effect('fixes a loopback join command in one press when this machine has a tailnet address', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: [], now: at }))
        .resolve(LoadCandidates, HostsMessage.CandidatesSeen({ candidates: { candidates: [], notes: [], self: { name: 'box-a', address: '100.64.0.1' } } }))
        .click(Locator.attr('data-fleet-add'))
        .resolve(Enroll, HostsMessage.JoinShown({ command: 'notre worker join ws://127.0.0.1:7341 --token 0f', expiresAt: at + 60_000, now: at }))
        .expect(Locator.attr('data-fleet-join-loopback'))
        // Owner 2026-12-14: say that the button makes this server listen on its tailnet address, and where that comes from.
        .toHaveText(/listens on 127\.0\.0\.1 only\. 100\.64\.0\.1 is box-a's address on your tailnet \(from Tailscale\).*Listen on tailnet 100\.64\.0\.1$/u)
        .click(Locator.attr('data-fleet-join-listen', '100.64.0.1'))
        .expectHas(ListenAndEnroll.make({ address: '100.64.0.1' }))
        .resolve(ListenAndEnroll, HostsMessage.JoinShown({ command: join, expiresAt: at + 600_000, now: at }))
        .expect(Locator.attr('data-fleet-join-loopback'))
        .toBeAbsent()
        .click(Locator.text('Done'))
        .resolve(Tick, HostsMessage.Ticked({ now: at + 1_000 }))
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  // Writing plugins rule 7: two Fleet panels keep their own open row, drafts and join command.
  it.effect('two instances keep their own open row and join command', () =>
    Effect.gen(function* () {
      const one = yield* HtmlScene.make(HostsPanelNoDeps, {})
      const two = yield* HtmlScene.make(HostsPanelNoDeps, {})
      for (const s of [one, two])
        s.resolve(LoadHosts, HostsMessage.Seen({ hosts: roster, now: at }))
          .resolve(LoadTitles, untitled)
          .resolve(LoadReadings, unread)
      one
        .click(toggle('wsl-box'))
        .type(Locator.attr('data-fleet-note-input', 'wsl-box'), 'draft in one')
        .click(Locator.attr('data-fleet-add'))
        .resolve(LoadCandidates, HostsMessage.CandidatesSeen({ candidates: { candidates: [], notes: [] } }))
        .resolve(Enroll, HostsMessage.JoinShown({ command: join, expiresAt: at + 600_000, now: at }))
        .expect(Locator.attr('data-fleet-controls', 'wsl-box'))
        .toHaveCount(1)
      two
        .expect(Locator.attr('data-fleet-controls'))
        .toBeAbsent()
        .expect(Locator.attr('data-fleet-join'))
        .toBeAbsent()
        .click(toggle('wsl-box'))
        .expect(Locator.attr('data-fleet-note-input', 'wsl-box'))
        .toHaveValue('Windows; at most one suite')
      one.expect(Locator.attr('data-fleet-note-input', 'wsl-box')).toHaveValue('draft in one')
      one.click(Locator.text('Done')).resolve(Tick, HostsMessage.Ticked({ now: at + 1_000 }))
      for (const s of [one, two]) s.resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' })).expectNone()
    }),
  )
})

describe('fleet: the status bar count', () => {
  const chip = Locator.attr('data-fleet-chip', 'shown')

  it.effect('draws nothing with no host, then "connected/known · paused" that opens the Fleet panel', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FleetChipNoDeps, {})
      s.expectHas(PollHosts.make({ delayMillis: 0 }))
        .resolve(PollHosts, FleetChipMessage.Seen({ hosts: [] }))
        .expect(chip)
        .toBeAbsent()
        // An idle fleet is read again only when fleet.watch says a host changed, never on a timer.
        .expectNone()
        .check(current => assert.deepStrictEqual(current.subscriptions(), ['changes']))
        .subscription('changes', FleetChipMessage.Changed())
        .expectExact(PollHosts.make({ delayMillis: 0 }))
        .resolve(PollHosts, FleetChipMessage.Seen({ hosts: roster }))
        .expect(chip)
        .toHaveText('2/3 hosts · 1 paused')
        .expect(chip)
        .toHaveAttribute('data-tip', 'linux-tower · busy\nmac-mini · paused\nwsl-box · offline')
        .click(chip)
        .emitted(IslandEvents.OpenPanel({ kind: 'fleet.hosts', params: {} }))
        // A failed read retries later; a refused one stops asking.
        .subscription('changes', FleetChipMessage.Changed())
        .resolve(PollHosts, FleetChipMessage.Failed({ blocked: false }))
        .expect(chip)
        .toBeAbsent()
        .expectExact(PollHosts.make({ delayMillis: 30_000 }))
        .resolve(PollHosts, FleetChipMessage.Failed({ blocked: true }))
        .expectNone()
        .check(current => assert.deepStrictEqual(current.subscriptions(), []))
    }),
  )
})
