import { HtmlCommand } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Subscription } from '@effect/ui'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { hoverIntent } from '@notrecode/web-plugin/hover-intent'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Effect, Stream } from 'effect'
import {
  hostChoices,
  LoadHosts,
  LoadOptions,
  loadHostChoices,
  Remember,
  StartBarEvents,
  StartBarMessage,
  StartBarNoDeps,
} from '@notrecode/threads/web/start-bar-component'

/**
 * The new-thread start bar as data (`views/start-bar-component.ts`): it reads what the folder can start from on the
 * chosen machine, hands the page the remembered pick, and a pick is emitted and remembered for the folder. The real
 * server is in `new-thread-start.system.test.ts`.
 */

const now = 1_700_000_000_000
// The reader's clock form of 00:05 on the day of `now`: one place writes it, so the test asks the same words.
const offlineClock = TextKit.time({
  at: new Date(new Date(now).getFullYear(), new Date(now).getMonth(), new Date(now).getDate(), 0, 5).getTime(),
})
const hour = 3_600_000
const ref = (name: string) => ({ base: name, name, remote: null, date: now - 3 * hour, author: 'Ada', description: `${name} tip` })
const options = {
  project: '/srv/app',
  vcs: 'git' as const,
  bases: [ref('main'), ref('release')],
  workspaces: [],
  base: 'main',
  checkout: 'main',
  mode: 'folder' as const,
}
const rich = {
  ...options,
  bases: [
    ...options.bases,
    { base: 'origin/main', name: 'main', remote: 'origin', date: now - 50 * hour, author: 'Grace', description: 'merge the login fix' },
  ],
  workspaces: [{ name: 'fix', path: '/srv/app-trees/fix', date: now - 2 * 24 * hour, author: 'Ada', description: 'fix the login cookie' }],
}
const option = (value: string) => Locator.attr('data-where-option', value)
const startHost = (
  id: string,
  over: {
    readonly label?: string
    readonly state?: string
    readonly details?: string
    readonly disabled?: boolean
    readonly starts?: string
    readonly busy?: number
    readonly slots?: number
    readonly memory?: number
    readonly noThreads?: boolean
  } = {},
) => ({
  id,
  label: over.label ?? id,
  /** The one grey word at the row's end, only while the machine cannot be picked. */
  state: over.state ?? '',
  /** The rest, which a desktop keeps in the row's hover card and a phone under the name. */
  details: over.details ?? '',
  disabled: over.disabled ?? false,
  starts: over.starts ?? '',
  busy: over.busy ?? null,
  slots: over.slots ?? null,
  memory: over.memory ?? null,
  noThreads: over.noThreads ?? false,
})
/** A machine as `fleet.machines` lists it: connected, open to threads and last seen now. */
const fleetHost = (id: string, over: Partial<Parameters<typeof hostChoices>[1][number]> = {}) => ({
  id,
  name: id,
  connected: true,
  status: 'online',
  lastSeenAt: now,
  paused: false,
  hours: null,
  note: '',
  takesThreads: true,
  ...over,
})
const startsWhenPicked = 'Starts NOTREcode when picked'

/** The bar of a new thread with no folder, and what it says once its options are read. */
const bar = { id: 'thread-start', project: '', host: '', mode: 'folder' as const, base: '', pending: null, openHost: false }
const noFolder = StartBarEvents.Loaded({ project: '', host: '', vcs: null, base: '', mode: 'folder' })

