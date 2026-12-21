import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'

import { Effect } from 'effect'
import { PageChangedSinceRead, type PageRevision, type PageSummary, SpacesStorageFailure, type SpaceSummary } from '../src/contracts.ts'
import { spacesList } from '../src/contracts.ts'
import { spacesPanel } from '../src/ui-metadata.ts'
import spacesIsland, {
  AskSpaces,
  LoadHistory,
  LoadSpaces,
  LoadTree,
  OpenPage,
  RestorePage,
  SavePage,
  Spaces,
  SpacesEvents,
  SpacesMessage,
  SpacesNoDeps,
  conflictNote,
  saveOutcome,
} from '../src/ui/spaces.ts'
import { database, plugins } from './harness.ts'

/**
 * The Spaces panel (`plans/work/plugin-ui.md`, chunk L10): a space's page tree, one page's text, an edit box that saves it
 * with the version its read returned, and the history sheet that restores a revision after a second press.
 *
 * `spaces` is off by default and its bodies live in `drafts`, so nothing here drives a real kernel except the
 * contribution: the scenes drive the component, one press at a time, and assert the one operation each press asks for.
 */

/** One space as `spaces.list` answers it; the fixtures only vary what the panel draws. */
const space = (over: Partial<SpaceSummary> = {}): SpaceSummary => ({
  id: 'sp-launch',
  slug: 'launch',
  title: 'Launch',
  scope: { kind: 'team', ref: null },
  createdBy: 'alice',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_100_000,
  ...over,
})

/** One page as `spaces.get` answers it: metadata and the path, never the body. */
const page = (id: string, path: string, title: string, over: Partial<PageSummary> = {}): PageSummary => ({
  id,
  spaceId: 'sp-launch',
  parentId: null,
  slug: path.slice(path.lastIndexOf('/') + 1),
  title,
  path,
  position: 0,
  draftId: `draft-${id}`,
  createdBy: 'alice',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_050_000,
  ...over,
})

/** One revision as `spaces.page.history` answers it: the whole text, so a restore can apply it. */
const revision = (rev: number, kind: PageRevision['kind'], text: string): PageRevision => ({
  rev,
  at: 1_700_000_000_000 + rev * 1_000,
  author: 'alice',
  kind,
  text,
})

const plan = page('pg-plan', 'launch/plan', 'Plan')
const risks = page('pg-risks', 'launch/plan/risks', 'Risks', { parentId: 'pg-plan', position: 0 })
const launch = space()

