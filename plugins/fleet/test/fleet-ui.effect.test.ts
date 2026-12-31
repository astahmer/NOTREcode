import { Subscription } from '@effect/ui'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { hoverIntent } from '@notrecode/web-plugin/hover-intent'
import { Effect, Schema } from 'effect'
import { HostHours } from '../src/allowed-hours.ts'
import { FleetHost, fleetToolsUpdate, HostToolsReport, type HostToolsPlan, type HostToolsUpdate } from '../src/contracts.ts'
import { type HostAbsence, hostAbsence, type RefusalCause } from '../src/host-absence.ts'
import { FleetChipMessage, FleetChipNoDeps, RetryLater } from '../src/ui/fleet-chip.ts'
import {
  CheckTools,
  CopyCommand,
  EndUpdate,
  Enroll,
  ForgetHost,
  HostsMessage,
  HostsPanelNoDeps,
  ListenAndEnroll,
  LoadCandidates,
  LoadHosts,
  LoadReadings,
  LoadTitles,
  PlanUpdate,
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
const answer = populated?.fixtures.find(fixture => fixture.operation === 'fleet.machines')?.reply
const roster = Schema.decodeUnknownSync(Hosts)(answer?.ok === true ? answer.output : null).hosts

const toolsAnswer = populated?.fixtures.find(fixture => fixture.operation === 'fleet.hostTools')?.reply
const { hosts: reports, here: hereReport } = Schema.decodeUnknownSync(Schema.Struct({ hosts: Schema.Array(HostToolsReport), here: HostToolsReport }))(
  toolsAnswer?.ok === true ? toolsAnswer.output : null,
)

const host = (id: string) => Locator.attr('data-fleet-host', id)
const inHost = (id: string, locator: Locator.Locator) => Locator.inside(host(id), locator)
const toggle = (id: string) => inHost(id, Locator.attr('aria-controls', `fleet-controls-${id}`))
const edit = (id: string, editor: 'hours' | 'note') => inHost(id, Locator.attr('data-fleet-edit', editor))
const join = 'notre worker join ws://100.64.0.7:7341 --token 0f1e2d'
const untitled = HostsMessage.Titled({ titles: { 't-1': '' } })
const unread = HostsMessage.Read({ readings: {}, missed: [], at, local: null })
// The populated scene's own readings, keyed by the worker each one answers for (none: this machine).
const sceneReadings =
  populated?.fixtures.flatMap(fixture => {
    if (fixture.operation !== 'machine.status' || fixture.reply.ok !== true) return []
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
/** What the coordinator answers for a host that joined once and is away now. */
const away = (id: string, state: { readonly refused?: RefusalCause; readonly mayRejoin?: boolean }) =>
  hostAbsence({
    id,
    lastSeenAt: at - 3_600_000,
    refused: state.refused === undefined ? null : { cause: state.refused },
    mayRejoin: state.mayRejoin ?? false,
    url: 'ws://100.64.0.1:7350',
  })
const meter = (id: string, kind: string) => inHost(id, Locator.inside(Locator.attr('data-fleet-meter', kind), Locator.attr('data-fleet-meter-value')))

describe('fleet: declared as islands', () => {
  it('declares the panel kind and the status bar item as islands of the plugin', () => {
    assert.deepInclude(fleetHostsPanel, {
      _tag: 'PanelKind',
      id: 'fleet.machines',
      multiple: true,
      source: { _tag: 'Island', module: '@notrecode/fleet/ui/hosts-panel' },
    })
    assert.deepInclude(fleetChip, { _tag: 'SlotItem', slot: 'statusbar.items', source: { _tag: 'Island', module: '@notrecode/fleet/ui/fleet-chip' } })
  })

  it('declares every entry state, and the populated roster decodes as fleet.machines', () => {
    assert.deepStrictEqual(scenes.scenes.map(scene => scene.state).sort(), [
      'empty',
      'error',
      'loading',
      'phone',
      'phone',
      'phone',
      'populated',
      'populated',
      'populated',
      'populated',
    ])
    assert.deepStrictEqual(
      roster.map(entry => entry.status),
      ['busy', 'paused', 'offline', 'offline'],
    )
  })
})

describe('fleet: a dash in the Fleet panel', () => {
  const [linux] = roster
  if (linux === undefined) throw new Error('the populated scene has no host')
  const machine = { ...linux, id: 'my-machine', name: 'my-machine', status: 'online' as const, outstanding: 0, threads: [], usedOverSsh: null }
  const readingOf = (unavailable?: ReadonlyArray<{ readonly probe: string; readonly reason: string; readonly hint: string }>) =>
    Schema.decodeUnknownSync(HostsMessage)({
      _tag: 'Read',
      readings: {
        'my-machine': {
          host: { name: 'my-machine', cores: 10 },
          cpuPercent: null,
          load: null,
          memory: null,
          disk: { totalBytes: 100, availableBytes: 40 },
          ...(unavailable === undefined ? {} : { unavailable }),
        },
      },
      missed: [],
      at,
      local: null,
    })
  const lines = inHost('my-machine', Locator.attr('data-fleet-meter-missing'))

  it.effect('says why on hover, and in one line per reason where there is no hover', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: [machine], now: at }))
        .resolve(LoadReadings, readingOf([{ probe: 'cpu', reason: 'sysctl could not be started', hint: 'Check that `sysctl` answers.' }]))
        .expect(meter('my-machine', 'memory'))
        .toHaveText('—')
        .expect(meter('my-machine', 'memory'))
        .toHaveAttribute('data-tip', 'sysctl could not be started. Check that sysctl answers.')
        .expect(meter('my-machine', 'disk'))
        .toHaveText('60%')
        .expect(lines)
        .toHaveText('CPU, Memory and Load: sysctl could not be started. Check that sysctl answers.')
        // A failed poll polls no more.
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'done' }))
    }),
  )

  it.effect('names the update when an older worker sends no reason, and shows a dash for the slots of a paused machine', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: [{ ...machine, status: 'paused', paused: true }], now: at }))
        .resolve(LoadReadings, readingOf())
        .expect(meter('my-machine', 'load'))
        .toHaveAttribute('data-tip', 'That machine sent no number and did not say why. Update NOTREcode on it to see the reason.')
        .expect(meter('my-machine', 'slots'))
        .toHaveText('—')
        .expect(lines)
        .toHaveCount(2)
        // A failed poll polls no more.
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'done' }))
    }),
  )
})

