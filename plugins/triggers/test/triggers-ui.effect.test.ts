// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { ThreadBands } from '@notrecode/runtime-contracts/thread-bands'
import type { Fire, ListedTrigger } from '../src/contracts.ts'
import { Effect } from 'effect'
import { IslandEvents } from '@notrecode/web-plugin'
import { AskConfirm, LoadHistory, LoadThreadTitles, LoadTriggers, SetEnabled, TriggersMessage, TriggersNoDeps, triggersUrl } from '../src/ui/triggers.ts'
import Island, { Triggers } from '../src/ui/triggers.ts'
import { TriggersConfig } from '../src/settings.ts'
import * as triggersUi from '../src/ui-metadata.ts'

/**
 * Triggers: the one place every trigger is listed, thread-scoped or not, with the history of each and a
 * confirmed switch. This panel is the only view of the installation's automation. Two rows and one switch keeps the case small: the second trigger must
 * stay exactly as it was.
 */

/** When the list was read: the rows count their `in 17m` and `2h ago` from it. */
const now = 1_700_200_000_000

const wait = (over: Partial<ListedTrigger> = {}): ListedTrigger => ({
  id: 't-wait',
  name: 'wake in 30 minutes',
  source: { type: 'timer', config: { after: '30m' } },
  where: [],
  action: { _tag: 'Wake', threadId: 't1' },
  dedupKey: null,
  rateLimit: { max: 30, perSeconds: 3600 },
  onMissed: 'latest',
  once: true,
  enabled: true,
  origin: 'api',
  file: null,
  createdBy: 'user:me',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  summary: 'in 30 minutes',
  fires: 0,
  lastFiredAt: null,
  title: 'check the deploy',
  nextAt: now + 17 * 60_000,
  nextText: 'in 17m',
  problem: null,
  ...over,
})

const nightly = (over: Partial<ListedTrigger> = {}): ListedTrigger => ({
  ...wait(),
  id: 't-nightly',
  name: 'nightly check',
  source: { type: 'cron', config: { expression: '0 3 * * *' } },
  action: { _tag: 'StartRun', kind: 'project-check', input: {} },
  once: false,
  enabled: true,
  summary: 'every day at 03:00',
  fires: 4,
  lastFiredAt: 1_700_100_000_000,
  title: 'nightly check',
  nextAt: now + 5 * 3_600_000,
  nextText: 'in 5h',
  ...over,
})

const fire = (over: Partial<Fire> = {}): Fire => ({
  id: 'f1',
  triggerId: 't-wait',
  triggerName: 'wake in 30 minutes',
  at: 1_700_000_100_000,
  outcome: 'fired',
  reason: 'source timer: 30 minutes elapsed',
  dedupKey: null,
  event: { key: null, subject: null, summary: 'in 30 minutes', data: {} },
  result: null,
  depth: 0,
  ...over,
})

const twoTriggers = TriggersMessage.Loaded({ triggers: [wait(), nightly()], now })

/** What `threads.get` answered for the thread the wake acts in. */
const titled = TriggersMessage.ReadThreadTitles({ titles: { t1: 'Fix login redirect' } })

const row = (id: string) => Locator.attr('data-trigger', id)
const group = (slot: string) => Locator.attr('data-trigger-group', slot)

