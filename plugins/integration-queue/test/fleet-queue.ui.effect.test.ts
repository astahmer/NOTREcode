import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { panelIcons } from '@notrecode/web-plugin/panel'
import { Effect } from 'effect'
import type { IntegrationEntry, LandingHistoryRow, LandingQueueEntry } from '../src/contracts.ts'
import {
  AskDropFleetLine,
  CopyFleetCommand,
  CopyFleetSha,
  DropFleetLine,
  LandingFleetMessage,
  LandingFleetNoDeps,
  LoadFleetLog,
  LoadLandingFleet,
  LoadOwners,
  RequeueFleetLine,
  RetryThreadLine,
  SaveFleetSetup,
} from '../src/ui/landing-fleet.ts'
import { queuePanel } from '../src/ui-metadata.ts'
import LandingIsland from '../src/ui/landing.ts'

/**
 * The Landing list: the fleet's queue and ledger (and, with All, the thread workspaces' queue) as the page shows them.
 * What it must never get wrong: one row per line whatever its attempts, Landing now on top and Next in order under it,
 * a refusal under Needs attention (never above "#2") with its first failing check inline, a machine failure told apart
 * from a refusal, every row's owner a link to its thread, and two panels keep their own folds.
 */

/** The fixed moment every scene draws from: 2m05s after the 23:30:00 ledger stamps. */
const baseTime = Date.parse('2026-12-08T23:30:00')
const now = baseTime + 125_000
const fullSha = '3d9f1e0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e'

const entry = (input: Partial<LandingQueueEntry> & Pick<LandingQueueEntry, 'position' | 'id' | 'bookmark' | 'status'>): LandingQueueEntry => ({
  since: '2026-12-08 23:30:00',
  sinceAt: baseTime,
  seq: null,
  detail: null,
  lane: null,
  lander: null,
  gate: null,
  firstRed: null,
  sha: null,
  reds: [],
  by: null,
  ...input,
})

const alpha = entry({ position: 3, id: '4f1c9a2b7d10', bookmark: 'l-r124-hmrb56', status: 'queued' })
const beta = entry({ position: 4, id: '7b2e4c9d1a83', bookmark: 'l-r124-boardcli', status: 'queued' })
const gamma = entry({ position: 1, id: 'd8162c4a9f70', bookmark: 'l-r124-alpha', status: 'running', lane: 1, lander: 'mac-1' })
const delta = entry({
  position: 6,
  id: '8d9e0f1a2b34',
  bookmark: 'l-r124-delta',
  status: 'refused',
  gate: 'tests',
  firstRed: 'packages/web-plugin/test/panel.system.test.ts > Panel parts > header count is the queue depth, not the history',
  reds: ['tests'],
  by: null,
  detail:
    'NOT_PUSHED gate=tests first=reds new=2; first new: packages/web-plugin/test/panel.system.test.ts > Panel parts > header count is the queue depth, not the history',
})
const epsilon = entry({
  position: 5,
  id: 'c3d4e5f6a7b8',
  bookmark: 'l-r124-epsilon',
  status: 'refused',
  detail: 'CONFLICTS VISION.md plugins/agent-loop/src/turn.ts',
})

const pushed: LandingHistoryRow = {
  n: 11,
  at: '2026-12-08 23:15:02',
  bookmark: 'l-r124-zeta',
  verdict: 'pushed',
  lane: 2,
  lander: 'builder-1',
  gateSeconds: 142,
  gateText: '2m22s',
  gate: null,
  sha: fullSha,
  firstRed: null,
  reds: [],
  by: null,
  detail: '(git batch of 1) 3d9f1e0 gate 2m22s (install 1 typecheck 7 lint 30 fmt 3 regen 12 map 5 features 5 tests 162 system 29 s)',
}

const historyRefused: LandingHistoryRow = {
  n: 8,
  at: '2026-12-08 22:34:51',
  bookmark: 'l-r124-delta',
  verdict: 'refused',
  lane: 2,
  lander: 'builder-1',
  gateSeconds: null,
  gateText: null,
  gate: 'tests',
  sha: null,
  firstRed: 'packages/web-plugin/test/panel.system.test.ts > Panel parts > header count is the queue depth, not the history',
  reds: ['tests'],
  by: null,
  detail:
    'NOT_PUSHED gate=tests first=reds new=2; first new: packages/web-plugin/test/panel.system.test.ts > Panel parts > header count is the queue depth, not the history',
}

const opened = (entries: ReadonlyArray<LandingQueueEntry>, history: ReadonlyArray<LandingHistoryRow> = [], landed: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(LandingFleetNoDeps, { source: 'fleet' })

    return s.resolve(LoadLandingFleet, LandingFleetMessage.Loaded({ entries: [...entries], history: [...history], threads: null, now, landed: [...landed] }))
  })

const row = (bookmark: string) => Locator.attr('data-fleet-row', bookmark)

/** Every row in the order the panel draws it. */
const order = (s: {
  readonly all: (locator: Locator.Locator) => ReadonlyArray<{ readonly attrs?: Readonly<Record<string, string | undefined>> | undefined }>
}): ReadonlyArray<string> => s.all(Locator.attr('data-fleet-row')).map(node => node.attrs?.['data-fleet-row'] ?? '')

