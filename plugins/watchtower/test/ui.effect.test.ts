import * as NodeServices from '@effect/platform-node/NodeServices'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { StatusItems } from '@notrecode/runtime-contracts/status-items'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { Source, SourceDiff } from '../src/contracts.ts'
import { watchtowerPlugin } from '../src/index.ts'
import { watchtowerPanel, watchtowerStatus } from '../src/ui-metadata.ts'
import watchtowerIsland, { GapRow, LoadOverview, ScanNow, WatchtowerMessage, WatchtowerNoDeps, type WatchSourceRow } from '../src/ui/watchtower.ts'
import { database } from './harness.ts'

/**
 * The Watchtower panel and its status item (`plans/work/plugin-ui.md` chunk JJ3): the panel lists the watched projects
 * with their last scan (`watchtower.sources`), the “they have, we don’t” gaps and what changed since the last report
 * (`watchtower.featuremap`, `watchtower.diff`), and offers **Scan now** (`watchtower.scan`, a person’s action). The
 * status item (`StatusItem`, data the page draws) shows only when the last scan found commits the last report does not
 * have yet.
 *
 * The panel starts no timer: the weekly run kind is the scheduler, and the page only reads what a scan already
 * recorded. `watchtower.report` writes files, so the panel never offers it.
 */

const source = (id: string, name: string, over: Partial<Source> = {}): Source => ({ id, name, ...over })

/** 2025-11-30T10:53:20Z: the moment every scanned row in these scenes was read. */
const scannedAt = 1_764_500_000_000
const day = 86_400_000

const watched = (id: string, name: string, over: Partial<WatchSourceRow> = {}): WatchSourceRow => ({
  source: source(id, name),
  lastScanAt: scannedAt,
  lastHead: 'a1b2c3d4e5f6a7b8c9d0',
  ...over,
})

const gap = (id: string, name: string, over: Partial<GapRow> = {}): GapRow => ({
  id,
  name,
  group: 'agent loop',
  ours: 'no',
  projects: ['Alpha'],
  ...over,
})

const change = (sourceId: string, subjects: ReadonlyArray<string>, over: Partial<SourceDiff> & { readonly at?: string } = {}): SourceDiff => ({
  sourceId,
  fromHead: '1111111111111111',
  toHead: '2222222222222222',
  commits: subjects.map((subject, index) => ({
    hash: `${sourceId.slice(0, 3)}def0${index}${'0123456789abcdef'.repeat(2)}`.slice(0, 40),
    at: over.at ?? '2025-11-29T09:00:00.000Z',
    author: 'Someone',
    subject,
  })),
  featuresAdded: [],
  featuresRemoved: [],
  ...over,
})

const button = (name: string) => HtmlLocator.role('button', { name })

/** What one read of the panel answers: the sources, the gaps and the diff, with nothing refused. */
const loaded = (
  over: Partial<{
    rows: ReadonlyArray<WatchSourceRow>
    gaps: ReadonlyArray<GapRow>
    sinceAt: number | null
    sources: ReadonlyArray<SourceDiff>
    error: string
    now: number
  }> = {},
) => WatchtowerMessage.Loaded({ rows: [], gaps: [], sinceAt: null, sources: [], error: '', now: scannedAt + day, ...over })