describe('Triggers on Effect UI', () => {
  it.effect('scene: two triggers are listed with what they do, who for and when, and switching one off asks the one confirmation', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TriggersNoDeps, {}).pipe(Effect.map(s => s.resolve(triggersUrl.reading, triggersUrl.defaults)))
      s.resolve(LoadTriggers, twoTriggers)
        .resolve(LoadThreadTitles, titled)
        .expect(row('t-wait'))
        .toHaveAttribute('data-trigger-enabled', 'on')
        .expect(Locator.attr('data-trigger-title', 't-wait'))
        .toHaveText('check the deploy')
        // The thread it wakes by its title, never its id; then the source's own words.
        .expect(Locator.attr('data-trigger-summary', 't-wait'))
        .toHaveText('Fix login redirect · in 30 minutes')
        .expect(Locator.attr('data-trigger-when', 't-wait'))
        .toHaveText('in 17m')
        .expect(Locator.attr('data-trigger-summary', 't-nightly'))
        .toHaveText('Runs project-check · every day at 03:00 · 4 runs')
        // The switch sits in the opened row, and asks a person in the page dialog first: a no changes nothing.
        .click(Locator.attr('data-trigger-history', 't-nightly'))
        .resolve(triggersUrl.writing, undefined)
        .resolve(LoadHistory, TriggersMessage.LoadedHistory({ id: 't-nightly', fires: [] }))
        .click(Locator.attr('data-trigger-toggle', 't-nightly'))
        .expectExact(
          AskConfirm.make({
            title: 'Disable nightly check?',
            body: 'It stops firing; it and its history stay, and you can enable it again.',
            confirmLabel: 'Disable',
            danger: false,
          }),
        )
        .resolve(AskConfirm, TriggersMessage.Cancelled())
        .expectNone()
    }),
  )

  it.effect('scene: a confirmed switch disables that trigger alone, moves it to Off, and the row says so', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TriggersNoDeps, {}).pipe(Effect.map(s => s.resolve(triggersUrl.reading, triggersUrl.defaults)))
      s.resolve(LoadTriggers, twoTriggers)
        .resolve(LoadThreadTitles, titled)
        .click(Locator.attr('data-trigger-history', 't-wait'))
        .resolve(triggersUrl.writing, undefined)
        .resolve(LoadHistory, TriggersMessage.LoadedHistory({ id: 't-wait', fires: [] }))
        .click(Locator.attr('data-trigger-toggle', 't-wait'))
        .resolve(AskConfirm, TriggersMessage.Confirmed())
        .expectExact(SetEnabled.make({ id: 't-wait', enabled: false }))
        .resolve(SetEnabled, TriggersMessage.Switched({ trigger: wait({ enabled: false, updatedAt: 1_700_000_500_000 }) }))
        // The list is read again for the next fire the switch moved.
        .expectExact(LoadTriggers.make({}))
        .expect(Locator.inside(group('off'), row('t-wait')))
        .toHaveAttribute('data-trigger-enabled', 'off')
        .expect(Locator.inside(group('scheduled'), row('t-nightly')))
        .toHaveAttribute('data-trigger-enabled', 'on')
        .expect(Locator.attr('id', 'triggers-notice'))
        .toHaveText('Disabled wake in 30 minutes. It keeps its history.')
        .resolve(LoadTriggers, TriggersMessage.Loaded({ triggers: [wait({ enabled: false, nextAt: null, nextText: null }), nightly()], now }))
        // Enabling it again is the same switch, the other way: one confirmation, the same command with `enabled: true`.
        .click(Locator.attr('data-trigger-toggle', 't-wait'))
        .resolve(AskConfirm, TriggersMessage.Confirmed())
        .expectExact(SetEnabled.make({ id: 't-wait', enabled: true }))
        .resolve(SetEnabled, TriggersMessage.Switched({ trigger: wait({ updatedAt: 1_700_000_600_000 }) }))
        .resolve(LoadTriggers, twoTriggers)
        .expect(Locator.inside(group('scheduled'), row('t-wait')))
        .toHaveAttribute('data-trigger-enabled', 'on')
    }),
  )

  it.effect('scene: the agenda: live triggers by next fire, then waits, then off; spent one-shots fold under their thread', () =>
    Effect.gen(function* () {
      const spent = (id: string, lastFiredAt: number, threadId: string) =>
        wait({ id, title: `spent ${id}`, enabled: false, fires: 1, lastFiredAt, nextAt: null, nextText: null, action: { _tag: 'Wake', threadId } })
      const agenda = TriggersMessage.Loaded({
        now,
        triggers: [
          nightly(),
          wait(),
          wait({
            id: 't-pr',
            title: 'review PR #12',
            source: { type: 'github.pr', config: {} },
            summary: 'PR #12',
            once: false,
            nextAt: null,
            nextText: null,
            createdAt: now - 2 * 3_600_000,
          }),
          spent('s1', now - 3_600_000, 't1'),
          spent('s2', now - 7_200_000, 't1'),
          spent('s3', now - 60_000, 't2'),
        ],
      })
      const s = yield* HtmlScene.make(TriggersNoDeps, {}).pipe(Effect.map(s => s.resolve(triggersUrl.reading, triggersUrl.defaults)))
      s.resolve(LoadTriggers, agenda)
        .expectExact(LoadThreadTitles.make({ ids: ['t1', 't2'] }))
        .resolve(LoadThreadTitles, TriggersMessage.ReadThreadTitles({ titles: { t1: 'Fix login redirect', t2: 'Ship docs' } }))
        .expect(Locator.attr('data-trigger-view', 'live'))
        .toHaveText('Live 3')
        .expect(Locator.attr('data-trigger-view', 'spent'))
        .toHaveText('Spent 3')
        // A fired one-shot is history: it never sits among the triggers that will still fire.
        .expect(row('s1'))
        .toBeAbsent()
        .expect(Locator.attr('data-trigger-when', 't-pr'))
        .toHaveText('waiting 2h')
      // The sooner fire first, whatever order the list came in.
      assert.deepStrictEqual(
        s.all(Locator.inside(group('scheduled'), Locator.attr('data-trigger'))).map(node => node.attrs?.['data-trigger']),
        ['t-wait', 't-nightly'],
      )
      assert.deepStrictEqual(
        s.all(Locator.inside(group('waiting'), Locator.attr('data-trigger'))).map(node => node.attrs?.['data-trigger']),
        ['t-pr'],
      )

      s.click(Locator.attr('data-trigger-view', 'spent'))
        .resolve(triggersUrl.writing, undefined)
        // Folded by thread, the thread that fired last first, each saying how many and when.
        .expect(Locator.attr('data-spent-fold', 't2'))
        .toHaveText('Ship docs · 1last 1m ago')
        .expect(Locator.attr('data-spent-fold', 't1'))
        .toHaveAttribute('aria-expanded', 'false')
        .expect(row('s1'))
        .toBeAbsent()
        .click(Locator.attr('data-spent-fold', 't1'))
        .expect(Locator.attr('data-trigger-when', 's1'))
        .toHaveText('ran 1h ago')
      assert.deepStrictEqual(
        s.all(Locator.attr('data-spent-group')).map(node => node.attrs?.['data-spent-group']),
        ['t2', 't1'],
      )

      // A search narrows every group, by title, source or thread.
      s.click(Locator.attr('data-trigger-view', 'live'))
        .resolve(triggersUrl.writing, undefined)
        .type(Locator.attr('id', 'triggers-search'), 'deploy')
        .resolve(triggersUrl.writing, undefined)
        .expect(row('t-wait'))
        .toExist()
        .expect(row('t-nightly'))
        .toBeAbsent()
        .expect(row('t-pr'))
        .toBeAbsent()
    }),
  )

  // The list holds the newest 100 one-shots that are off, so at 100 there may be more and the tab must not claim a total.
  it.effect('scene: a list at its limit of spent triggers says there may be more', () =>
    Effect.gen(function* () {
      const spent = Array.from({ length: 100 }, (_, index) =>
        wait({ id: `s${index}`, enabled: false, fires: 1, lastFiredAt: now, nextAt: null, nextText: null }),
      )
      const s = yield* HtmlScene.make(TriggersNoDeps, {}).pipe(Effect.map(s => s.resolve(triggersUrl.reading, triggersUrl.defaults)))
      s.resolve(LoadTriggers, TriggersMessage.Loaded({ now, triggers: [nightly(), ...spent] }))
        .resolve(LoadThreadTitles, titled)
        .expect(Locator.attr('data-trigger-view', 'spent'))
        .toHaveText('Spent 100+')
        .expect(Locator.attr('data-trigger-view', 'live'))
        .toHaveText('Live 1')
    }),
  )

  it.effect('scene: an opened row opens the thread its trigger wakes', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TriggersNoDeps, {}).pipe(Effect.map(s => s.resolve(triggersUrl.reading, triggersUrl.defaults)))
      s.resolve(LoadTriggers, twoTriggers)
        .resolve(LoadThreadTitles, titled)
        .click(Locator.attr('data-trigger-history', 't-wait'))
        .resolve(triggersUrl.writing, undefined)
        .resolve(LoadHistory, TriggersMessage.LoadedHistory({ id: 't-wait', fires: [] }))
        .click(Locator.attr('data-trigger-thread', 't1'))
        .emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't1' } }))
    }),
  )

  it.effect('scene: a row opens that trigger’s history, and a fire names its outcome and why it fired', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TriggersNoDeps, {}).pipe(Effect.map(s => s.resolve(triggersUrl.reading, triggersUrl.defaults)))
      s.resolve(LoadTriggers, twoTriggers)
        .resolve(LoadThreadTitles, titled)
        .click(Locator.attr('data-trigger-history', 't-wait'))
        .resolve(triggersUrl.writing, undefined)
        .expectExact(LoadHistory.make({ id: 't-wait' }))
        .resolve(
          LoadHistory,
          TriggersMessage.LoadedHistory({
            id: 't-wait',
            fires: [fire(), fire({ id: 'f2', outcome: 'deduped', reason: 'dedup key run:abc:completed already fired' })],
          }),
        )
        .expect(Locator.attr('data-fire', 'f1'))
        .toExist()
        .expect(Locator.attr('data-fire', 'f1'))
        .toHaveAttribute('data-fire-outcome', 'fired')
        .expect(Locator.attr('data-fire-reason', 'f1'))
        .toHaveText('source timer: 30 minutes elapsed')
        .expect(Locator.attr('data-fire', 'f2'))
        .toHaveAttribute('data-fire-outcome', 'deduped')
        // The other trigger's history never opened: one row at a time.
        .expect(Locator.attr('data-history', 't-nightly'))
        .toBeAbsent()
        .click(Locator.attr('data-trigger-history', 't-wait'))
        .resolve(triggersUrl.writing, undefined)
        .expect(Locator.attr('data-history', 't-wait'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: no trigger says how to make one, and a failed read is an alert instead', () =>
    Effect.gen(function* () {
      const empty = yield* HtmlScene.make(TriggersNoDeps, {}).pipe(Effect.map(s => s.resolve(triggersUrl.reading, triggersUrl.defaults)))
      empty
        .resolve(LoadTriggers, TriggersMessage.Loaded({ triggers: [], now }))
        .expect(Locator.attr('id', 'triggers-empty'))
        .toHaveText('No trigger yet. Ask the agent to wake this thread on a timer, or add a project trigger file.')

      // A failed read knows nothing about the list: the alert says why, and no empty state claims there is none.
      const failed = yield* HtmlScene.make(TriggersNoDeps, {}).pipe(Effect.map(s => s.resolve(triggersUrl.reading, triggersUrl.defaults)))
      failed
        .resolve(LoadTriggers, TriggersMessage.Failed({ message: 'OperationDenied: triggers.list is not exposed by this server' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('OperationDenied: triggers.list is not exposed by this server')
        .expect(Locator.attr('id', 'triggers-empty'))
        .toBeAbsent()
      assert.lengthOf(failed.all(Locator.attr('data-trigger', 't-wait')), 0)
    }),
  )

  it.effect('scene: a history that failed to read says nothing fired only when it read, so a failure is an alert alone', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TriggersNoDeps, {}).pipe(Effect.map(s => s.resolve(triggersUrl.reading, triggersUrl.defaults)))
      s.resolve(LoadTriggers, twoTriggers)
        .resolve(LoadThreadTitles, titled)
        .click(Locator.attr('data-trigger-history', 't-wait'))
        .resolve(triggersUrl.writing, undefined)
        .expectExact(LoadHistory.make({ id: 't-wait' }))
        .resolve(LoadHistory, TriggersMessage.Failed({ message: 'OperationDenied: triggers.history is not exposed by this server' }))
        // A failed read knows nothing about the fires: the alert says why, and no empty state claims there are none.
        .expect(Locator.attr('data-history', 't-wait'))
        .toExist()
        .expect(Locator.attr('data-fire-empty'))
        .toBeAbsent()
        .expect(Locator.attr('data-fire-list'))
        .toBeAbsent()
        .expect(HtmlLocator.role('alert'))
        .toHaveText('OperationDenied: triggers.history is not exposed by this server')
      // And a history that did read, with no fire, still says so. The address bar named the trigger the first scene
      // opened; clearing it makes the second scene start collapsed.
      globalThis.history.replaceState(null, '', '/')
      const empty = yield* HtmlScene.make(TriggersNoDeps, {}).pipe(Effect.map(s => s.resolve(triggersUrl.reading, triggersUrl.defaults)))
      empty
        .resolve(LoadTriggers, twoTriggers)
        .resolve(LoadThreadTitles, titled)
        .click(Locator.attr('data-trigger-history', 't-wait'))
        .resolve(triggersUrl.writing, undefined)
        .expectExact(LoadHistory.make({ id: 't-wait' }))
        .resolve(LoadHistory, TriggersMessage.LoadedHistory({ id: 't-wait', fires: [] }))
        .expect(Locator.attr('data-fire-empty'))
        .toHaveText('Nothing has run yet.')
    }),
  )
})