describe('Fleet landing queue panel', () => {
  it.effect('the one Landing panel kind keeps the old Fleet id as an alias, and its island is the merged view', () =>
    Effect.sync(() => {
      if (queuePanel._tag !== 'PanelKind') throw new Error(`the landing view is a ${queuePanel._tag}, not a panel kind`)
      assert.strictEqual(queuePanel.plugin, 'integration-queue')
      assert.strictEqual(queuePanel.title, 'Landing queue')
      assert.strictEqual(queuePanel.multiple, true)
      assert.deepStrictEqual(queuePanel.aliases, ['integration-queue-fleet'])
      assert.deepStrictEqual(queuePanel.source, { _tag: 'Island', module: '@notrecode/integration-queue/ui/landing' })
      assert.isDefined(LandingIsland.component)
      assert.isDefined(LandingIsland.events)
    }),
  )

  it.effect('scene: running, then the line, then the verdicts, each row with one right-hand verdict and no helper copy', () =>
    Effect.gen(function* () {
      const s = yield* opened([alpha, gamma, beta], [pushed, historyRefused])
      s.expect(Locator.attr('data-panel-header')).toHaveText(/Fleet queue[\s\S]*Refresh/u)
      // The header count is the live queue: the running lanes plus the line, never the verdicts under them.
      assert.strictEqual(s.get(Locator.attr('data-panel-count')).attrs?.['data-panel-count'], '3')
      // The intro paragraph, the two section notes and the folded "Why" button are gone.
      s.expect(Locator.text('The lead’s land queue', { exact: false })).toBeAbsent()
      s.expect(Locator.text('The lane gating this batch', { exact: false })).toBeAbsent()
      s.expect(Locator.text('Popped top first', { exact: false })).toBeAbsent()
      s.expect(Locator.attr('data-fleet-why')).toBeAbsent()
      assert.deepStrictEqual(order(s), ['l-r124-alpha', 'l-r124-hmrb56', 'l-r124-boardcli', 'l-r124-delta', 'l-r124-zeta'])
      s.expect(Locator.attr('data-fleet-group', 'now')).toHaveText('Landing now1')
      s.expect(Locator.attr('data-fleet-group', 'next')).toHaveText('Next2')
      s.expect(Locator.attr('data-fleet-group', 'attention')).toHaveText('Needs attention1')
      s.expect(Locator.attr('data-fleet-group', 'recent')).toHaveText('Recent1')
      s.expect(Locator.inside(row('l-r124-alpha'), Locator.attr('data-fleet-lane'))).toHaveText('lane 1 · mac-1 · 2m 05s')
      s.expect(Locator.inside(row('l-r124-alpha'), Locator.attr('data-fleet-lane'))).toHaveAttribute('data-fleet-elapsed', '2m 05s')
      // A running row's elapsed time replaces the last-event stamp.
      s.expect(Locator.inside(row('l-r124-alpha'), Locator.attr('data-fleet-meta'))).toBeAbsent()
      s.expect(Locator.inside(row('l-r124-alpha'), Locator.attr('data-fleet-verdict'))).toHaveText('Landing')
      s.expect(Locator.inside(row('l-r124-hmrb56'), Locator.attr('data-fleet-verdict'))).toHaveText('#1')
      s.expect(Locator.inside(row('l-r124-boardcli'), Locator.attr('data-fleet-verdict'))).toHaveText('#2')
      // The stamp is relative, with the ledger's own timestamp in its tooltip.
      s.expect(Locator.inside(row('l-r124-hmrb56'), Locator.attr('data-fleet-meta'))).toHaveText('2m ago')
      s.expect(Locator.inside(row('l-r124-hmrb56'), Locator.attr('data-fleet-meta'))).toHaveAttribute('data-tip', '2026-12-08 23:30:00')
      s.expect(Locator.inside(row('l-r124-zeta'), Locator.attr('data-fleet-verdict'))).toHaveText('Pushed')
      s.expect(Locator.inside(row('l-r124-zeta'), Locator.attr('data-fleet-gate'))).toHaveText('2m 22s')
      s.expect(Locator.inside(row('l-r124-zeta'), Locator.attr('data-fleet-sha'))).toHaveText('3d9f1e0Copy')
      s.expect(Locator.inside(row('l-r124-zeta'), Locator.attr('data-fleet-sha'))).toHaveAttribute('data-fleet-sha', fullSha)
      s.expect(Locator.attr('data-fleet-copy', fullSha)).toHaveAttribute('data-tip', `Copy ${fullSha}`)
      // A settled verdict is not drawn twice when the file still holds its line.
      s.expect(row('l-r124-delta')).toHaveCount(1)
      s.expect(Locator.attr('data-fleet-section', 'waiting')).toBeAbsent()
    }),
  )

  it.effect('scene: a refusal keeps its first failing check inline and opens it whole', () =>
    Effect.gen(function* () {
      const s = yield* opened([gamma, alpha], [historyRefused])
      s.expect(Locator.inside(row('l-r124-hmrb56'), Locator.attr('data-fleet-check'))).toBeAbsent()
      s.expect(Locator.attr('data-fleet-check', 'l-r124-delta')).toHaveAttribute('aria-expanded', 'false')
      // Closed, the line leads with the gate and the assertion that failed, not the file path.
      s.expect(Locator.attr('data-fleet-check', 'l-r124-delta')).toHaveText('tests failed — header count is the queue depth, not the history')
      // Opening the row swaps that same line for the whole first red, path and suite chain included, once.
      s.click(Locator.attr('data-fleet-check', 'l-r124-delta'))
        .expect(Locator.attr('data-fleet-check', 'l-r124-delta'))
        .toHaveAttribute('aria-expanded', 'true')
        .expect(Locator.attr('data-fleet-check', 'l-r124-delta'))
        .toHaveText('tests failed — packages/web-plugin/test/panel.system.test.ts > Panel parts > header count is the queue depth, not the history')
        .expect(Locator.attr('data-fleet-check', 'l-r124-delta'))
        .toHaveCount(1)
      s.click(Locator.attr('data-fleet-check', 'l-r124-delta'))
        .expect(Locator.attr('data-fleet-check', 'l-r124-delta'))
        .toHaveText('tests failed — header count is the queue depth, not the history')
      // A queue line the ledger refused while the file still holds it shows the same inline check.
      const held = yield* opened([delta, alpha])
      held.expect(Locator.attr('data-fleet-check', 'l-r124-delta')).toExist()
      held.expect(Locator.inside(row('l-r124-delta'), Locator.attr('data-fleet-verdict'))).toHaveText('Refused')
    }),
  )

  it.effect('scene: a refusal never sits above "Queued #2", whatever the file order', () =>
    Effect.gen(function* () {
      const s = yield* opened([epsilon, alpha, beta])
      assert.deepStrictEqual(order(s), ['l-r124-hmrb56', 'l-r124-boardcli', 'l-r124-epsilon'])
      s.expect(Locator.inside(row('l-r124-hmrb56'), Locator.attr('data-fleet-verdict'))).toHaveText('#1')
      s.expect(Locator.inside(row('l-r124-boardcli'), Locator.attr('data-fleet-verdict'))).toHaveText('#2')
      s.expect(Locator.inside(row('l-r124-epsilon'), Locator.attr('data-fleet-verdict'))).toHaveText('Refused')
      s.expect(Locator.attr('data-fleet-check', 'l-r124-epsilon')).toHaveText('Merge conflict — VISION.md plugins/agent-loop/src/turn.ts')
    }),
  )

  it.effect('scene: a refusal whose raw payload never became plain words still never shows its JSON', () =>
    Effect.gen(function* () {
      const rawLint = entry({
        position: 7,
        id: '9b8c7d6e5f40',
        bookmark: 'l-r124-rawlint',
        status: 'refused',
        gate: 'lint',
        detail:
          'NOT_PUSHED agent-imp-l-r124-rawlint gate=lint reds=lint,map,tests first={"task":"lint","key":"3064d76f5046","ok":false,"detail":"x effect-antislop(rule): boom"}',
      })
      const s = yield* opened([rawLint])
      s.expect(Locator.attr('data-fleet-check', 'l-r124-rawlint')).toHaveText('lint failed')
      s.expect(Locator.inside(row('l-r124-rawlint'), Locator.text('NOT_PUSHED', { exact: false }))).toBeAbsent()
      s.expect(Locator.inside(row('l-r124-rawlint'), Locator.text('"task"', { exact: false }))).toBeAbsent()
    }),
  )

  it.effect('scene: a long bookmark keeps one line with both ends visible in a narrow dock and its full name in data-tip', () =>
    Effect.gen(function* () {
      const long = entry({ position: 8, id: 'a1b2c3d4e5f6', bookmark: 'l-port-sweep-remote-extra-long-name', status: 'queued' })
      const s = yield* opened([long])
      const bookmark = Locator.inside(row('l-port-sweep-remote-extra-long-name'), Locator.attr('data-tip', 'l-port-sweep-remote-extra-long-name'))
      s.expect(bookmark).toExist()
      s.expect(Locator.attr('data-fleet-bookmark-full')).toHaveText('l-port-sweep-remote-extra-long-name')
      s.expect(Locator.attr('data-fleet-bookmark-short')).toHaveText(/…/u)
    }),
  )

  it.effect('scene: the pushed sha is seven characters with a copy button that copies all forty and confirms', () =>
    Effect.gen(function* () {
      const s = yield* opened([], [pushed])
      s.expect(Locator.inside(row('l-r124-zeta'), Locator.attr('data-fleet-sha'))).toHaveText('3d9f1e0Copy')
      s.expect(Locator.attr('data-fleet-copy', fullSha)).toHaveText('Copy')
      s.click(Locator.attr('data-fleet-copy', fullSha))
        .expectExact(CopyFleetSha.make({ sha: fullSha }))
        .resolve(CopyFleetSha, LandingFleetMessage.Copied({ sha: fullSha, ok: true }))
      s.expect(Locator.attr('data-fleet-copy', fullSha)).toHaveText('Copied')
    }),
  )

  it.effect('scene: the Log control opens the refused note and its failing gate log in place', () =>
    Effect.gen(function* () {
      const s = yield* opened([gamma, alpha], [historyRefused])
      s.expect(Locator.attr('data-fleet-log', 'l-r124-delta')).toHaveText('Log')
      s.click(Locator.attr('data-fleet-log', 'l-r124-delta'))
        .expectExact(LoadFleetLog.make({ bookmark: 'l-r124-delta', gate: 'tests' }))
        .expect(Locator.attr('data-fleet-log', 'l-r124-delta'))
        .toHaveAttribute('aria-expanded', 'true')
        .expect(Locator.attr('data-fleet-log-loading', 'l-r124-delta'))
        .toExist()
        .resolve(
          LoadFleetLog,
          LandingFleetMessage.LogLoaded({
            bookmark: 'l-r124-delta',
            result: {
              note: 'l-r124-delta refused 2026-12-08 22:34:51\ngate log: /fleet/state/gate-logs/20261208-223451-l-r124-delta\n',
              gateDir: '/fleet/state/gate-logs/20261208-223451-l-r124-delta',
              files: [{ name: 'tests.log', text: 'FAIL header count is the queue depth' }],
              truncated: false,
            },
          }),
        )
      s.expect(Locator.attr('data-fleet-log-panel', 'l-r124-delta')).toHaveText(/20261208-223451-l-r124-delta[\s\S]*tests\.log[\s\S]*FAIL header count/u)
      const failed = yield* opened([alpha], [historyRefused])
      failed
        .click(Locator.attr('data-fleet-log', 'l-r124-delta'))
        .expectExact(LoadFleetLog.make({ bookmark: 'l-r124-delta', gate: 'tests' }))
        .resolve(LoadFleetLog, LandingFleetMessage.LogFailed({ bookmark: 'l-r124-delta', message: 'the note is unreadable' }))
      failed.expect(Locator.attr('data-fleet-log-error', 'l-r124-delta')).toHaveText('the note is unreadable')
    }),
  )

  it.effect('scene: a JSON gate log shows its detail lines instead of escaped newlines', () =>
    Effect.gen(function* () {
      const s = yield* opened([alpha], [historyRefused])
      s.click(Locator.attr('data-fleet-log', 'l-r124-delta'))
        .expectExact(LoadFleetLog.make({ bookmark: 'l-r124-delta', gate: 'tests' }))
        .resolve(
          LoadFleetLog,
          LandingFleetMessage.LogLoaded({
            bookmark: 'l-r124-delta',
            result: {
              note: '',
              gateDir: '/fleet/state/gate-logs/20261208-223451-l-r124-delta',
              files: [{ name: 'lint.log', text: JSON.stringify({ task: 'lint', detail: 'line one\n  x rule: boom\n' }) }],
              truncated: false,
            },
          }),
        )
      s.expect(Locator.attr('data-fleet-log-panel', 'l-r124-delta')).toHaveText(/line one[\s\S]*x rule: boom/u)
      s.expect(Locator.inside(Locator.attr('data-fleet-log-panel', 'l-r124-delta'), Locator.text('\\n', { exact: false }))).toBeAbsent()
    }),
  )

  it.effect('scene: a verdict keeps its own glyph, so a refusal never reads as pending', () =>
    Effect.gen(function* () {
      const s = yield* opened([gamma, alpha], [pushed, historyRefused])
      const glyph = (bookmark: string) => s.get(Locator.inside(row(bookmark), Locator.attr('data-fleet-glyph')))?.attrs?.['class'] ?? ''
      assert.include(glyph('l-r124-zeta'), panelIcons.check)
      assert.include(glyph('l-r124-delta'), panelIcons.xCircle)
      assert.include(glyph('l-r124-alpha'), panelIcons.bolt)
      assert.notInclude(glyph('l-r124-delta'), panelIcons.clock)
      assert.notInclude(glyph('l-r124-hmrb56'), panelIcons.clock)
    }),
  )

  it.effect('scene: a row keeps one relative stamp and one lane chip, and its check keeps the whole failing text', () =>
    Effect.gen(function* () {
      const s = yield* opened([gamma, epsilon])
      // The relative stamp carries the ledger's own moment in its tooltip.
      s.expect(Locator.inside(row('l-r124-epsilon'), Locator.attr('data-fleet-meta'))).toHaveText('2m ago')
      s.expect(Locator.inside(row('l-r124-epsilon'), Locator.attr('data-fleet-meta'))).toHaveAttribute('data-tip', '2026-12-08 23:30:00')
      s.expect(Locator.inside(row('l-r124-epsilon'), Locator.attr('data-fleet-check'))).toHaveCount(1)
      s.expect(Locator.inside(row('l-r124-epsilon'), Locator.attr('data-fleet-verdict'))).toHaveText('Refused')
      // A row with no lane draws no lane chip at all.
      s.expect(Locator.inside(row('l-r124-epsilon'), Locator.attr('data-fleet-lane'))).toBeAbsent()
    }),
  )

  it.effect('scene: two panels keep their own fold', () =>
    Effect.gen(function* () {
      const first = yield* opened([alpha], [historyRefused])
      const second = yield* opened([alpha], [historyRefused])
      first.click(Locator.attr('data-fleet-check', 'l-r124-delta'))
      first.expect(Locator.attr('data-fleet-check', 'l-r124-delta')).toHaveAttribute('aria-expanded', 'true')
      second.expect(Locator.attr('data-fleet-check', 'l-r124-delta')).toHaveAttribute('aria-expanded', 'false').expect(row('l-r124-delta')).toExist()
      second
        .click(Locator.attr('data-fleet-check', 'l-r124-delta'))
        .expect(Locator.attr('data-fleet-check', 'l-r124-delta'))
        .toHaveAttribute('aria-expanded', 'true')
      first.expect(Locator.attr('data-fleet-check', 'l-r124-delta')).toHaveAttribute('aria-expanded', 'true')
    }),
  )

  it.effect('scene: an empty queue says so, and a failed read never draws the empty state', () =>
    Effect.gen(function* () {
      const empty = yield* opened([])
      empty.expect(Locator.attr('data-fleet-empty')).toHaveText(/The queue is empty[\s\S]*Nothing is queued to land yet/u)
      const failed = yield* Effect.gen(function* () {
        const s = yield* HtmlScene.make(LandingFleetNoDeps, { source: 'fleet' })

        return s.resolve(LoadLandingFleet, LandingFleetMessage.Failed({ message: 'the queue’s ledger could not be read at /fleet/ledger.tsv' }))
      })
      failed
        .expect(Locator.attr('data-fleet-error'))
        .toHaveText(/the queue’s ledger could not be read at \/fleet\/ledger\.tsv/u)
        .expect(Locator.attr('data-fleet-empty'))
        .toBeAbsent()
        .expect(Locator.attr('data-fleet-setup'))
        .toBeAbsent()
        .expect(row('l-r124-alpha'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: an unconfigured fleet draws its setup form prefilled, and Save sends both paths together', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LandingFleetNoDeps, { source: 'fleet' })
      s.resolve(LoadLandingFleet, LandingFleetMessage.Setup({ queue: '/fleet/land-queue.txt', ledger: '/fleet/ledger.tsv' }))
        .expect(Locator.attr('data-fleet-setup'))
        .toExist()
        .expect(Locator.attr('data-fleet-error'))
        .toBeAbsent()
        .expect(Locator.attr('data-fleet-empty'))
        .toBeAbsent()
        .expect(Locator.attr('data-fleet-queue-input'))
        .toHaveValue('/fleet/land-queue.txt')
        .expect(Locator.attr('data-fleet-ledger-input'))
        .toHaveValue('/fleet/ledger.tsv')
        .expect(Locator.attr('data-fleet-save'))
        .toExist()
      const command = `notre config set integration-queue.fleet '{"queue":"/fleet/land-queue.txt","ledger":"/fleet/ledger.tsv"}'`
      s.expect(Locator.attr('data-fleet-command-text')).toHaveText(command)
      s.click(Locator.attr('data-fleet-copy-command'))
        .expectExact(CopyFleetCommand.make({ text: command }))
        .resolve(CopyFleetCommand, LandingFleetMessage.SetupCopied({ text: command, ok: true }))
      s.expect(Locator.attr('data-fleet-copy-command')).toHaveAttribute('data-tip', 'Copied')
      s.click(Locator.attr('data-fleet-save'))
        .expectExact(SaveFleetSetup.make({ queue: '/fleet/land-queue.txt', ledger: '/fleet/ledger.tsv' }))
        .resolve(SaveFleetSetup, LandingFleetMessage.SaveFailed({ message: 'the path must be absolute' }))
      s.expect(Locator.attr('data-fleet-setup-error')).toHaveText('the path must be absolute')
      s.click(Locator.attr('data-fleet-save'))
        .expectExact(SaveFleetSetup.make({ queue: '/fleet/land-queue.txt', ledger: '/fleet/ledger.tsv' }))
        .resolve(SaveFleetSetup, LandingFleetMessage.Saved())
      // Saving reloads the queue; once it answers, the setup form is gone.
      s.resolve(LoadLandingFleet, LandingFleetMessage.Loaded({ entries: [alpha], history: [], threads: null, now }))
      s.expect(Locator.attr('data-fleet-setup')).toBeAbsent()
      s.expect(row('l-r124-hmrb56')).toExist()

      // Save waits until both paths are present.
      const blank = yield* HtmlScene.make(LandingFleetNoDeps, { source: 'fleet' })
      blank
        .resolve(LoadLandingFleet, LandingFleetMessage.Setup({ queue: '', ledger: '/fleet/ledger.tsv' }))
        .expect(Locator.attr('data-fleet-save'))
        .toHaveAttribute('disabled', '')
      // Typing another path updates the command before it is copied.
      blank.type(Locator.attr('data-fleet-queue-input'), '/fleet/other.txt')
      blank
        .expect(Locator.attr('data-fleet-command-text'))
        .toHaveText(`notre config set integration-queue.fleet '{"queue":"/fleet/other.txt","ledger":"/fleet/ledger.tsv"}'`)
    }),
  )

  it.effect('scene: the error hint carries the copyable command prefilled with the last form values', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LandingFleetNoDeps, { source: 'fleet' })
      s.resolve(LoadLandingFleet, LandingFleetMessage.Setup({ queue: '/fleet/q.txt', ledger: '/fleet/l.tsv' }))
      s.click(Locator.attr('data-fleet-refresh'))
        .expectExact(LoadLandingFleet.make({ threads: false }))
        .resolve(LoadLandingFleet, LandingFleetMessage.Failed({ message: 'the queue file is gone' }))
      const command = `notre config set integration-queue.fleet '{"queue":"/fleet/q.txt","ledger":"/fleet/l.tsv"}'`
      s.expect(Locator.attr('data-fleet-hint-command')).toExist()
      s.expect(Locator.attr('data-fleet-command-text')).toHaveText(command)
      s.click(Locator.attr('data-fleet-copy-command'))
        .expectExact(CopyFleetCommand.make({ text: command }))
        .resolve(CopyFleetCommand, LandingFleetMessage.SetupCopied({ text: command, ok: true }))
      s.expect(Locator.attr('data-fleet-copy-command')).toHaveAttribute('data-tip', 'Copied')
    }),
  )
  it.effect('scene: one row per line: three attempts of a branch are one row with three marks, its history one click away', () =>
    Effect.gen(function* () {
      const attempt = (input: Partial<LandingHistoryRow> & Pick<LandingHistoryRow, 'n' | 'at' | 'verdict'>): LandingHistoryRow => ({
        bookmark: 'fix/mistral-reasoning-fallback-b8f7186b',
        lane: 1,
        lander: 'cachyos',
        gateSeconds: null,
        gateText: null,
        gate: null,
        sha: null,
        firstRed: null,
        reds: [],
        by: 'thread-b8f7186b',
        detail: '',
        ...input,
      })
      const lint = 'effect-antislop(separate-yields-from-the-return): Put a blank line between the last `yield*` and the `return`'
      const history = [
        attempt({ n: 1475, at: '2026-12-08 23:29:01', verdict: 'pushed', sha: fullSha, gateSeconds: 111, gateText: '1m51s' }),
        attempt({ n: 1474, at: '2026-12-08 23:25:06', verdict: 'refused', gate: 'lint', reds: ['lint'], firstRed: lint }),
        attempt({ n: 1473, at: '2026-12-08 23:21:48', verdict: 'refused', gate: 'lint', reds: ['lint', 'fmt'], firstRed: lint }),
      ]
      const s = (yield* opened([], history)).resolve(LoadOwners, LandingFleetMessage.OwnersSeen({ owners: {} }))
      s.expect(row('fix/mistral-reasoning-fallback-b8f7186b')).toHaveCount(1)
      s.expect(Locator.inside(row('fix/mistral-reasoning-fallback-b8f7186b'), Locator.attr('data-fleet-verdict'))).toHaveText('Pushed')
      assert.deepStrictEqual(
        s.all(Locator.attr('data-fleet-attempt')).map(node => node.attrs?.['data-fleet-attempt']),
        ['refused', 'refused', 'pushed'],
      )
      s.expect(Locator.attr('data-fleet-history')).toBeAbsent()
      s.click(Locator.attr('data-fleet-attempts', '3'))
        .expect(Locator.attr('data-fleet-history-row'))
        .toHaveCount(3)
        .expect(Locator.attr('data-fleet-history', 'fleet:fix/mistral-reasoning-fallback-b8f7186b'))
        .toHaveText(/#1 · refused · lint[\s\S]*#2 · refused · lint[\s\S]*#3 · pushed · 1m 51s/u)
      // A line refused twice the same way says so: its owner's fix did not take.
      const stuck = (yield* opened([], history.slice(1))).resolve(LoadOwners, LandingFleetMessage.OwnersSeen({ owners: {} }))
      stuck.expect(Locator.attr('data-fleet-group', 'attention')).toHaveText('Needs attention1')
      stuck.expect(Locator.attr('data-fleet-repeat', '1')).toHaveText('Same failure as attempt 1')
      stuck.expect(Locator.attr('data-fleet-check', 'fix/mistral-reasoning-fallback-b8f7186b')).toHaveText(/^lint failed — effect-antislop/u)
    }),
  )

  it.effect('scene: a machine failure is told apart from a refusal, and a line it requeued keeps its place in Next', () =>
    Effect.gen(function* () {
      const hostFailed: LandingHistoryRow = {
        ...historyRefused,
        n: 20,
        at: '2026-12-08 23:20:00',
        bookmark: 'l-hot-default',
        verdict: 'host-failed',
        gate: null,
        reds: [],
        firstRed: null,
        detail: 'lander mac-1 answered nothing (ssh 255)',
      }
      const requeued = entry({ position: 1, id: '', bookmark: 'l-hot-default', status: 'queued' })
      const s = yield* opened([requeued], [hostFailed])
      s.expect(Locator.inside(row('l-hot-default'), Locator.attr('data-fleet-verdict'))).toHaveText('#1')
      // The machine failure is not an attempt of the branch: the row has one attempt, so no marks.
      s.expect(Locator.inside(row('l-hot-default'), Locator.attr('data-fleet-attempts'))).toBeAbsent()
      const settled = yield* opened([], [hostFailed, historyRefused])
      settled.expect(Locator.inside(row('l-hot-default'), Locator.attr('data-fleet-verdict'))).toHaveText('Machine failed')
      settled.expect(Locator.attr('data-fleet-check', 'l-hot-default')).toHaveText('lander mac-1 answered nothing (ssh 255)')
      settled.expect(Locator.inside(row('l-hot-default'), Locator.attr('data-fleet-log'))).toBeAbsent()
      settled.expect(Locator.inside(row('l-r124-delta'), Locator.attr('data-fleet-verdict'))).toHaveText('Refused')
      settled.expect(Locator.inside(row('l-r124-delta'), Locator.attr('data-fleet-log'))).toExist()
      const glyph = (bookmark: string) => settled.get(Locator.inside(row(bookmark), Locator.attr('data-fleet-glyph')))?.attrs?.['class'] ?? ''
      assert.include(glyph('l-hot-default'), panelIcons.box)
      assert.notInclude(glyph('l-hot-default'), panelIcons.xCircle)
    }),
  )

  it.effect('scene: a machine failure after a refusal leaves the row refused, with only the real attempts', () =>
    Effect.gen(function* () {
      const hostFailed: LandingHistoryRow = {
        ...historyRefused,
        n: 9,
        at: '2026-12-08 22:40:00',
        verdict: 'host-failed',
        gate: null,
        reds: [],
        firstRed: null,
        detail: 'ssh 255',
      }
      const s = yield* opened([], [hostFailed, historyRefused])
      s.expect(Locator.inside(row('l-r124-delta'), Locator.attr('data-fleet-verdict'))).toHaveText('Refused')
      s.expect(Locator.attr('data-fleet-check', 'l-r124-delta')).toHaveText(/^tests failed/u)
      s.expect(Locator.inside(row('l-r124-delta'), Locator.attr('data-fleet-attempts'))).toBeAbsent()
    }),
  )

  it.effect('scene: a refused line main already holds leaves Needs attention and reads On main', () =>
    Effect.gen(function* () {
      const s = yield* opened([], [historyRefused], ['l-r124-delta'])
      s.expect(Locator.attr('data-fleet-group', 'attention')).toBeAbsent()
      s.expect(Locator.attr('data-fleet-group', 'recent')).toHaveText('Recent1')
      s.expect(Locator.inside(row('l-r124-delta'), Locator.attr('data-fleet-verdict'))).toHaveText('On main')
      s.expect(Locator.attr('data-fleet-check', 'l-r124-delta')).toBeAbsent()
      s.expect(Locator.inside(row('l-r124-delta'), Locator.attr('data-fleet-action', 'requeue'))).toBeAbsent()
    }),
  )

  it.effect('scene: a section folds shut and opens again, each panel keeping its own folds', () =>
    Effect.gen(function* () {
      const s = yield* opened([gamma, alpha, beta], [historyRefused])
      const other = yield* opened([gamma, alpha, beta], [historyRefused])
      s.expect(Locator.attr('data-fleet-group-toggle', 'next')).toHaveAttribute('aria-expanded', 'true')
      s.click(Locator.attr('data-fleet-group-toggle', 'next'))
      s.expect(Locator.attr('data-fleet-group-toggle', 'next')).toHaveAttribute('aria-expanded', 'false')
      s.expect(Locator.attr('data-fleet-group', 'next')).toHaveText('Next2')
      assert.deepStrictEqual(order(s), ['l-r124-alpha', 'l-r124-delta'])
      assert.deepStrictEqual(order(other), ['l-r124-alpha', 'l-r124-hmrb56', 'l-r124-boardcli', 'l-r124-delta'])
      s.click(Locator.attr('data-fleet-group-toggle', 'next'))
      assert.deepStrictEqual(order(s), ['l-r124-alpha', 'l-r124-hmrb56', 'l-r124-boardcli', 'l-r124-delta'])
    }),
  )

  it.effect('scene: the owner is a link to its thread, Cmd-click opens it in a background tab, a person stays plain text', () =>
    Effect.gen(function* () {
      const owned = entry({ position: 1, id: '', bookmark: 'l-hot-default', status: 'queued', by: 'thread-edd97ec6' })
      const person = entry({ position: 2, id: '', bookmark: 'l-lead-line', status: 'queued', by: 'lead' })
      const s = yield* HtmlScene.make(LandingFleetNoDeps, { source: 'fleet' })
      s.resolve(LoadLandingFleet, LandingFleetMessage.Loaded({ entries: [owned, person], history: [], threads: null, now }))
        .expectExact(LoadOwners.make({ refs: ['thread-edd97ec6'] }))
        .expect(Locator.attr('data-fleet-owner', 'thread-edd97ec6'))
        .toHaveText('thread edd97ec6')
        .resolve(
          LoadOwners,
          LandingFleetMessage.OwnersSeen({ owners: { 'thread-edd97ec6': { id: 'edd97ec6-9940-4ba2-ad0e-8db35b393750', title: 'Hot default' } } }),
        )
      s.expect(Locator.attr('data-fleet-owner', 'thread-edd97ec6')).toHaveText('Hot default')
      // A person who queued a line is named, never offered as a thread to open.
      s.expect(Locator.attr('data-fleet-owner', 'lead')).toHaveText('lead')
      s.expect(Locator.attr('data-tip', 'Open lead')).toBeAbsent()
      s.expect(Locator.attr('data-fleet-owner', 'thread-edd97ec6')).toHaveAttribute('data-tip', 'Open Hot default')
      const pointer = { button: 0, shift: false, ctrl: false, alt: false, meta: false, pointerType: 'mouse' }
      s.fire(Locator.attr('data-fleet-owner', 'thread-edd97ec6'), 'click', { ...pointer, meta: true }).emitted(
        IslandEvents.RunCommand({
          command: 'thread.open',
          input: { threadId: 'edd97ec6-9940-4ba2-ad0e-8db35b393750', title: 'Hot default', newTab: true, background: true },
        }),
      )
    }),
  )

  it.effect("scene: a line whose owner is a thread offers the plugins' thread entries, run on that thread", () =>
    Effect.gen(function* () {
      pageMenuItems.provide(() => [
        {
          _tag: 'MenuItem',
          plugin: 'code-viewer',
          id: 'open-change-set',
          menu: 'thread.row',
          title: 'Open changes in viewer',
          command: 'page.codeviewer.open',
          input: { source: { _tag: 'ChangeSet', thread: '{threadId}' } },
        },
      ])
      yield* Effect.addFinalizer(() => Effect.sync(() => pageMenuItems.provide(() => [])))
      const owned = entry({ position: 1, id: '', bookmark: 'l-hot-default', status: 'queued', by: 'thread-edd97ec6' })
      const person = entry({ position: 2, id: '', bookmark: 'l-lead-line', status: 'queued', by: 'lead' })
      const s = yield* HtmlScene.make(LandingFleetNoDeps, { source: 'fleet' })
      s.resolve(LoadLandingFleet, LandingFleetMessage.Loaded({ entries: [owned, person], history: [], threads: null, now }))
        .expectExact(LoadOwners.make({ refs: ['thread-edd97ec6'] }))
        .resolve(
          LoadOwners,
          LandingFleetMessage.OwnersSeen({ owners: { 'thread-edd97ec6': { id: 'edd97ec6-9940-4ba2-ad0e-8db35b393750', title: 'Hot default' } } }),
        )
      // A person's line names no thread, so nothing a thread offers is drawn on it.
      s.expect(Locator.inside(row('l-lead-line'), Locator.attr('data-fleet-entry'))).toBeAbsent()
      s.expect(Locator.inside(row('l-hot-default'), Locator.attr('data-fleet-entry', 'plugin:code-viewer/open-change-set'))).toHaveText(
        'Open changes in viewer',
      )
      s.click(Locator.inside(row('l-hot-default'), Locator.attr('data-fleet-entry', 'plugin:code-viewer/open-change-set'))).emitted(
        IslandEvents.RunCommand({ command: 'codeviewer.open', input: { source: { _tag: 'ChangeSet', thread: 'edd97ec6-9940-4ba2-ad0e-8db35b393750' } } }),
      )
    }).pipe(Effect.scoped),
  )

  it.effect('scene: Requeue a refused line, Drop a waiting one after asking, and the list reads again', () =>
    Effect.gen(function* () {
      const s = yield* opened([alpha], [historyRefused])
      s.expect(Locator.inside(row('l-r124-delta'), Locator.attr('data-fleet-action', 'drop'))).toBeAbsent()
      s.click(Locator.inside(row('l-r124-delta'), Locator.attr('data-fleet-action', 'requeue')))
        .expectExact(RequeueFleetLine.make({ bookmark: 'l-r124-delta' }))
        .resolve(RequeueFleetLine, LandingFleetMessage.Acted({ notice: 'Queued again: l-r124-delta waits at the back of the line.' }))
        .expectExact(LoadLandingFleet.make({ threads: false }))
      s.expect(Locator.attr('data-fleet-notice')).toHaveText('Queued again: l-r124-delta waits at the back of the line.')
      s.resolve(LoadLandingFleet, LandingFleetMessage.Loaded({ entries: [alpha], history: [historyRefused], threads: null, now }))
      s.expect(Locator.inside(row('l-r124-hmrb56'), Locator.attr('data-fleet-action', 'requeue'))).toBeAbsent()
      s.click(Locator.inside(row('l-r124-hmrb56'), Locator.attr('data-fleet-action', 'drop')))
        .expectExact(AskDropFleetLine.make({ bookmark: 'l-r124-hmrb56' }))
        .resolve(AskDropFleetLine, LandingFleetMessage.ConfirmedDrop({ bookmark: 'l-r124-hmrb56' }))
        .expectExact(DropFleetLine.make({ bookmark: 'l-r124-hmrb56' }))
        .resolve(DropFleetLine, LandingFleetMessage.ActFailed({ message: 'l-r124-hmrb56 is running its gate' }))
      s.expect(Locator.attr('data-fleet-notice')).toHaveText('l-r124-hmrb56 is running its gate')
    }),
  )

  it.effect('scene: All lists the thread workspaces beside the fleet in the same sections, each with its source and its own write', () =>
    Effect.gen(function* () {
      const threadEntry = (input: Partial<IntegrationEntry> & Pick<IntegrationEntry, 'id' | 'status'>): IntegrationEntry => ({
        thread: '6d23cd3a-1111-4222-8333-944445555666',
        project: '/fleet/notre-live-proj',
        base: 'main',
        target: '/fleet/notre-live-proj#main',
        attempts: 1,
        runId: null,
        description: 'Quota freshness',
        requestedBy: { id: 'alice', kind: 'human', installation: null },
        enqueuedAt: baseTime,
        startedAt: null,
        settledAt: null,
        checkRunId: null,
        conflicts: [],
        failedChecks: [],
        note: null,
        ...input,
      })
      const parked = threadEntry({ id: 'e1', status: 'refused', failedChecks: ['tests'], note: 'tests: 1 failed', settledAt: baseTime + 60_000 })
      const s = yield* HtmlScene.make(LandingFleetNoDeps, { source: 'all' })
      s.expectExact(LoadLandingFleet.make({ threads: true }))
        .resolve(LoadLandingFleet, LandingFleetMessage.Loaded({ entries: [gamma, alpha], history: [], threads: [parked], now }))
        .expectExact(LoadOwners.make({ refs: ['6d23cd3a-1111-4222-8333-944445555666'] }))
        .resolve(LoadOwners, LandingFleetMessage.OwnersSeen({ owners: {} }))
      s.expect(Locator.attr('data-panel-header')).toHaveText(/Landing queue/u)
      assert.deepStrictEqual(order(s), ['l-r124-alpha', 'l-r124-hmrb56', 'Quota freshness'])
      s.expect(Locator.inside(row('Quota freshness'), Locator.attr('data-fleet-source-chip'))).toHaveText('Thread')
      s.expect(Locator.inside(row('l-r124-alpha'), Locator.attr('data-fleet-source-chip'))).toHaveText('Fleet')
      s.expect(Locator.attr('data-fleet-check', 'Quota freshness')).toHaveText('tests failed — tests: 1 failed')
      s.click(Locator.inside(row('Quota freshness'), Locator.attr('data-fleet-action', 'retry')))
        .expectExact(RetryThreadLine.make({ id: 'e1' }))
        .resolve(RetryThreadLine, LandingFleetMessage.ActFailed({ message: 'Quota freshness is already queued' }))
    }),
  )
})