describe('the Watchtower panel', () => {
  it.effect('is contributed as a panel kind, its island, and a status item, data the page draws', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(watchtowerPanel, {
        _tag: 'PanelKind',
        plugin: 'watchtower',
        id: 'watchtower',
        title: 'Watchtower',
        category: 'system',
        description: 'What competing agent tools shipped lately.',
        icon: 'eye',
        // Two panels are useful side by side (the gaps and the sources), each with its own scroll.
        multiple: true,
        source: { _tag: 'Island', module: '@notrecode/watchtower/ui/watchtower' },
      })
      // `Watchtower · N new` while the last scan found commits the last report does not have; a press opens the panel.
      assert.deepStrictEqual(watchtowerStatus, {
        _tag: 'StatusItem',
        plugin: 'watchtower',
        id: 'new',
        title: 'Watchtower',
        icon: 'eye',
        query: { operation: 'watchtower.diff', field: 'newCommits', watch: 'watchtower.watch', watchSnapshot: false },
        label: ['Watchtower · {count} new'],
        command: { command: 'page.panel.open', input: { kind: 'watchtower' } },
      })
      assert.strictEqual(StatusItems.text({ item: watchtowerStatus, answer: { newCommits: 3 } }), 'Watchtower · 3 new')
      assert.strictEqual(StatusItems.text({ item: watchtowerStatus, answer: { newCommits: 0 } }), null)
    }),
  )

  it.effect('the modules the layout loads are the components with their reads provided', () =>
    Effect.sync(() => {
      assert.strictEqual(watchtowerIsland.events, IslandEvents)
    }),
  )

  it.effect('scene: the never-scanned projects fold into one attention line, and only scanned ones get a row', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WatchtowerNoDeps, {})
      s.resolve(
        LoadOverview,
        loaded({
          rows: [
            watched('alpha', 'Alpha'),
            watched('beta', 'Beta', { lastScanAt: null, lastHead: null }),
            watched('gamma', 'Gamma', { lastScanAt: null, lastHead: null }),
          ],
        }),
      )
        .expect(Locator.attr('data-attention', 'never'))
        .toHaveText(/2 projects never scanned/)
        .expect(Locator.attr('data-attention', 'never'))
        .toHaveText(/Beta, Gamma/)
        .expect(Locator.attr('data-source-scan', 'alpha'))
        .toHaveText('scanned 2025-11-30 at a1b2c3d')
        // A project nothing read has no row of its own: the wall of "never scanned" is one line.
        .expect(Locator.attr('data-source', 'beta'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a project scanned more than 30 days ago needs attention, a fresh one does not', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WatchtowerNoDeps, {})
      s.resolve(LoadOverview, loaded({ rows: [watched('alpha', 'Alpha'), watched('beta', 'Beta', { lastScanAt: scannedAt - 40 * day })] }))
        .expect(Locator.attr('data-attention', 'stale:beta'))
        .toHaveText(/Beta.*last scanned/)
        .expect(Locator.attr('data-attention', 'stale:alpha'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: what is new leads, one feed of commits grouped by day, newest first, named by project', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WatchtowerNoDeps, {})
      s.resolve(
        LoadOverview,
        loaded({
          rows: [watched('alpha', 'Alpha'), watched('beta', 'Beta')],
          sinceAt: scannedAt - 7 * day,
          sources: [
            change('alpha', ['Worktrees per session'], { at: '2025-11-27T09:00:00.000Z', featuresAdded: ['worktrees'] }),
            change('beta', ['Compaction keeps 20% free'], { at: '2025-11-29T18:00:00.000Z' }),
          ],
        }),
      )
        .expect(Locator.attr('data-feed-day', '2025-11-29'))
        .toExist()
        .expect(Locator.attr('data-feed-item', 'betdef00'))
        .toHaveText(/Beta.*Compaction keeps 20% free/)
        .expect(Locator.attr('data-feed-item', 'alpdef00'))
        .toHaveText(/Alpha.*Worktrees per session/)
        .expect(Locator.attr('data-feed-feature', 'alpha:worktrees'))
        .toHaveText(/worktrees/)
        .expect(Locator.attr('data-panel-count', '3'))
        .toExist()
    }),
  )

  it.effect('scene: a project chip narrows the feed to that project, in this panel alone', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WatchtowerNoDeps, {})
      s.resolve(
        LoadOverview,
        loaded({
          rows: [watched('alpha', 'Alpha'), watched('beta', 'Beta')],
          sinceAt: scannedAt - 7 * day,
          sources: [change('alpha', ['Worktrees per session']), change('beta', ['Compaction keeps 20% free'])],
        }),
      )
        .click(Locator.attr('data-feed-project', 'beta'))
        .expect(Locator.attr('data-feed-item', 'alpdef00'))
        .toBeAbsent()
        .expect(Locator.attr('data-feed-item', 'betdef00'))
        .toExist()
    }),
  )

  it.effect('scene: the gaps name the features they have and we do not, with the projects that have them', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WatchtowerNoDeps, {})
      s.resolve(LoadOverview, loaded({ gaps: [gap('subagents', 'Subagents'), gap('tui', 'TUI', { ours: 'partial', projects: ['Alpha', 'Beta'] })] }))
        .expect(Locator.attr('data-gap', 'subagents'))
        .toHaveText(/Subagents.*agent loop.*Alpha/)
        .expect(Locator.attr('data-gap', 'tui'))
        .toHaveText(/TUI.*Alpha.*Beta.*partial/)
    }),
  )

  it.effect('scene: nothing scanned yet offers the scan as the one next step', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WatchtowerNoDeps, {})
      s.resolve(LoadOverview, loaded({ rows: [watched('beta', 'Beta', { lastScanAt: null, lastHead: null })] }))
        .expect(Locator.attr('data-feed-empty'))
        .toHaveText(/Nothing scanned yet/)
    }),
  )

  it.effect('scene: Scan now asks for one scan, and the panel says how much it scanned', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WatchtowerNoDeps, {})
      s.resolve(LoadOverview, loaded({ rows: [watched('alpha', 'Alpha')] }))
        .click(button('Scan now'))
        // One click, one scan: the button is the person's action, never a poll.
        .expectExact(ScanNow.make())
        .resolve(ScanNow, WatchtowerMessage.Scanned({ sources: 1 }))
        .expect(Locator.attr('data-watchtower-notice'))
        .toHaveText('Scanned 1 source.')
        // The scan records a snapshot: the panel reads the sources and the diff again, once.
        .expectExact(LoadOverview)
        .resolve(LoadOverview, loaded({ rows: [watched('alpha', 'Alpha')] }))
    }),
  )

  it.effect('scene: two panels keep their own scrolling and their own notice', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(WatchtowerNoDeps, {})
      const second = yield* HtmlScene.make(WatchtowerNoDeps, {})
      first.resolve(LoadOverview, loaded({ rows: [watched('alpha', 'Alpha')] })).click(button('Scan now'))
      second.resolve(LoadOverview, loaded({ rows: [watched('alpha', 'Alpha'), watched('beta', 'Beta')] }))
      // The second panel never scanned: only the first holds a scan in flight.
      first.expect(button('Scan now')).toBeDisabled()
      second.expect(button('Scan now')).toBeDisabled(false)
      first
        .resolve(ScanNow, WatchtowerMessage.Scanned({ sources: 1 }))
        .resolve(LoadOverview, loaded({ rows: [watched('alpha', 'Alpha')] }))
        .expect(Locator.attr('data-watchtower-notice'))
        .toHaveText('Scanned 1 source.')
      // Each instance keeps its own notice and its own rows: one panel scanning changes nothing in the other.
      second.expect(Locator.text('Scanned 1 source.')).toBeAbsent()
      second.expect(Locator.attr('data-source', 'beta')).toExist()
      first.expect(Locator.attr('data-source', 'beta')).toBeAbsent()
    }),
  )

  it.effect('scene: a failed first read says why, and the waiting bars go', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(WatchtowerNoDeps, {})
      s.expect(Locator.attr('data-panel-loading')).toExist()
      s.resolve(LoadOverview, WatchtowerMessage.Failed({ message: 'boom' }))
      s.expect(HtmlLocator.role('alert')).toHaveText(/^Couldn’t read the watched projects\. Nothing was changed\.\s*Boom\.\s*Retry$/u)
      s.expect(Locator.attr('data-panel-loading')).toBeAbsent()
      s.click(HtmlLocator.role('button', { name: 'Retry' })).expectExact(LoadOverview.make())
      s.expect(Locator.attr('data-panel-loading')).toExist()
      s.resolve(LoadOverview, WatchtowerMessage.Failed({ message: 'boom' }))
    }),
  )

  it.effect('story: a refused read keeps what the panel already read and says why', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(WatchtowerNoDeps, {})
      s.resolve(LoadOverview, loaded({ rows: [watched('alpha', 'Alpha')] }))
      s.send(WatchtowerMessage.ClickedScan()).resolve(
        ScanNow,
        WatchtowerMessage.Failed({ message: 'OperationDenied: watchtower.scan is not exposed by this server' }),
      )
      assert.strictEqual(s.model.rows.length, 1)
      assert.strictEqual(s.model.busy, false)
      assert.strictEqual(s.model.error, 'OperationDenied: watchtower.scan is not exposed by this server')
    }),
  )

  it.live('loads in a kernel with a layout plugin, so the panel stays an optional contribution', () =>
    Effect.gen(function* () {
      const layoutBase = definePlugin({
        id: 'layout',
        version: '1.0.0',
        operations: [uiContributions],
        setup: Effect.succeed([contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
      })
      const kernel = yield* makeKernel([
        layoutBase,
        watchtowerPlugin({ home: '/tmp/notrecode-watchtower-ui-test', sources: [source('alpha', 'Alpha', { localPath: '/tmp' })] }),
      ])
      const entries = yield* kernel.invoke(uiContributions, {})
      assert.deepInclude(
        entries.map(entry => entry.id),
        'watchtower',
      )
      assert.deepStrictEqual(
        entries.flatMap(entry => (entry._tag === 'StatusItem' ? [`${entry.plugin}.${entry.id}`] : [])),
        ['watchtower.new'],
      )
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )
})