describe('the new-thread start bar', () => {
  it.effect('reads the folder’s options and the paired servers, then hands the page the remembered pick', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(StartBarNoDeps, {
        id: 'thread-start',
        project: '/srv/app',
        host: '',
        mode: 'folder',
        base: '',
        pending: null,
        openHost: false,
      })
      s.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts: [startHost('worker-b')] }))
      s.resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: { ...options, mode: 'workspace' }, now })).emitted(
        StartBarEvents.Loaded({ project: '/srv/app', host: '', vcs: 'git', base: 'main', mode: 'workspace' }),
      )
      assert.deepStrictEqual(s.model.hosts, [startHost('worker-b')])
    }),
  )

  it.effect('a folder no workspace can come from runs in place, whatever was remembered', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(StartBarNoDeps, {
        id: 'thread-start',
        project: '/srv/notes',
        host: '',
        mode: 'folder',
        base: '',
        pending: null,
        openHost: false,
      })
      s.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts: [] }))
      s.resolve(
        LoadOptions,
        StartBarMessage.LoadedOptions({
          options: { project: '/srv/notes', vcs: null, bases: [], workspaces: [], base: '', checkout: null, mode: 'workspace' },
          now,
        }),
      ).emitted(StartBarEvents.Loaded({ project: '/srv/notes', host: '', vcs: null, base: '', mode: 'folder' }))
    }),
  )

  it.effect('a base picks a new workspace from it and remembers it for the folder, on the chosen machine', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(StartBarNoDeps, {
        id: 'thread-start',
        project: '/srv/app',
        host: 'worker-b',
        mode: 'folder',
        base: '',
        pending: null,
        openHost: false,
      })
      s.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts: [startHost('worker-b')] }))
      s.resolve(LoadOptions, StartBarMessage.LoadedOptions({ options, now })).emitted(
        StartBarEvents.Loaded({ project: '/srv/app', host: 'worker-b', vcs: 'git', base: 'main', mode: 'folder' }),
      )
      s.send(StartBarMessage.ToggledWhere({ open: true }))
      s.send(StartBarMessage.Picked({ value: 'base:release' }))
        .emitted(StartBarEvents.ChoseWhere({ mode: 'workspace', base: 'release' }))
        .expectExact(Remember.make({ project: '/srv/app', host: 'worker-b', mode: 'workspace', base: 'release' }))
        .resolve(Remember, StartBarMessage.Remembered({ error: '' }))
      assert.isFalse(s.model.whereOpen)
      // A machine picked from its menu closes it and gives the focus back to the chip.
      s.send(StartBarMessage.ToggledHost({ open: true }))
      assert.isTrue(s.model.hostOpen)
      s.send(StartBarMessage.Picked({ value: 'host:' })).emitted(StartBarEvents.AnsweredHost(), StartBarEvents.ChoseHost({ host: '' }))
      assert.isFalse(s.model.hostOpen)
      s.resolve(HtmlCommand.Focus, { found: true })
    }),
  )

  it.effect('groups the folder, its existing worktrees and the branches to start from, each with its last revision', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(StartBarNoDeps, {
        id: 'thread-start',
        project: '/srv/app',
        host: '',
        mode: 'workspace',
        base: 'release',
        pending: null,
        openHost: false,
      })
      s.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts: [] }))
      s.resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: rich, now })).emitted(
        StartBarEvents.Loaded({ project: '/srv/app', host: '', vcs: 'git', base: 'main', mode: 'folder' }),
      )
      s.expect(Locator.attr('data-where-group')).toHaveCount(3)
      s.expect(Locator.attr('data-where-group', 'folder')).toHaveText(/In the folder.*app/u)
      s.expect(Locator.attr('data-where-group', 'workspaces')).toHaveText(/Existing worktrees/u)
      s.expect(Locator.attr('data-where-group', 'bases')).toHaveText(/New worktree from/u)
      s.expect(option('workspace:/srv/app-trees/fix')).toHaveText(/fix.*2d.*Ada · fix the login cookie/u)
      s.expect(option('base:release')).toHaveText(/release.*3h.*Ada · release tip/u)
      s.expect(option('base:release')).toHaveAttribute('aria-selected', 'true')
      s.expect(option('base:origin/main')).toBeAbsent()
    }),
  )

  it.effect("in the folder the chip's branch is the checkout's own, not the base a new workspace would start from", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(StartBarNoDeps, {
        id: 'thread-start',
        project: '/srv/app',
        host: '',
        mode: 'folder',
        base: '',
        pending: null,
        openHost: false,
      })
      s.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts: [] }))
      s.resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: { ...options, checkout: 'feat/csv-export' }, now })).emitted(
        StartBarEvents.Loaded({ project: '/srv/app', host: '', vcs: 'git', base: 'main', mode: 'folder' }),
      )
      s.expect(Locator.attr('data-start-where', 'folder')).toHaveText(/In the folder.*feat\/csv-export/u)
    }),
  )

  it.effect('the Remote filter swaps the local branches for the remote ones', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(StartBarNoDeps, {
        id: 'thread-start',
        project: '/srv/app',
        host: '',
        mode: 'folder',
        base: '',
        pending: null,
        openHost: false,
      })
      s.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts: [] }))
      s.resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: rich, now })).emitted(
        StartBarEvents.Loaded({ project: '/srv/app', host: '', vcs: 'git', base: 'main', mode: 'folder' }),
      )
      s.expect(Locator.attr('data-where-refs', 'local')).toHaveAttribute('aria-pressed', 'true')
      s.click(Locator.attr('data-where-refs', 'remote'))
      s.expect(Locator.attr('data-where-refs', 'remote')).toHaveAttribute('aria-pressed', 'true')
      s.expect(option('base:origin/main')).toHaveText(/origin\/main.*2d.*Grace · merge the login fix/u)
      s.expect(option('base:release')).toBeAbsent()
    }),
  )

  it.effect('an existing worktree starts the thread in its folder', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(StartBarNoDeps, {
        id: 'thread-start',
        project: '/srv/app',
        host: '',
        mode: 'folder',
        base: '',
        pending: null,
        openHost: false,
      })
      s.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts: [] }))
      s.resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: rich, now })).emitted(
        StartBarEvents.Loaded({ project: '/srv/app', host: '', vcs: 'git', base: 'main', mode: 'folder' }),
      )
      s.send(StartBarMessage.ToggledWhere({ open: true }))
      s.send(StartBarMessage.Picked({ value: 'workspace:/srv/app-trees/fix' })).emitted(StartBarEvents.ChoseFolder({ project: '/srv/app-trees/fix' }))
      assert.isFalse(s.model.whereOpen)
    }),
  )

  it.effect('Runs on ends with Add a machine…, which hands the page the guided pairing instead of a CLI hint', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(StartBarNoDeps, { id: 'thread-start', project: '', host: '', mode: 'folder', base: '', pending: null, openHost: false })
      s.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts: [] }))
      s.resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: null, now })).emitted(
        StartBarEvents.Loaded({ project: '', host: '', vcs: null, base: '', mode: 'folder' }),
      )
      s.click(Locator.attr('data-start-host', 'local'))
      s.expect(Locator.attr('data-host-option', 'add-machine')).toHaveText(/Add a machine…/u)
      s.expect(Locator.text('notre servers add')).toBeAbsent()
      // The kit's menu turns a press on that row into its pick, as it does for a machine's row.
      const story = yield* Story.make(StartBarNoDeps, { id: 'thread-start', project: '', host: '', mode: 'folder', base: '', pending: null, openHost: false })
      story.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts: [] }))
      story
        .resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: null, now }))
        .emitted(StartBarEvents.Loaded({ project: '', host: '', vcs: null, base: '', mode: 'folder' }))
      story.send(StartBarMessage.ToggledHost({ open: true }))
      story.send(StartBarMessage.Picked({ value: 'add-machine' })).emitted(StartBarEvents.AnsweredHost(), StartBarEvents.RequestedAddMachine({ name: '' }))
      assert.isFalse(story.model.hostOpen)
    }),
  )

  it.effect('reads web.servers and fleet.machines, then lists every machine with its state', () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      const client: KernelClient['Service'] = {
        participant: { id: 'local', kind: 'human' },
        invoke: () => Effect.die('no contract call in this test'),
        invokeById: operation => {
          asked.push(operation)
          if (operation === 'web.servers')
            return Effect.succeed({ servers: [{ name: 'studio', url: 'http://studio.test:7340', status: 'online', lastSeenAt: null }] })
          if (operation === 'fleet.machines')
            return Effect.succeed({
              hosts: [fleetHost('studio', { name: 'Studio desk' }), fleetHost('attic', { connected: false, status: 'offline', lastSeenAt: 0 })],
            })
          return Effect.die(`unexpected operation ${operation}`)
        },
        stream: () => Stream.die('no stream in this test'),
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      }
      const loaded = yield* loadHostChoices(client)
      assert.deepStrictEqual(asked.toSorted(), ['fleet.machines', 'web.servers'])
      assert.deepStrictEqual(
        loaded,
        StartBarMessage.LoadedHosts({
          hosts: [startHost('studio', { label: 'Studio desk' }), startHost('attic', { state: 'Offline', details: 'Offline', disabled: true })],
        }),
      )
    }),
  )

  it.effect('one list of machines: each row says what a pick does, or why it cannot be picked now', () =>
    Effect.gen(function* () {
      const seen = new Date(now)
      const earlier = new Date(seen.getFullYear(), seen.getMonth(), seen.getDate(), 0, 5).getTime()
      const closed = { open: false }
      const choices = hostChoices(
        [
          { name: 'studio', status: 'online' },
          { name: 'box', status: 'offline' },
          { name: 'Stopped', status: 'offline' },
          { name: 'private', status: 'online' },
          { name: 'evening', status: 'online' },
        ],
        [
          fleetHost('studio'),
          fleetHost('stopped'),
          fleetHost('private', { takesThreads: false }),
          fleetHost('evening', { hours: closed }),
          fleetHost('fresh', { name: 'Fresh box' }),
          fleetHost('light', { name: '', note: ' Light work only ' }),
          fleetHost('gone', { connected: false, status: 'offline', lastSeenAt: earlier }),
          fleetHost('night', { hours: closed }),
          fleetHost('day', { hours: { ...closed, open: true } }),
          fleetHost('slow', { status: 'paused', paused: true }),
          fleetHost('leaving', { status: 'draining' }),
          // What a person decided is said before whether it is on.
          fleetHost('never', { takesThreads: false, connected: false, lastSeenAt: earlier }),
        ],
        now,
      )
      assert.deepStrictEqual(choices, [
        startHost('studio'),
        startHost('box', { state: 'Offline', disabled: true }),
        // Paired, but nothing answers there: the fleet still reaches the machine, so a pick starts it again.
        startHost('Stopped', { label: 'stopped', details: startsWhenPicked, starts: 'stopped' }),
        // A machine nobody may start a thread on is left out of the menu; its row carries the reason in the card.
        startHost('private', { details: 'Not for threads · set on the Fleet page', noThreads: true }),
        startHost('evening', { details: 'Outside agent hours' }),
        startHost('fresh', { label: 'Fresh box', details: startsWhenPicked, starts: 'fresh' }),
        startHost('light', { details: `Light work only · ${startsWhenPicked}`, starts: 'light' }),
        startHost('gone', { state: 'Offline', details: `Offline since ${offlineClock}`, disabled: true }),
        // The hours keep agents off it, not the person who picks.
        startHost('night', { details: `Outside agent hours · ${startsWhenPicked}`, starts: 'night' }),
        startHost('day', { details: startsWhenPicked, starts: 'day' }),
        startHost('slow', { state: 'Paused', disabled: true }),
        startHost('leaving', { state: 'Draining', disabled: true }),
        startHost('never', {
          details: `Not for threads · set on the Fleet page · Offline since ${offlineClock}`,
          noThreads: true,
        }),
      ])
      assert.notInclude(JSON.stringify(choices).toLowerCase(), 'paired')
      // One word at a row's end, and only where a machine cannot be picked now.
      assert.deepStrictEqual(
        choices.filter(choice => choice.state !== '').map(choice => [choice.id, choice.state]),
        [
          ['box', 'Offline'],
          ['gone', 'Offline'],
          ['slow', 'Paused'],
          ['leaving', 'Draining'],
        ],
      )
      const s = yield* HtmlScene.make(StartBarNoDeps, { ...bar, openHost: true })
      s.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts: choices }))
      s.resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: null, now })).emitted(noFolder)
      s.expect(Locator.attr('data-host-option', 'host:gone')).toHaveAttribute('data-disabled')
      s.expect(Locator.attr('data-host-option', 'host:gone')).toHaveText(new RegExp(`gone.*Offline since ${offlineClock}.*Offline`, 'u'))
      s.expect(Locator.attr('data-host-option', 'host:fresh')).toHaveAttribute('data-disabled', false)
      s.expect(Locator.attr('data-host-option', 'host:fresh')).toHaveText(/Fresh box.*Starts NOTREcode when picked/u)
      // The row's own words are its description, so a screen reader hears what the hover card shows.
      s.expect(Locator.attr('data-host-option', 'host:fresh')).toHaveAttribute('aria-describedby', 'thread-start-host-row-host-fresh-details')
      s.expect(Locator.attr('id', 'thread-start-host-row-host-fresh-details')).toHaveText(startsWhenPicked)
      // A machine that takes no thread is not in the menu at all: only the Fleet page and the row it is set to name it.
      s.expect(Locator.attr('data-host-option', 'host:private')).toBeAbsent()
      s.expect(Locator.attr('data-host-option', 'host:never')).toBeAbsent()
    }),
  )

  it.effect('a machine that takes no thread stays as the ticked row of the machine this thread is on, and nowhere else', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(StartBarNoDeps, { ...bar, host: 'studio', openHost: true })
      const hosts = [
        startHost('studio', { details: 'Not for threads · set on the Fleet page', noThreads: true }),
        startHost('attic', { details: 'Not for threads · set on the Fleet page', noThreads: true }),
        startHost('desk'),
      ]
      s.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts }))
      s.resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: null, now })).emitted(
        StartBarEvents.Loaded({ project: '', host: 'studio', vcs: null, base: '', mode: 'folder' }),
      )
      s.expect(Locator.attr('data-host-option', 'host:studio')).toExist()
      s.expect(Locator.attr('data-host-option', 'host:attic')).toBeAbsent()
      s.expect(Locator.attr('data-host-option', 'host:desk')).toExist()
    }),
  )

  it.effect('a row keeps its rest in its hover card, beside the row that was rested on', () =>
    Effect.gen(function* () {
      yield* hoverIntent.loadPreviewCard
      const s = yield* HtmlScene.make(StartBarNoDeps, { ...bar, host: '', openHost: true })
      const hosts = [
        startHost('gone', { state: 'Offline', details: `Offline since ${offlineClock} · Light work only`, disabled: true }),
        startHost('fresh', { details: 'Starts NOTREcode when picked' }),
      ]
      s.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts }))
      s.resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: null, now })).emitted(noFolder)
      s.expect(Locator.attr('data-start-host-card', 'host:fresh')).toBeAbsent()
      // A passing pointer shows nothing; a rest opens the card of the row, beside it, with the words the row left out.
      s.fire(Locator.attr('data-host-option', 'host:fresh'), 'mouseenter')
      s.subscription(Subscription.keyOf('start-host-rest', 'host:fresh'), StartBarMessage.RestedOnHost({ host: 'host:fresh' }))
      s.expect(Locator.attr('data-start-host-card', 'host:fresh')).toExist()
      s.expect(Locator.attr('data-start-host-card', 'host:fresh')).toHaveText(/fresh.*Starts NOTREcode when picked/u)
      // The word before the line is the kit's icon mask, drawn by a class and holding no text of its own.
      s.expect(Locator.attr('data-line-glyph')).toHaveText('')
      // The next row takes the open card with it at once, and the row left behind keeps nothing.
      s.fire(Locator.attr('data-host-option', 'host:gone'), 'mouseenter')
      s.expect(Locator.attr('data-start-host-card', 'host:fresh')).toBeAbsent()
      s.expect(Locator.attr('data-start-host-card', 'host:gone')).toHaveText(new RegExp(`gone.*Offline since ${offlineClock} · Light work only`, 'u'))
      // The pointer leaves: the card lingers for a moment, then closes.
      s.fire(Locator.attr('data-host-option', 'host:gone'), 'mouseleave')
      s.subscription(Subscription.keyOf('start-host-linger', 'host:gone'), StartBarMessage.ClosedHostCard())
      s.expect(Locator.attr('data-start-host-card', 'host:gone')).toBeAbsent()
    }),
  )

  it.effect('a pick on a machine without NOTREcode asks the page to start it; a machine that cannot be picked does nothing', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(StartBarNoDeps, { ...bar, openHost: true })
      const hosts = [startHost('Stopped', { label: 'stopped', starts: 'stopped' }), startHost('gone', { state: 'Offline', disabled: true }), startHost('ready')]
      s.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts }))
      s.resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: null, now })).emitted(noFolder)
      s.send(StartBarMessage.Picked({ value: 'host:gone' }))
      assert.isTrue(s.model.hostOpen)
      s.send(StartBarMessage.Picked({ value: 'host:Stopped' })).emitted(
        StartBarEvents.AnsweredHost(),
        StartBarEvents.StartedHost({ host: 'stopped', name: 'stopped' }),
      )
      s.resolve(HtmlCommand.Focus, { found: true })
      s.send(StartBarMessage.Picked({ value: 'host:ready' })).emitted(StartBarEvents.AnsweredHost(), StartBarEvents.ChoseHost({ host: 'ready' }))
      s.resolve(HtmlCommand.Focus, { found: true })
    }),
  )

  it.effect('the chip keeps just the name during a start and opens Runs on after a failure', () =>
    Effect.gen(function* () {
      const starting = yield* HtmlScene.make(StartBarNoDeps, { ...bar, pending: { name: 'Fresh box', failed: false, starts: true } })
      starting.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts: [] }))
      starting.resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: null, now })).emitted(noFolder)
      starting.expect(Locator.attr('data-start-pending', 'connecting')).toHaveText(/^Fresh box$/u)
      const failed = yield* HtmlScene.make(StartBarNoDeps, { ...bar, pending: { name: 'Fresh box', failed: true, starts: true } })
      failed.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts: [] }))
      failed.resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: null, now })).emitted(noFolder)
      failed.expect(Locator.attr('data-start-pending', 'failed')).toHaveText(/^Fresh box$/u)
      failed.click(Locator.attr('data-start-pending', 'failed'))
      failed.expect(Locator.attr('data-host-option', 'add-machine')).toExist()
    }),
  )

  it.effect('a machine row says how busy it is and the memory fleet reported', () =>
    Effect.gen(function* () {
      const choices = hostChoices(
        [{ name: 'cascade', status: 'online' }],
        [
          {
            ...fleetHost('cascade'),
            name: 'cascade-x8664-alan',
            connected: true,
            status: 'online',
            paused: false,
            slots: 8,
            outstanding: 0,
            freeMemoryBytes: 41 * 1024 ** 3,
          },
        ],
        now,
      )
      assert.deepStrictEqual(choices, [startHost('cascade', { label: 'cascade-x8664-alan', busy: 0, slots: 8, memory: 41 * 1024 ** 3 })])
      const s = yield* HtmlScene.make(StartBarNoDeps, { id: 'thread-start', project: '', host: '', mode: 'folder', base: '', pending: null, openHost: true })
      s.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts: choices }))
      s.resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: null, now })).emitted(
        StartBarEvents.Loaded({ project: '', host: '', vcs: null, base: '', mode: 'folder' }),
      )
      s.expect(Locator.attr('data-host-option', 'host:cascade')).toHaveText(/cascade.*Online, 0 of 8 slots busy, 41 GB memory free/u)
    }),
  )

  it.effect('capacity fleet did not report reads as ?, never 0', () =>
    Effect.gen(function* () {
      const choices = hostChoices(
        [
          { name: 'cascade', status: 'online' },
          { name: 'box', status: 'online' },
        ],
        [
          {
            ...fleetHost('fixture'),
            id: 'cascade',
            name: 'cascade',
            connected: true,
            status: 'online',
            paused: false,
            slots: null,
            outstanding: null,
            freeMemoryBytes: null,
          },
          {
            ...fleetHost('fixture'),
            id: 'box',
            name: 'box',
            connected: true,
            status: 'online',
            paused: false,
            slots: 4,
            outstanding: 2,
            freeMemoryBytes: null,
          },
        ],
        now,
      )
      const s = yield* HtmlScene.make(StartBarNoDeps, { id: 'thread-start', project: '', host: '', mode: 'folder', base: '', pending: null, openHost: true })
      s.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts: choices }))
      s.resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: null, now })).emitted(
        StartBarEvents.Loaded({ project: '', host: '', vcs: null, base: '', mode: 'folder' }),
      )
      assert.isNull(choices[0]?.slots)
      s.expect(Locator.attr('data-host-option', 'host:box')).toHaveText(/Online, 2 of 4 slots busy, memory \?/u)
    }),
  )

  it.effect('an offline chosen machine suggests a free one and keeps the text', () =>
    Effect.gen(function* () {
      const choices = hostChoices(
        [
          { name: 'cascade', status: 'online' },
          { name: 'box', status: 'offline' },
        ],
        [
          {
            ...fleetHost('fixture'),
            id: 'cascade',
            name: 'cascade',
            connected: true,
            status: 'busy',
            paused: false,
            slots: 4,
            outstanding: 1,
            freeMemoryBytes: 6 * 1024 ** 3,
          },
          {
            ...fleetHost('fixture'),
            id: 'box',
            name: 'box',
            connected: false,
            status: 'offline',
            paused: false,
            slots: 4,
            outstanding: 0,
            freeMemoryBytes: null,
          },
        ],
        now,
      )
      const s = yield* HtmlScene.make(StartBarNoDeps, {
        id: 'thread-start',
        project: '',
        host: 'box',
        mode: 'folder',
        base: '',
        pending: null,
        openHost: false,
      })
      s.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts: choices }))
      s.resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: null, now })).emitted(
        StartBarEvents.Loaded({ project: '', host: 'box', vcs: null, base: '', mode: 'folder' }),
      )
      s.expect(Locator.attr('data-start-offline', 'box')).toHaveText(/box is offline\. Your text is kept\. cascade is free right now\./u)
      s.expect(Locator.attr('data-start-use-host', 'cascade')).toHaveText(/Use cascade/u)
      s.expect(Locator.attr('data-start-pick-host')).toHaveText(/Pick a machine/u)
      s.click(Locator.attr('data-start-use-host', 'cascade')).emitted(StartBarEvents.AnsweredHost(), StartBarEvents.ChoseHost({ host: 'cascade' }))
      s.resolve(HtmlCommand.Focus, { found: true })
    }),
  )

  it.effect('an offline chosen machine with no other free machine offers This machine', () =>
    Effect.gen(function* () {
      const choices = hostChoices(
        [
          { name: 'cascade', status: 'online' },
          { name: 'box', status: 'offline' },
        ],
        [
          {
            ...fleetHost('fixture'),
            id: 'cascade',
            name: 'cascade',
            connected: true,
            status: 'busy',
            paused: false,
            slots: 4,
            outstanding: 4,
            freeMemoryBytes: 2 * 1024 ** 3,
          },
          {
            ...fleetHost('fixture'),
            id: 'box',
            name: 'box',
            connected: false,
            status: 'offline',
            paused: false,
            slots: 4,
            outstanding: 0,
            freeMemoryBytes: null,
          },
        ],
        now,
      )
      const s = yield* HtmlScene.make(StartBarNoDeps, {
        id: 'thread-start',
        project: '',
        host: 'box',
        mode: 'folder',
        base: '',
        pending: null,
        openHost: false,
      })
      s.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts: choices }))
      s.resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: null, now })).emitted(
        StartBarEvents.Loaded({ project: '', host: 'box', vcs: null, base: '', mode: 'folder' }),
      )
      s.expect(Locator.attr('data-start-offline', 'box')).toHaveText(/box is offline\. Your text is kept\. You can start it on this machine\./u)
      s.expect(Locator.attr('data-start-use-host', 'local')).toHaveText(/Use This machine/u)
    }),
  )

  // The add-flow council (r37 #7): Connect runs in the background and the chip carries it; Back reopens Runs on.
  it.effect('the chip says a computer is connecting, a refusal reopens the form, and Back draws Runs on open', () =>
    Effect.gen(function* () {
      const base = { id: 'thread-start', project: '', host: '', mode: 'folder' as const, base: '', openHost: false }
      const connecting = yield* HtmlScene.make(StartBarNoDeps, { ...base, pending: { name: 'box', failed: false, starts: false } })
      connecting.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts: [] }))
      connecting
        .resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: null, now }))
        .emitted(StartBarEvents.Loaded({ project: '', host: '', vcs: null, base: '', mode: 'folder' }))
      connecting.expect(Locator.attr('data-start-pending', 'connecting')).toHaveText(/Connecting box…/u)
      const failed = yield* Story.make(StartBarNoDeps, { ...base, pending: { name: 'box', failed: true, starts: false } })
      failed.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts: [] }))
      failed
        .resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: null, now }))
        .emitted(StartBarEvents.Loaded({ project: '', host: '', vcs: null, base: '', mode: 'folder' }))
      const reopened = yield* Story.make(StartBarNoDeps, { ...base, pending: null, openHost: true })
      assert.isTrue(reopened.model.hostOpen)
      reopened.resolve(LoadHosts, StartBarMessage.LoadedHosts({ hosts: [] }))
      reopened
        .resolve(LoadOptions, StartBarMessage.LoadedOptions({ options: null, now }))
        .emitted(StartBarEvents.Loaded({ project: '', host: '', vcs: null, base: '', mode: 'folder' }))
      reopened.send(StartBarMessage.ToggledHost({ open: false })).emitted(StartBarEvents.AnsweredHost())
      reopened.resolve(HtmlCommand.Focus, { found: true })
    }),
  )
})