describe('the Triggers panel is the triggers plugin’s own panel, and Settings keeps only its configuration', () => {
  it('is listed by the plugin as a rail panel drawn by its island, and contributes no Settings section of its own', () => {
    assert.deepInclude(triggersUi.triggersPanel, { _tag: 'PanelKind', plugin: 'triggers', id: 'triggers', rail: true, opensIn: 'main' })
    assert.deepStrictEqual(triggersUi.triggersPanel.source, { _tag: 'Island', module: '@notrecode/triggers/ui/triggers' })
    assert.deepStrictEqual(
      Object.keys(triggersUi),
      [
        'remindCommand',
        'runTriggerCommand',
        'cancelTriggerCommand',
        'threadRemindersItem',
        'threadAutomationsBand',
        'threadAutomationsCard',
        'threadAutomationsCardBody',
        'threadAutomationsEntries',
        'triggersPanel',
        'triggerIdChip',
        'triggerCodeChip',
        'triggerFireCard',
      ],
      'the triggers list is no Settings section any more',
    )
    assert.strictEqual(Island.component, Triggers)
  })

  it('exposes the trigger options as the built-in config, so Settings › Triggers lists that form', () => {
    assert.deepStrictEqual(Object.keys(TriggersConfig.fields), [
      'maxDepth',
      'reconcileIntervalMillis',
      'restartDelayMillis',
      'checkpointIntervalMillis',
      'quietLimitMillis',
      'supervise',
      'threadAutomations',
      'pullRequestEvents',
      'webhooks',
    ])
  })

  it.effect('draws the shared panel page: the Triggers header above its list', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TriggersNoDeps, {}).pipe(Effect.map(s => s.resolve(triggersUrl.reading, triggersUrl.defaults)))
      s.resolve(LoadTriggers, twoTriggers)
        .resolve(LoadThreadTitles, titled)
        .expect(Locator.attr('data-panel-header', ''))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-panel-header', ''), Locator.text('Triggers')))
        .toExist()
        .expect(Locator.attr('id', 'triggers-list'))
        .toExist()
    }),
  )

  // Writing-plugins rule 7: the Settings dialog and a Settings tab are two instances; each keeps its own read.
  it.effect('two instances keep their own state: a failed read in one leaves the other’s answer alone', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(TriggersNoDeps, {}).pipe(Effect.map(s => s.resolve(triggersUrl.reading, triggersUrl.defaults)))
      const second = yield* HtmlScene.make(TriggersNoDeps, {}).pipe(Effect.map(s => s.resolve(triggersUrl.reading, triggersUrl.defaults)))
      first.resolve(LoadTriggers, TriggersMessage.Failed({ message: 'boom' }))
      second.resolve(LoadTriggers, TriggersMessage.Loaded({ triggers: [], now }))
      first.expect(HtmlLocator.role('alert')).toExist().expect(Locator.attr('id', 'triggers-empty')).toBeAbsent()
      second.expect(Locator.attr('id', 'triggers-empty')).toExist().expect(HtmlLocator.role('alert')).toBeAbsent()
    }),
  )
})

describe('what the thread’s one line says of its automations', () => {
  const said = (...rows: ReadonlyArray<{ readonly enabled: boolean; readonly offBy?: 'archive' }>) =>
    ThreadBands.view(triggersUi.threadAutomationsBand, rows)?.text ?? null

  it('counts what is on, else what archiving the thread turned off, and nothing of what a person turned off', () => {
    assert.strictEqual(said({ enabled: true }, { enabled: false, offBy: 'archive' }), '1 trigger')
    assert.strictEqual(said({ enabled: false, offBy: 'archive' }, { enabled: false, offBy: 'archive' }), '2 triggers disabled')
    assert.isNull(said({ enabled: false }))
  })
})