describe('Spaces panel', () => {
  it.effect('the spaces plugin contributes one panel kind, drawn by its own Effect UI island', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([...plugins(), uiHostPlugin()])
      const entries = yield* kernel.invoke(uiContributions, {})
      const panels = entries.flatMap(entry => (entry._tag === 'PanelKind' && entry.plugin === 'spaces' ? [entry] : []))
      assert.deepStrictEqual(
        panels.map(panel => [panel.id, panel.title, panel.multiple, panel.source._tag, panel.source._tag === 'Island' ? panel.source.module : '']),
        [['spaces', 'Spaces', true, 'Island', '@notrecode/spaces/ui/spaces']],
      )
      // The entry and the module name the same panel: a kind whose module the page cannot load draws nothing.
      assert.deepStrictEqual(spacesPanel.source, { _tag: 'Island', module: '@notrecode/spaces/ui/spaces' })
    }).pipe(Effect.provide(database)),
  )

  it.effect('the module the layout loads is the component with its six operations provided, and its events schema', () =>
    Effect.sync(() => {
      assert.strictEqual(spacesIsland.component, Spaces)
      assert.strictEqual(spacesIsland.events, SpacesEvents)
    }),
  )

  it.effect('loads in a kernel without the layout plugin, so its panel stays an optional contribution', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus(plugins())
      assert.deepStrictEqual(yield* kernel.invoke(spacesList, {}), { spaces: [] })
    }).pipe(Effect.provide(database)),
  )

  it.effect('scene: a nested page draws under its parent, one step deeper', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SpacesNoDeps, {})
      s.resolve(LoadSpaces, SpacesMessage.LoadedSpaces({ spaces: [launch] }))
        .expectExact(LoadTree.make({ space: launch.id }))
        .resolve(LoadTree, SpacesMessage.LoadedTree({ space: launch, pages: [plan, risks] }))
        .expect(Locator.attr('data-page', 'launch/plan'))
        .toExist()
        .expect(Locator.attr('data-page', 'launch/plan/risks'))
        .toExist()
        .expect(Locator.attr('data-spaces-tree'))
        .toHaveText(/Plan[\s\S]*Risks/)
        // The depth is drawn twice: as data the tree can be read by, and as the indent a reader sees.
        .expect(Locator.attr('data-page-depth', '0'))
        .toHaveCount(1)
        .expect(Locator.attr('data-page-depth', '1'))
        .toHaveCount(1)
        .expect(Locator.inside(Locator.attr('data-page', 'launch/plan/risks'), Locator.attr('style', 'padding-inline-start: 3.25rem')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-page', 'launch/plan'), Locator.attr('style', 'padding-inline-start: 1.75rem')))
        .toExist()
    }),
  )

  it.effect('scene: the body draws as the characters it holds, never as markup', () =>
    Effect.gen(function* () {
      const body = '<b>bold</b> & ![alt](artifact:sha256:ab)'
      const s = yield* HtmlScene.make(SpacesNoDeps, {})
      s.resolve(LoadSpaces, SpacesMessage.LoadedSpaces({ spaces: [launch] }))
        .resolve(LoadTree, SpacesMessage.LoadedTree({ space: launch, pages: [plan] }))
        .click(Locator.attr('data-page-open', 'launch/plan'))
        .expectExact(OpenPage.make({ page: 'launch/plan' }))
        .resolve(OpenPage, SpacesMessage.OpenedPage({ page: plan, text: body, version: 7, rev: 3 }))
        .expect(Locator.attr('data-page-text'))
        .toHaveText(body)
        // The edit box starts from the text the read returned, so a save that changes nothing changes nothing.
        .expect(Locator.attr('data-page-draft'))
        .toHaveValue(body)
    }),
  )

  it.effect('scene: Save asks spaces.page.write once, with the edited text and the version the read returned', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SpacesNoDeps, {})
      s.resolve(LoadSpaces, SpacesMessage.LoadedSpaces({ spaces: [launch] }))
        .resolve(LoadTree, SpacesMessage.LoadedTree({ space: launch, pages: [plan] }))
        .click(Locator.attr('data-page-open', 'launch/plan'))
        .resolve(OpenPage, SpacesMessage.OpenedPage({ page: plan, text: 'Ship the launch.\n', version: 7, rev: 3 }))
        .type(Locator.attr('data-page-draft'), 'Ship the launch on Friday.\n')
        .click(Locator.attr('data-page-save'))
        .expectExact(SavePage.make({ page: 'launch/plan', text: 'Ship the launch on Friday.\n', baseVersion: 7 }))
        .resolve(SavePage, SpacesMessage.Saved({ text: 'Ship the launch on Friday.\n', version: 8, rev: 4 }))
        .expect(Locator.attr('data-spaces-notice'))
        .toHaveText(/revision 4/)
        .expect(Locator.attr('data-page-text'))
        .toHaveText(/^Ship the launch on Friday\.$/)
        .expect(Locator.attr('data-page-conflict'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a stale revision says the page changed since the read, and keeps the text it did not save', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SpacesNoDeps, {})
      s.resolve(LoadSpaces, SpacesMessage.LoadedSpaces({ spaces: [launch] }))
        .resolve(LoadTree, SpacesMessage.LoadedTree({ space: launch, pages: [plan] }))
        .click(Locator.attr('data-page-open', 'launch/plan'))
        .resolve(OpenPage, SpacesMessage.OpenedPage({ page: plan, text: 'Ship the launch.\n', version: 7, rev: 3 }))
        .type(Locator.attr('data-page-draft'), 'My version of the plan.\n')
        .click(Locator.attr('data-page-save'))
        .expectExact(SavePage.make({ page: 'launch/plan', text: 'My version of the plan.\n', baseVersion: 7 }))
        // `PageChangedSinceRead`: another edit landed first, so nothing was written.
        .resolve(SavePage, SpacesMessage.Conflict({ message: conflictNote }))
        .expect(Locator.attr('data-page-conflict'))
        .toHaveText(/The page changed since you opened it/)
        .expect(Locator.attr('data-page-draft'))
        .toHaveValue('My version of the plan.\n')
        .expect(Locator.attr('data-page-text'))
        .toHaveText(/^Ship the launch\.$/)
      // The operation's own refusal is what draws that line, and any other failure keeps its own message.
      assert.deepStrictEqual(
        saveOutcome(new PageChangedSinceRead({ page: 'launch/plan', expected: 7, actual: 9, hint: 'read the page again' })),
        SpacesMessage.Conflict({ message: conflictNote }),
      )
      assert.deepStrictEqual(
        saveOutcome(new SpacesStorageFailure({ message: 'the page store is locked', hint: 'retry, or run `notre doctor`' })),
        SpacesMessage.Failed({ message: 'the page store is locked — retry, or run `notre doctor`' }),
      )
    }),
  )

  it.effect('scene: History lists the revisions and Restore asks first, then restores once', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SpacesNoDeps, {})
      s.resolve(LoadSpaces, SpacesMessage.LoadedSpaces({ spaces: [launch] }))
        .resolve(LoadTree, SpacesMessage.LoadedTree({ space: launch, pages: [plan] }))
        .click(Locator.attr('data-page-open', 'launch/plan'))
        .resolve(OpenPage, SpacesMessage.OpenedPage({ page: plan, text: 'Ship the launch.\n', version: 7, rev: 3 }))
        .click(Locator.attr('data-page-history-open'))
        .expectExact(LoadHistory.make({ page: 'launch/plan' }))
        .resolve(LoadHistory, SpacesMessage.LoadedHistory({ revisions: [revision(3, 'agent', 'Ship the launch.\n'), revision(1, 'human', 'Draft.\n')] }))
        .expect(Locator.attr('data-revision'))
        .toHaveCount(2)
        // One press asks a person, in the page dialog, naming the revision; it rewinds nothing yet.
        .click(Locator.attr('data-revision-restore', '1'))
        .expectExact(
          AskSpaces.make({
            kind: 'restore',
            title: 'Restore revision 1?',
            body: "The page's text becomes that revision as a new edit, and anyone reading it now sees the rewind.",
            confirmLabel: 'Restore revision 1',
          }),
        )
        .resolve(AskSpaces, SpacesMessage.ClickedRestoreConfirmed())
        .expectExact(RestorePage.make({ page: 'launch/plan', rev: 1 }))
        .resolve(RestorePage, SpacesMessage.Restored({ text: 'Draft.\n', rev: 4 }))
        .expect(Locator.attr('data-spaces-notice'))
        .toHaveText(/Restored: revision 4/)
        .expect(Locator.attr('data-page-text'))
        .toHaveText(/^Draft\.$/)
    }),
  )

  it.effect('scene: two panels on two spaces keep their own tree, page and draft', () =>
    Effect.gen(function* () {
      const ops = space({ id: 'sp-ops', slug: 'ops', title: 'Ops' })
      const runbook = page('pg-runbook', 'ops/runbook', 'Runbook', { spaceId: 'sp-ops' })
      const first = yield* HtmlScene.make(SpacesNoDeps, {})
      const second = yield* HtmlScene.make(SpacesNoDeps, {})
      first
        .resolve(LoadSpaces, SpacesMessage.LoadedSpaces({ spaces: [launch, ops] }))
        .resolve(LoadTree, SpacesMessage.LoadedTree({ space: launch, pages: [plan, risks] }))
        .click(Locator.attr('data-page-open', 'launch/plan'))
        .resolve(OpenPage, SpacesMessage.OpenedPage({ page: plan, text: 'Ship the launch.\n', version: 7, rev: 3 }))
        .type(Locator.attr('data-page-draft'), 'Edited in the first panel.\n')
      second
        .resolve(LoadSpaces, SpacesMessage.LoadedSpaces({ spaces: [ops] }))
        .resolve(LoadTree, SpacesMessage.LoadedTree({ space: ops, pages: [runbook] }))
        .expect(Locator.attr('data-page', 'launch/plan'))
        .toBeAbsent()
        .click(Locator.attr('data-page-open', 'ops/runbook'))
        .resolve(OpenPage, SpacesMessage.OpenedPage({ page: runbook, text: 'Restart it.\n', version: 1, rev: 1 }))
      // Each instance holds its own space, page and draft: the second never moved the first.
      first.expect(Locator.attr('data-page-draft')).toHaveValue('Edited in the first panel.\n')
      first.expect(Locator.attr('data-page-text')).toHaveText(/^Ship the launch\.$/)
      second.expect(Locator.attr('data-page-draft')).toHaveValue('Restart it.\n')
      second.expect(Locator.attr('data-page', 'ops/runbook')).toExist()
    }),
  )
})