describe('fleet: the Fleet panel', () => {
  it.effect('lists each host with its status, resources, work and note, and says when none joined', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.expectHas(LoadHosts.make({ delayMillis: 0 }))
        .expect(Locator.text('Loading machines…'))
        .toHaveCount(1)
        .resolve(LoadHosts, HostsMessage.Seen({ hosts: roster, now: at }))
        .expectHas(LoadTitles.make({ ids: ['t-1'] }))
        .resolve(LoadTitles, HostsMessage.Titled({ titles: { 't-1': 'Shard the web system tests' } }))
        .resolve(LoadReadings, unread)
        .expect(Locator.attr('data-fleet-count'))
        .toHaveText('4 machines · 2 connected · 1 paused')
        // A contributor connected a machine and asked whether it was unused by default: the page answers it.
        .expect(Locator.attr('data-fleet-usage'))
        .toHaveText(/only the work you send.*notre tests run.*notre fleet run.*agents’ own tests included, stays on this machine/)
        .expect(inHost('linux-tower', Locator.attr('data-fleet-status')))
        .toHaveText('Busy · 1 free')
        .expect(inHost('linux-tower', Locator.attr('data-fleet-seen')))
        .toHaveText('Last seen now')
        .expect(inHost('linux-tower', Locator.attr('data-fleet-threads')))
        .toHaveText('Working on Shard the web system tests')
        .expect(inHost('mac-mini', Locator.attr('data-fleet-status')))
        .toHaveText('Paused · 2h left')
        .expect(inHost('wsl-box', Locator.attr('data-fleet-status')))
        .toHaveText('Not set up')
        .expect(inHost('wsl-box', Locator.attr('data-fleet-seen')))
        .toHaveText('Never seen')
        .expect(inHost('wsl-box', Locator.attr('data-fleet-name')))
        .toHaveText('WSL box')
        .expect(inHost('wsl-box', Locator.attr('data-fleet-note')))
        .toHaveText('Windows; at most one suite')
        // The poll that keeps the list true ends on a failure, which polls no more.
        .expectExact(LoadHosts.make({ delayMillis: 5_000 }))
        .resolve(LoadHosts, HostsMessage.Seen({ hosts: [], now: at }))
        .expect(Locator.attr('data-fleet-state', 'empty'))
        .toHaveText('No machine has joined yet. Add a machine, then send it threads, tests and commands.')
        .expect(Locator.attr('data-fleet-usage'))
        .toBeAbsent()
        .resolve(LoadCandidates, HostsMessage.CandidatesSeen({ candidates: { candidates: [], notes: [] } }))
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'no coordinator runs on this server — retry, or ⌘K › Traces to see why' }))
        .expect(Locator.attr('data-fleet-state', 'error'))
        .toHaveText('no coordinator runs on this server — retry, or ⌘K › Traces to see why')
        .expectNone()
    }),
  )

  it.effect('a failed first read says why, and nothing still says the hosts are loading', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Failed({ message: 'boom' }))
      s.expect(Locator.attr('data-fleet-state', 'error')).toHaveText(/^Couldn’t read the machines\. Nothing was changed\.\s*Boom\.\s*Retry$/u)
      s.expect(Locator.text('Loading machines…')).toBeAbsent()
      s.click(HtmlLocator.role('button', { name: 'Retry' })).expectExact(LoadHosts.make({ delayMillis: 0 }))
      s.expect(Locator.attr('data-fleet-state', 'error')).toBeAbsent()
      s.expect(Locator.text('Loading machines…')).toExist()
      s.resolve(LoadHosts, HostsMessage.Failed({ message: 'boom' }))
    }),
  )

  it.effect('says what a host with no worker runs for the landing queue, not just offline', () =>
    Effect.gen(function* () {
      const landing = roster.map(entry =>
        entry.id === 'wsl-box'
          ? { ...entry, lastSeenAt: at - 3_600_000, absence: away('wsl-box', { mayRejoin: true }), landing: [{ lane: 2, bookmark: 'l-port-claim' }] }
          : entry,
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

  it.effect('says when an offline host was last used over ssh, so offline does not read as unused', () =>
    Effect.gen(function* () {
      const used = roster.map(entry =>
        entry.id === 'wsl-box'
          ? { ...entry, lastSeenAt: at - 86_400_000, absence: away('wsl-box', { mayRejoin: true }), usedOverSsh: { at: at - 300_000, what: 'tests' as const } }
          : entry,
      )
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: used, now: at }))
        .resolve(LoadTitles, untitled)
        .resolve(LoadReadings, unread)
        .expect(inHost('wsl-box', Locator.attr('data-fleet-status')))
        .toHaveText('Offline · no answer')
        .expect(inHost('wsl-box', Locator.attr('data-fleet-ssh-use')))
        .toHaveText(/^Used over ssh for tests · 5 ?m/)
        .expect(inHost('mac-mini', Locator.attr('data-fleet-ssh-use')))
        .toBeAbsent()
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
    }),
  )

  it.effect('says why each absent host is offline, with its age once and a command to copy', () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<{ readonly absence: HostAbsence; readonly badge: string; readonly command: string }> = [
        { absence: away('wsl-box', { mayRejoin: true }), badge: 'Offline · no answer', command: 'notre worker join ws://100.64.0.1:7350 --id wsl-box' },
        { absence: away('wsl-box', {}), badge: 'Needs enrolling', command: 'notre fleet enroll --worker-id wsl-box' },
        { absence: away('wsl-box', { refused: 'signed-out', mayRejoin: true }), badge: 'Needs enrolling', command: 'notre fleet enroll --worker-id wsl-box' },
        { absence: away('wsl-box', { refused: 'worker-outdated', mayRejoin: true }), badge: 'Needs an update', command: 'notre update' },
        { absence: away('wsl-box', { refused: 'server-outdated', mayRejoin: true }), badge: 'Server needs an update', command: 'notre update' },
      ]
      for (const { absence, badge, command } of cases) {
        const absent = roster.map(entry => (entry.id === 'wsl-box' ? { ...entry, lastSeenAt: at - 86_400_000, absence } : entry))
        const note = inHost('wsl-box', Locator.attr('data-fleet-absence', absence.cause))
        const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
        s.resolve(LoadHosts, HostsMessage.Seen({ hosts: absent, now: at }))
          .resolve(LoadTitles, untitled)
          .resolve(LoadReadings, unread)
          .expect(inHost('wsl-box', Locator.attr('data-fleet-status')))
          .toHaveText(badge)
          .expect(inHost('wsl-box', Locator.attr('data-fleet-seen')))
          .toHaveText('Last seen 1d ago')
          // The advice opens with the row, so every closed row keeps the same height.
          .expect(note)
          .toBeAbsent()
          .click(toggle('wsl-box'))
          .expect(note)
          .toHaveText(new RegExp(absence.sentence, 'u'))
          .expect(Locator.inside(note, Locator.tag('pre')))
          .toHaveText(command)
          .click(Locator.inside(note, Locator.attr('data-fleet-absence-copy')))
          .resolve(CopyCommand.make({ text: command, host: 'wsl-box' }), HostsMessage.Copied({ copied: true, host: 'wsl-box' }))
          .expect(Locator.inside(note, Locator.attr('data-fleet-absence-copy')))
          .toHaveAttribute('aria-label', 'Copied')
          .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
      }
    }),
  )

  it.effect('gives no advice for a paused host that is away, and none for a connected one', () =>
    Effect.gen(function* () {
      const held = roster.map(entry => (entry.id === 'wsl-box' ? { ...entry, paused: true } : entry))
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: held, now: at }))
        .resolve(LoadTitles, untitled)
        .resolve(LoadReadings, unread)
        .expect(inHost('wsl-box', Locator.attr('data-fleet-status')))
        .toHaveText('Paused until resumed')
        .click(toggle('wsl-box'))
        .expect(Locator.attr('data-fleet-absence'))
        .toBeAbsent()
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
    }),
  )

  it.effect('says the allowed hours of a host outside them instead of Offline, and still warns when it needs a person', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: roster, now: at }))
        .resolve(LoadTitles, untitled)
        .resolve(LoadReadings, unread)
        .expect(inHost('family-mac', Locator.attr('data-fleet-status')))
        .toHaveText('Outside its hours')
        .click(toggle('family-mac'))
        .expect(inHost('family-mac', Locator.attr('data-fleet-absence')))
        .toBeAbsent()
        .expect(inHost('family-mac', Locator.attr('data-fleet-hours-line')))
        .toHaveText('00:00–08:00')
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))

      const outdated = roster.map(entry =>
        entry.id === 'family-mac' ? { ...entry, absence: away('family-mac', { refused: 'worker-outdated', mayRejoin: true }) } : entry,
      )
      const warned = yield* HtmlScene.make(HostsPanelNoDeps, {})
      warned
        .resolve(LoadHosts, HostsMessage.Seen({ hosts: outdated, now: at }))
        .resolve(LoadTitles, untitled)
        .resolve(LoadReadings, unread)
        .expect(inHost('family-mac', Locator.attr('data-fleet-status')))
        .toHaveText('Needs an update')
        .click(Locator.attr('data-fleet-quick-update', 'family-mac'))
        .expect(inHost('family-mac', Locator.attr('data-fleet-absence', 'worker-outdated')))
        .toHaveText(/notre update/)
        .expect(inHost('family-mac', Locator.attr('data-fleet-hours-line')))
        .toHaveText('00:00–08:00')
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
    }),
  )

  it.effect('marks a host as not for threads, and shows which of the two it is', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      const pick = (value: string) => inHost('family-mac', Locator.attr('data-fleet-takes-threads', value))
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: roster, now: at }))
        .resolve(LoadTitles, untitled)
        .resolve(LoadReadings, unread)
        .click(toggle('family-mac'))
        .click(pick('false'))
        .resolve(SetHost.make({ input: { host: 'family-mac', takesThreads: false } }), HostsMessage.Failed({ message: 'kept' }))
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
    }),
  )

  it.effect('sets the hours a host may work, keeping its days and time zone, and lifts them', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: roster, now: at }))
        .resolve(LoadTitles, untitled)
        .resolve(LoadReadings, unread)
        .click(toggle('family-mac'))
        .expect(inHost('family-mac', Locator.attr('data-fleet-hours', 'from')))
        .toBeAbsent()
        .click(edit('family-mac', 'hours'))
        .expect(inHost('family-mac', Locator.attr('data-fleet-hours', 'from')))
        .toHaveValue('00:00')
        .expect(inHost('family-mac', Locator.attr('data-fleet-hours-note')))
        .toHaveText('every day, Europe/Paris time')
        .expect(inHost('family-mac', Locator.attr('data-fleet-hours-save')))
        .toBeDisabled()
        .type(inHost('family-mac', Locator.attr('data-fleet-hours', 'to')), '07:30')
        .click(inHost('family-mac', Locator.attr('data-fleet-hours-save')))
        .resolve(
          SetHost.make({ input: { host: 'family-mac', hours: { days: HostHours.days, from: '00:00', to: '07:30', timeZone: 'Europe/Paris' } } }),
          HostsMessage.Failed({ message: 'kept' }),
        )
        // Saving folds the editor; opened again it lifts the hours.
        .expect(inHost('family-mac', Locator.attr('data-fleet-hours-save')))
        .toBeAbsent()
        .click(edit('family-mac', 'hours'))
        .click(inHost('family-mac', Locator.attr('data-fleet-hours-lift')))
        .resolve(SetHost.make({ input: { host: 'family-mac', hours: null } }), HostsMessage.Failed({ message: 'kept' }))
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
        .toHaveText('5 machines · 3 connected · 1 paused')
        .expect(meter('linux-tower', 'cpu'))
        .toHaveText('93%')
        .expect(meter('linux-tower', 'load'))
        .toHaveText('15.1/16')
        .expect(meter('linux-tower', 'slots'))
        .toHaveText('3/4')
        .expect(meter('mac-mini', 'disk'))
        .toHaveText('97%')
        .expect(meter('mac-mini', 'memory'))
        .toHaveText('56%')
        // One scale: green, amber from 80 %, red from 90 %; busy slots are work, not trouble.
        .expect(inHost('linux-tower', Locator.inside(Locator.attr('data-fleet-meter', 'cpu'), Locator.attr('data-tone', 'danger'))))
        .toExist()
        .expect(inHost('linux-tower', Locator.inside(Locator.attr('data-fleet-meter', 'slots'), Locator.attr('data-tone', 'accent'))))
        .toExist()
        .expect(inHost('mac-mini', Locator.inside(Locator.attr('data-fleet-meter', 'memory'), Locator.attr('data-tone', 'success'))))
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

  it.effect('keeps two minutes per machine and leaves a gap for a missed poll instead of repeating stale CPU', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      const samples = (kind: string, state: string) => Locator.inside(Locator.attr('data-fleet-history', kind), Locator.attr('data-fleet-sample', state))
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: roster, now: at }))
        .resolve(LoadTitles, untitled)
        .resolve(LoadReadings, read)
        .expect(inHost('linux-tower', Locator.attr('data-fleet-history')))
        .toHaveCount(5)
        .expect(Locator.inside(Locator.attr('data-fleet-local'), Locator.attr('data-fleet-history')))
        .toHaveCount(5)
        .expect(Locator.inside(Locator.attr('data-fleet-local'), samples('slots', 'gap')))
        .toHaveCount(24)
        .resolve(LoadHosts, HostsMessage.Seen({ hosts: roster, now: at + 5_000 }))
        .resolve(LoadReadings, readAt({ answered: ['mac-mini'], missed: ['linux-tower'], at: at + 5_000 }))
        .expect(inHost('linux-tower', samples('cpu', 'known')))
        .toHaveCount(1)
        .expect(inHost('linux-tower', samples('slots', 'known')))
        .toHaveCount(2)
        .expect(inHost('mac-mini', samples('cpu', 'known')))
        .toHaveCount(2)
        .resolve(LoadHosts, HostsMessage.Seen({ hosts: roster, now: at + 120_000 }))
        .resolve(LoadReadings, readAt({ answered: ['linux-tower', 'mac-mini'], missed: [], at: at + 120_000 }))
        .expect(inHost('linux-tower', samples('cpu', 'known')))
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
        .click(Locator.attr('data-fleet-more', 'wsl-box'))
        .childEmit(Menu, 'fleet-menu-more-wsl-box', MenuEvents.Picked({ value: 'rename' }))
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
        .click(Locator.attr('data-fleet-more', 'wsl-box'))
        .childEmit(Menu, 'fleet-menu-more-wsl-box', MenuEvents.Picked({ value: 'pause' }))
        .resolve(SetHost.make({ input: { host: 'wsl-box', pauseMinutes: 0 } }), HostsMessage.Changed())
        .click(edit('wsl-box', 'note'))
        .type(Locator.attr('data-fleet-note-input', 'wsl-box'), 'Windows; never lands')
        .click(Locator.attr('data-fleet-note-save', 'wsl-box'))
        .resolve(SetHost.make({ input: { host: 'wsl-box', note: 'Windows; never lands' } }), HostsMessage.Changed())
        .click(toggle('mac-mini'))
        .expect(Locator.attr('data-fleet-controls', 'wsl-box'))
        .toBeAbsent()
        .click(Locator.attr('data-fleet-quick-resume', 'mac-mini'))
        .resolve(SetHost.make({ input: { host: 'mac-mini', resume: true } }), HostsMessage.Changed())
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  it.effect('pauses a host for as long as asked and resumes it from its row, without opening it, and offers no Pause to one that never joined', () =>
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
        .expect(Locator.attr('data-fleet-pause'))
        .toHaveCount(4)
        .childEmit(Menu, 'fleet-menu-pause-linux-tower', MenuEvents.Picked({ value: '480' }))
        .resolve(SetHost.make({ input: { host: 'linux-tower', pauseMinutes: 480 } }), HostsMessage.Changed())
        .expect(Locator.attr('data-fleet-pause'))
        .toBeAbsent()
        .expect(Locator.attr('data-fleet-controls', 'linux-tower'))
        .toBeAbsent()
        .click(Locator.attr('data-fleet-quick-resume', 'mac-mini'))
        .resolve(SetHost.make({ input: { host: 'mac-mini', resume: true } }), HostsMessage.Changed())
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  it.effect('tells a machine that does not answer from one outside its hours by its words, its color and its button', () =>
    Effect.gen(function* () {
      const gone = [...roster, ...roster.filter(entry => entry.id === 'family-mac').map(entry => ({ ...entry, id: 'gone-mac', name: 'Gone Mac', hours: null }))]
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: gone, now: at }))
        .resolve(LoadTitles, untitled)
        .resolve(LoadReadings, unread)
        .expect(inHost('gone-mac', Locator.attr('data-fleet-status')))
        .toHaveText('Offline · no answer')
        .expect(inHost('gone-mac', Locator.attr('data-fleet-status')))
        .toHaveAttribute('data-tone', 'danger')
        .expect(Locator.attr('data-fleet-quick-reconnect', 'gone-mac'))
        .toExist()
        .expect(inHost('family-mac', Locator.attr('data-fleet-status')))
        .toHaveText('Outside its hours')
        .expect(inHost('family-mac', Locator.attr('data-fleet-status')))
        .toHaveAttribute('data-tone', 'muted')
        // It gets no work now, so a Pause on its row would change nothing; the dots still have it.
        .expect(Locator.attr('data-fleet-quick-pause', 'family-mac'))
        .toBeAbsent()
        .click(toggle('family-mac'))
        .expect(Locator.attr('data-fleet-controls', 'family-mac'))
        .toExist()
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  it.effect('gives a machine that needs a person its next step on the row: Set up shows its command there, Reconnect opens the advice', () =>
    Effect.gen(function* () {
      const gone = roster.map(entry => (entry.id === 'family-mac' ? { ...entry, hours: null } : entry))
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: gone, now: at }))
        .resolve(LoadTitles, untitled)
        .resolve(LoadReadings, unread)
        .click(Locator.attr('data-fleet-quick-reconnect', 'family-mac'))
        .expect(inHost('family-mac', Locator.attr('data-fleet-absence', 'not-running')))
        .toExist()
        .click(Locator.attr('data-fleet-quick-set-up', 'wsl-box'))
        .resolve(Enroll, HostsMessage.JoinShown({ command: join, expiresAt: at + 600_000, now: at }))
        .expect(Locator.attr('data-fleet-join'))
        .toHaveCount(1)
        .expect(inHost('wsl-box', Locator.inside(Locator.attr('data-fleet-join'), Locator.tag('pre'))))
        .toHaveText(`${join} --id wsl-box`)
        .click(Locator.attr('data-fleet-quick-set-up', 'wsl-box'))
        .expect(Locator.attr('data-fleet-join'))
        .toBeAbsent()
        .resolve(Tick, HostsMessage.Ticked({ now: at + 1_000 }))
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
        .click(Locator.attr('data-fleet-more', 'wsl-box'))
        .childEmit(Menu, 'fleet-menu-more-wsl-box', MenuEvents.Picked({ value: 'forget' }))
        .resolve(
          ForgetHost.make({ host: 'wsl-box', confirm: false }),
          HostsMessage.ForgetPreviewed({ host: 'wsl-box', summary: 'Forget WSL box (wsl-box)? Its note goes too.' }),
        )
        .expect(Locator.attr('data-fleet-forget-preview', 'wsl-box'))
        .toHaveText('Forget WSL box (wsl-box)? Its note goes too.RemoveCancel')
        .click(Locator.attr('data-fleet-forget-confirm', 'wsl-box'))
        .resolve(ForgetHost.make({ host: 'wsl-box', confirm: true }), HostsMessage.Changed())
        .expect(Locator.attr('data-fleet-controls'))
        .toBeAbsent()
        .resolve(LoadHosts, HostsMessage.Seen({ hosts: roster.filter(entry => entry.id !== 'wsl-box'), now: at }))
        .resolve(LoadReadings, unread)
        .click(Locator.attr('data-fleet-more', 'linux-tower'))
        .childEmit(Menu, 'fleet-menu-more-linux-tower', MenuEvents.Picked({ value: 'forget' }))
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
        .resolve(CopyCommand.make({ text: join, host: null }), HostsMessage.Copied({ copied: true, host: null }))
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

  it.effect('says in short words on its closed row that tools need attention, and lists each once with its next step behind its line', () =>
    Effect.gen(function* () {
      const [tower] = reports
      if (tower === undefined) return assert.fail('the scene has no tools')
      // The page fetches the card's code while the pointer rests; a scene rests by message.
      yield* hoverIntent.loadPreviewCard
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      const inTower = (locator: Locator.Locator) => inHost('linux-tower', locator)
      const tool = (name: string) => inTower(Locator.attr('data-fleet-tool', name))
      const line = (name: string) => Locator.inside(tool(name), Locator.attr('aria-expanded'))
      const step = (name: string) => Locator.inside(tool(name), Locator.attr('data-fleet-tool-step', name))
      const card = (name: string) => Locator.attr('data-fleet-tool-card', name)
      const age = inTower(Locator.attr('data-fleet-tools-age'))
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: roster, now: at, tools: reports, here: hereReport }))
        .resolve(LoadTitles, untitled)
        .resolve(LoadReadings, unread)
        .expect(inTower(Locator.attr('data-fleet-tool-line')))
        .toHaveText('2 tools need attention')
        .expect(inHost('mac-mini', Locator.attr('data-fleet-tool-line')))
        .toHaveText('Low disk')
        .expect(inHost('family-mac', Locator.attr('data-fleet-tool-line')))
        .toBeAbsent()
        .click(toggle('linux-tower'))
        .resolve(CheckTools, HostsMessage.ToolsSeen({ reports: [tower], asked: null, now: at }))
        // Opened, each thing is said once: what it does and what needs attention left the row for their parts.
        .expect(inTower(Locator.attr('data-fleet-threads')))
        .toBeAbsent()
        .expect(inTower(Locator.attr('data-fleet-tool-line')))
        .toBeAbsent()
        .expect(inTower(Locator.attr('data-fleet-now', 'Over ssh')))
        .toExist()
        .expect(inTower(Locator.attr('data-fleet-slots')))
        .toHaveText('3 of 4 slots')
        .expect(inTower(Locator.attr('data-fleet-fact', 'System')))
        .toHaveText('linux x64 · 16 cpus')
        .expect(age)
        .toHaveText('Checked 25m ago')
        .expect(inTower(Locator.attr('data-fleet-tools-waiting', 'fleet-work')))
        .toHaveText(/It is running fleet work\./)
        .expect(line('git'))
        .toHaveText('git2.43.0needs 2.45.0')
        .expect(line('jj'))
        .toHaveText('jj0.47.1studio has 0.48.0')
        .expect(tool('bun'))
        .toBeAbsent()
        .expect(inTower(Locator.attr('data-fleet-tools-fine')))
        .toHaveText('7 more are fine')
        .click(inTower(Locator.attr('data-fleet-tools-fine')))
        .expect(tool('bun'))
        .toHaveText('bunNot installednot needed')
        .expect(tool('node'))
        .toHaveText('node24.22.3works from 24.22.3')
        // A finger never opens the card; a pointer that rests does, and a press unfolds the step in its place.
        .fire(line('jj'), 'mouseenter')
      s.subscription(Subscription.keyOf('hover-capable'), HostsMessage.HoverCapable({ yes: true }))
      s.fire(line('jj'), 'mouseenter')
      s.subscription(Subscription.keyOf('fleet-tool-rest', 'jj'), HostsMessage.ToolRested({ tool: 'jj' }))
      s.expect(card('jj'))
        .toHaveText(/^Work that uses jj is not sent there\./)
        .click(line('jj'))
        .expect(card('jj'))
        .toBeAbsent()
        .expect(step('jj'))
        .toExist()
        .click(line('git'))
        .expect(step('jj'))
        .toBeAbsent()
        .click(Locator.inside(step('git'), Locator.attr('data-fleet-tool-copy')))
        .resolve(CopyCommand, HostsMessage.Copied({ copied: true, host: 'linux-tower git' }))
        .expect(Locator.inside(step('git'), Locator.attr('data-fleet-tool-copy')))
        .toHaveAttribute('aria-label', 'Copied')
        .click(inTower(Locator.attr('data-fleet-tools-check')))
        .expect(age)
        .toHaveText('Checked 25m ago · checking now…')
        .resolve(CheckTools, HostsMessage.ToolsSeen({ reports: [{ ...tower, checkedAt: at, waiting: null }], asked: 'linux-tower', now: at }))
        .expect(age)
        .toHaveText('Checked just now')
        // An absent machine keeps its place in the list, says why nothing is known, and offers no check nobody would answer.
        .click(toggle('family-mac'))
        .expect(inHost('family-mac', Locator.attr('data-fleet-tools-waiting', 'offline')))
        .toHaveCount(1)
        .expect(inHost('family-mac', Locator.attr('data-fleet-tools-check')))
        .toBeAbsent()
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  it.effect('never counts a tool that was not read among the fine ones', () =>
    Effect.gen(function* () {
      const [tower] = reports
      if (tower === undefined) return assert.fail('the scene has no tools')
      const notRead = tower.tools.map(tool => ({
        ...tool,
        ...(tool.tool === 'perl' ? { finding: 'unknown' as const, sentence: 'perl was not read.' } : { finding: 'ok' as const }),
        severity: 'none' as const,
        next: null,
        command: null,
      }))
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      const seen = [{ ...tower, tools: notRead }]
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: roster, now: at, tools: seen }))
        .resolve(LoadTitles, untitled)
        .resolve(LoadReadings, unread)
        .expect(inHost('linux-tower', Locator.attr('data-fleet-tool-line')))
        .toBeAbsent()
        .click(toggle('linux-tower'))
        .resolve(CheckTools, HostsMessage.ToolsSeen({ reports: seen, asked: null, now: at }))
        .expect(inHost('linux-tower', Locator.attr('data-fleet-tools-fine')))
        .toHaveText('8 more are fine')
        .expect(inHost('linux-tower', Locator.attr('data-fleet-tool', 'perl')))
        .toHaveText('perlUnknown')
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
        .click(edit('wsl-box', 'note'))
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
        .click(edit('wsl-box', 'note'))
        .expect(Locator.attr('data-fleet-note-input', 'wsl-box'))
        .toHaveValue('Windows; at most one suite')
      one.expect(Locator.attr('data-fleet-note-input', 'wsl-box')).toHaveValue('draft in one')
      one.click(Locator.text('Done')).resolve(Tick, HostsMessage.Ticked({ now: at + 1_000 }))
      for (const s of [one, two]) s.resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' })).expectNone()
    }),
  )
})

describe('fleet: updating tools from the panel', () => {
  const [tower, mini] = reports
  if (tower === undefined || mini === undefined) throw new Error('the scene has no tools')
  const inTower = (locator: Locator.Locator) => inHost('linux-tower', locator)
  const plan = (over: Partial<HostToolsPlan> = {}): HostToolsPlan => ({
    host: 'linux-tower',
    name: 'Linux tower',
    checkedAt: at,
    blocked: null,
    busy: null,
    steps: [
      {
        tool: 'jj',
        command: 'cargo install --locked jj-cli@0.48.0',
        by: 'notrecode',
        manager: 'cargo',
        from: '0.47.1',
        to: '0.48.0',
        undo: 'cargo install --locked jj-cli@0.47.1',
        needsBytes: 0,
        note: '',
        rule: 'the same as studio',
      },
      {
        tool: 'git',
        command: 'sudo apt-get install --only-upgrade -y git',
        by: 'person',
        manager: 'apt-get',
        from: '2.43.0',
        to: null,
        undo: null,
        needsBytes: 0,
        note: 'It needs the password of an administrator there.',
        rule: '2.45.0 or newer works',
      },
    ],
    ...over,
  })
  const answered = (planId: string, over: Partial<typeof fleetToolsUpdate.output.Type> = {}) => ({
    planId,
    started: false,
    machines: [plan()],
    summary: '',
    ...over,
  })
  const updateOf = (over: Partial<HostToolsUpdate> = {}): HostToolsUpdate => ({
    host: 'linux-tower',
    group: null,
    askedAt: at,
    endedAt: null,
    state: 'running',
    sentence: null,
    stopping: false,
    steps: [
      {
        tool: 'jj',
        from: '0.47.1',
        to: '0.48.0',
        command: 'cargo install',
        undo: 'cargo install --locked jj-cli@0.47.1',
        state: 'running',
        found: null,
        problem: null,
      },
    ],
    ...over,
  })
  const [step] = updateOf().steps
  if (step === undefined) throw new Error('an update has a step')
  const withUpdate = (update: HostToolsUpdate) => reports.map(report => (report.host === update.host ? { ...report, update } : report))
  const seen = (tools: ReadonlyArray<HostToolsReport>) => HostsMessage.Seen({ hosts: roster, now: at, tools, here: hereReport })
  /** The panel with the roster and these tools read; `open` has its row opened too. */
  const panel = Effect.fnUntraced(function* (tools: ReadonlyArray<HostToolsReport>, open?: string) {
    const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
    s.resolve(LoadHosts, seen(tools)).resolve(LoadTitles, untitled).resolve(LoadReadings, read)
    if (open !== undefined) s.click(toggle(open)).resolve(CheckTools, HostsMessage.ToolsSeen({ reports: tools, asked: null, now: at }))

    return s
  })

  it.effect('shows the plan in the place of the list, and starts exactly that plan on one confirm', () =>
    Effect.gen(function* () {
      const s = yield* panel(reports, 'linux-tower')
      const planned = (tool: string) => inTower(Locator.attr('data-fleet-plan-step', tool))
      s.click(inTower(Locator.attr('data-fleet-update-ask')))
        .expect(inTower(Locator.attr('data-fleet-plan-reading')))
        .toExist()
        .expect(inTower(Locator.attr('data-fleet-plan-approve')))
        .toBeAbsent()
        .resolve(PlanUpdate.make({ host: 'linux-tower', approve: null }), HostsMessage.Planned({ host: 'linux-tower', approved: false, plan: answered('p1') }))
        .expect(planned('jj'))
        .toHaveText('jj0.47.1 → 0.48.0with cargo · the same as studio · can be put back')
        // What needs a password names its command, and is not in the count.
        .expect(planned('git'))
        .toHaveText(/^git2\.43\.0you do this oneIt needs the password.*sudo apt-get install/u)
        .expect(inTower(Locator.attr('data-fleet-plan-approve')))
        .toHaveText('Update 1 tool')
        .expect(inTower(Locator.attr('data-fleet-tools')))
        .toBeAbsent()
        .click(inTower(Locator.attr('data-fleet-plan-approve')))
        .expect(inTower(Locator.attr('data-fleet-plan-approve')))
        .toBeDisabled()
        // Something changed on the machine meanwhile: nothing starts, the new plan asks again.
        .resolve(PlanUpdate.make({ host: 'linux-tower', approve: 'p1' }), HostsMessage.Planned({ host: 'linux-tower', approved: true, plan: answered('p2') }))
        .expect(inTower(Locator.attr('data-fleet-plan-changed')))
        .toHaveText(/nothing was started/)
        .click(inTower(Locator.attr('data-fleet-plan-approve')))
        .resolve(
          PlanUpdate.make({ host: 'linux-tower', approve: 'p2' }),
          HostsMessage.Planned({ host: 'linux-tower', approved: true, plan: answered('p2', { started: true }) }),
        )
        .expect(inTower(Locator.attr('data-fleet-plan')))
        .toBeAbsent()
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  it.effect('a plan nobody confirms changes nothing, and a refused read says why', () =>
    Effect.gen(function* () {
      const s = yield* panel(reports, 'linux-tower')
      s.click(inTower(Locator.attr('data-fleet-update-ask')))
        .resolve(PlanUpdate, HostsMessage.Planned({ host: 'linux-tower', approved: false, plan: answered('p1') }))
        .click(inTower(Locator.attr('data-fleet-plan-close')))
        .expect(inTower(Locator.attr('data-fleet-tools')))
        .toExist()
        .click(inTower(Locator.attr('data-fleet-update-ask')))
        .resolve(PlanUpdate, HostsMessage.PlanFailed({ message: 'linux-tower was not read yet' }))
        .expect(inTower(Locator.attr('data-fleet-plan')))
        .toBeAbsent()
        .expect(Locator.attr('data-fleet-state', 'error'))
        .toHaveText('linux-tower was not read yet')
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  it.effect('says what a waiting update waits for, cancels it, and ends a running one after its tool', () =>
    Effect.gen(function* () {
      const waiting = withUpdate(updateOf({ state: 'waiting', sentence: 'Waits: it is running fleet work.', steps: [{ ...step, state: 'waiting' }] }))
      const s = yield* panel(waiting)
      s.expect(inTower(Locator.attr('data-fleet-update-line')))
        .toHaveText('Update waits: it is running fleet work')
        .click(toggle('linux-tower'))
        .resolve(CheckTools, HostsMessage.ToolsSeen({ reports: waiting, asked: null, now: at }))
        .expect(inTower(Locator.attr('data-fleet-update', 'waiting')))
        .toHaveText(/^Update waitsCancelIt is running fleet work\. It takes no new work until the update is done\./u)
        .expect(inTower(Locator.attr('data-fleet-tools')))
        .toBeAbsent()
        .click(inTower(Locator.attr('data-fleet-update-stop')))
        .resolve(EndUpdate.make({ hosts: ['linux-tower'] }), HostsMessage.Changed())
        .resolve(LoadHosts, seen(withUpdate(updateOf())))
        .resolve(LoadReadings, read)
        .expect(inTower(Locator.attr('data-fleet-update-step', 'jj')))
        .toHaveText('jj0.47.1 → 0.48.0updating…')
        // Its only tool runs: a stop would stop nothing.
        .expect(inTower(Locator.attr('data-fleet-update-stop')))
        .toBeAbsent()
        .resolve(LoadHosts, seen(withUpdate(updateOf({ steps: [step, { ...step, tool: 'git', state: 'waiting' }] }))))
        .resolve(LoadReadings, read)
        .expect(inTower(Locator.attr('data-fleet-update-stop')))
        .toHaveText('Stop after this one')
        // Its machine went away meanwhile: unknown, never called failed.
        .resolve(LoadHosts, seen(withUpdate(updateOf({ steps: [{ ...step, state: 'unknown' }] }))))
        .resolve(LoadReadings, read)
        .expect(inTower(Locator.attr('data-fleet-update-step', 'jj')))
        .toHaveText('jj0.47.1unknown, checking again')
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  it.effect('shows the version found and how to go back, or why a tool failed, until the result is dismissed', () =>
    Effect.gen(function* () {
      const done = withUpdate(updateOf({ state: 'done', endedAt: at, steps: [{ ...step, state: 'done', found: '0.48.0' }] }))
      const s = yield* panel(done, 'linux-tower')
      s.expect(inTower(Locator.attr('data-fleet-update', 'done')))
        .toHaveText(/^1 tool updated.*jj0\.47\.1 → 0\.48\.0updated.*Puts 0\.47\.1 back:cargo install --locked jj-cli@0\.47\.1/u)
        // The list is back below the result.
        .expect(inTower(Locator.attr('data-fleet-tools')))
        .toExist()
        .resolve(
          LoadHosts,
          seen(
            withUpdate(
              updateOf({ state: 'failed', endedAt: at, steps: [{ ...step, state: 'failed', found: '0.47.1', problem: 'error: could not compile jj-cli' }] }),
            ),
          ),
        )
        .resolve(LoadReadings, read)
        .expect(inTower(Locator.attr('data-fleet-update-step', 'jj')))
        .toHaveText('jjStill 0.47.1failederror: could not compile jj-cli')
        .click(inTower(Locator.attr('data-fleet-update-dismiss')))
        .resolve(EndUpdate.make({ hosts: ['linux-tower'] }), HostsMessage.Changed())
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  it.effect('plans every machine above the list, names the busy one it may skip, and stops them together', () =>
    Effect.gen(function* () {
      const s = yield* panel(reports)
      const every = Locator.attr('data-fleet-plan', 'every')
      const machines = [
        plan({ busy: 'It is running fleet work.' }),
        plan({ host: 'mac-mini', name: 'mac-mini' }),
        plan({ host: 'studio-2', name: 'studio-2', steps: [] }),
      ]
      s.click(Locator.attr('data-fleet-update-every'))
        .resolve(PlanUpdate.make({ host: null, approve: null }), HostsMessage.Planned({ host: null, approved: false, plan: answered('all', { machines }) }))
        .expect(Locator.inside(every, Locator.attr('data-fleet-plan-busy')))
        .toHaveText('It is running fleet work: skipped if it still is')
        .expect(Locator.inside(every, Locator.attr('data-fleet-plan-rest')))
        .toHaveText('Nothing to update on studio-2.')
        .expect(Locator.inside(every, Locator.attr('data-fleet-plan-approve')))
        .toHaveText('Update 1 tool on 1 machine anyway')
        // Opening a row leaves the plan above the list alone.
        .click(toggle('wsl-box'))
        .expect(every)
        .toExist()
        .click(Locator.inside(every, Locator.attr('data-fleet-plan-approve')))
        .resolve(
          PlanUpdate.make({ host: null, approve: 'all' }),
          HostsMessage.Planned({ host: null, approved: true, plan: answered('all', { started: true, machines }) }),
        )
        .resolve(
          LoadHosts,
          seen(
            reports.map(report => {
              if (report.host === 'linux-tower') return { ...report, update: updateOf({ group: 'g' }) }
              return report.host === 'mac-mini' ? { ...report, update: updateOf({ host: 'mac-mini', group: 'g', askedAt: at + 1, state: 'waiting' }) } : report
            }),
          ),
        )
        .resolve(LoadReadings, read)
        .expect(Locator.attr('data-fleet-update-every-line', 'live'))
        .toHaveText('Updating Linux tower, 1 of 2 machinesStop')
        .click(Locator.attr('data-fleet-update-every-stop'))
        .resolve(EndUpdate.make({ hosts: ['linux-tower', 'mac-mini'] }), HostsMessage.Changed())
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  it.effect('a machine low on disk is not called ready, and its plan says how to free some before it updates anyway', () =>
    Effect.gen(function* () {
      const low = reports.map(report =>
        report.host === 'linux-tower' ? { ...report, waiting: null, tools: [...tower.tools, ...mini.tools.filter(tool => tool.finding === 'low')] } : report,
      )
      const idle = roster.map(entry => ({ ...entry, status: entry.id === 'linux-tower' ? ('online' as const) : entry.status, threads: [], outstanding: 0 }))
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      const planned = answered('p1')
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: idle, now: at, tools: low, here: hereReport }))
        .resolve(LoadReadings, read)
        .expect(inTower(Locator.attr('data-fleet-status')))
        .toHaveText('Low disk')
        // The status says the disk, so the line beside it counts only the tools.
        .expect(inTower(Locator.attr('data-fleet-tool-line')))
        .toHaveText('2 tools need attention')
        .click(Locator.attr('data-fleet-update-every'))
        .resolve(PlanUpdate, HostsMessage.Planned({ host: null, approved: false, plan: planned }))
        .expect(Locator.attr('data-fleet-plan-disk'))
        .toHaveText(/^Its disk is low: .* can fill it\..*Run on .*linux-tower.*notre leftovers list/u)
        .expect(Locator.attr('data-fleet-plan-approve'))
        .toHaveText('Update 1 tool on 1 machine anyway')
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  it.effect('is short when everything is fine: one line of tools, no empty part, nothing to update', () =>
    Effect.gen(function* () {
      const fine = reports.map(report => ({
        ...report,
        waiting: null,
        tools: mini.tools.map(tool => ({ ...tool, finding: 'ok' as const, severity: 'none' as const, updates: false })),
      }))
      const idle = roster.map(entry => ({ ...entry, threads: [], outstanding: 0, usedOverSsh: null }))
      const s = yield* HtmlScene.make(HostsPanelNoDeps, {})
      s.resolve(LoadHosts, HostsMessage.Seen({ hosts: idle, now: at, tools: fine, here: hereReport }))
        .resolve(LoadReadings, read)
        .expect(Locator.attr('data-fleet-update-every'))
        .toBeAbsent()
        .click(toggle('linux-tower'))
        .resolve(CheckTools, HostsMessage.ToolsSeen({ reports: fine, asked: null, now: at }))
        .expect(inTower(Locator.attr('data-fleet-tools-fine')))
        .toHaveText('Tools: all up to date')
        .expect(inTower(Locator.attr('data-fleet-now')))
        .toBeAbsent()
        .expect(inTower(Locator.attr('data-fleet-slots')))
        .toBeAbsent()
        .expect(inTower(Locator.attr('data-fleet-update-ask')))
        .toBeAbsent()
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  it.effect('opens this machine with its tools, which nothing here updates', () =>
    Effect.gen(function* () {
      const s = yield* panel(reports)
      const local = (locator: Locator.Locator) => Locator.inside(Locator.attr('data-fleet-local'), locator)
      s.click(local(Locator.attr('aria-controls')))
        .resolve(CheckTools.make({ host: null, check: 'stale' }), HostsMessage.ToolsSeen({ reports, asked: null, now: at, here: hereReport }))
        .expect(local(Locator.attr('data-fleet-tools', 'local')))
        .toExist()
        .expect(local(Locator.attr('data-fleet-update-ask')))
        .toBeAbsent()
        .expect(local(Locator.attr('data-fleet-fact', 'System')))
        .toHaveText('darwin · 12 cpus')
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )

  it.effect('keeps the last numbers of a machine that is away, dimmed, and says how old they are', () =>
    Effect.gen(function* () {
      const s = yield* panel(reports)
      s.expect(meter('family-mac', 'cpu'))
        .toHaveText('12%')
        .expect(inHost('family-mac', Locator.attr('data-fleet-meters', 'stale')))
        .toHaveCount(1)
        .click(toggle('family-mac'))
        .expect(inHost('family-mac', Locator.attr('data-fleet-reading-age')))
        .toHaveText('The numbers above are from 4h ago.')
        .expect(inHost('family-mac', Locator.attr('data-fleet-settings-kept')))
        .toExist()
        .resolve(LoadHosts, HostsMessage.Failed({ message: 'stopped' }))
        .expectNone()
    }),
  )
})

describe('fleet: the status bar count', () => {
  const chip = Locator.attr('data-fleet-chip', 'shown')

  it.effect('draws nothing with no host, then "connected/known · paused" that opens the Fleet panel', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FleetChipNoDeps, {})
      // It draws what fleet.watch pushes and never reads the fleet itself: `expectNone` is no command at all.
      s.expectNone()
        .check(current => assert.deepStrictEqual(current.subscriptions(), ['hosts']))
        .subscription('hosts', FleetChipMessage.Seen({ hosts: [] }))
        .expect(chip)
        .toBeAbsent()
        .subscription(
          'hosts',
          FleetChipMessage.Seen({ hosts: roster.map(host => ({ ...host, offlineSince: host.connected ? null : host.lastSeenAt, connecting: null })) }),
        )
        .expectNone()
        .expect(chip)
        .toHaveText('2/4 machines · 1 paused')
        .expect(chip)
        .toHaveAttribute('data-tip', 'linux-tower · busy\nmac-mini · paused\nfamily-mac · allowed 00:00–08:00\nwsl-box · offline')
        .click(chip)
        .emitted(IslandEvents.OpenPanel({ kind: 'fleet.machines', params: {} }))
        // A failed feed is followed again later; a refused one is not.
        .subscription('hosts', FleetChipMessage.Failed({ blocked: false }))
        .expect(chip)
        .toBeAbsent()
        .check(current => assert.deepStrictEqual(current.subscriptions(), []))
        .resolve(RetryLater, FleetChipMessage.Retried())
        .check(current => assert.deepStrictEqual(current.subscriptions(), ['hosts']))
        .subscription('hosts', FleetChipMessage.Failed({ blocked: true }))
        .expectNone()
        .check(current => assert.deepStrictEqual(current.subscriptions(), []))
    }),
  )
})
