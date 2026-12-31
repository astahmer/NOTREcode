import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { Note, Proposal, SearchHit } from '../src/contracts.ts'
import { Effect } from 'effect'
import {
  AddNote,
  Apply,
  Archive,
  Clean,
  Dismiss,
  LoadArchived,
  LoadNotes,
  LoadProposals,
  MemoryMessage,
  MemoryNoDeps,
  memoryUrl,
  Search,
  Unarchive,
} from '../src/ui/memory.ts'
import Island, { Memory } from '../src/ui/memory.ts'
import { memoryBuiltin } from '../src/builtin.ts'
import * as memoryUi from '../src/ui-metadata.ts'

/**
 * Memory (`plans/work/ui-parity.md` §4.6): the stored notes (`memory.list`), ranked search (`memory.search`), the note form
 * (`memory.note`), Archive with Undo (`memory.archive`), the Archived tab with Unarchive, and the Review tab where a
 * proposal's items are applied or skipped one by one or all at once (`memory.apply`, `memory.dismiss`). Fixed data here,
 * the real store in `islands.system.test.ts` and `memory-review.system.test.ts`.
 */

const note = (id: string, over: Partial<Note> = {}): Note => ({
  id,
  scope: 'project',
  kind: 'project',
  text: 'Use pnpm, not npm, in this repository.',
  tags: [],
  project: '/work/notrecode',
  thread: null,
  redactions: 0,
  createdAt: 1_766_000_000_000,
  ...over,
})

const hit = (noteValue: Note, score: number): SearchHit => ({ note: noteValue, score })

const proposal: Proposal = {
  id: 'p1',
  title: 'Purify feedback',
  source: 'purify',
  proposedBy: { id: 'agent:purifier', kind: 'agent' },
  createdAt: 1_766_000_000_000,
  items: [
    {
      id: 'i1',
      action: 'shorten',
      before: [{ id: 'n1', kind: 'feedback', scope: 'personal', text: 'Always run the whole test suite before every commit.' }],
      text: 'Run the focused tests before a commit.',
      reason: 'Shorter, same rule.',
      state: 'pending',
      result: null,
      decidedAt: null,
    },
    {
      id: 'i2',
      action: 'archive',
      before: [{ id: 'n2', kind: 'project', scope: 'project', text: 'The queue lives in plugins/legacy-queue.' }],
      text: null,
      reason: 'plugins/legacy-queue no longer exists.',
      state: 'pending',
      result: null,
      decidedAt: null,
    },
  ],
}

/** A scene opened on the Notes tab with these notes and no proposal. */
const opened = (notes: ReadonlyArray<Note>, proposals: ReadonlyArray<Proposal> = []) =>
  HtmlScene.make(MemoryNoDeps, {}).pipe(
    Effect.map(s =>
      s
        .resolve(memoryUrl.reading, memoryUrl.defaults)
        .resolve(LoadNotes, MemoryMessage.Loaded({ notes: [...notes] }))
        .resolve(LoadProposals, MemoryMessage.LoadedProposals({ proposals: [...proposals] })),
    ),
  )

const button = (name: string) => HtmlLocator.role('button', { name })
const inNote = (id: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-note', id), locator)
const loaded = (notes: ReadonlyArray<Note>) => MemoryMessage.Loaded({ notes: [...notes] })

describe('Memory on Effect UI', () => {
  it.effect('kind counts narrow only this panel and persist in its URL', () =>
    Effect.gen(function* () {
      const notes = [note('a'), note('b', { kind: 'feedback' })]
      const first = yield* opened(notes)
      const second = yield* opened(notes)
      first.click(Locator.attr('data-memory-kind', 'feedback')).expect(Locator.attr('data-note', 'a')).toBeAbsent()
      first.expect(Locator.attr('data-note', 'b')).toExist()
      second.expect(Locator.attr('data-note', 'a')).toExist()
      first.expectExact(memoryUrl.save({ kind: 'feedback' }, 'push')).resolve(memoryUrl.writing, undefined)
      first
        .subscription('memoryUrl', MemoryMessage.ReadUrl({ kind: '', q: '', view: 'notes' }))
        .expect(Locator.attr('data-note', 'a'))
        .toExist()
    }),
  )
  it.effect('scene: with no note it says so, and the form adds the first one with its scope and kind', () =>
    Effect.gen(function* () {
      const s = yield* opened([])
      s.expect(Locator.text('No note stored yet.'))
        .toExist()
        .type(Locator.attr('id', 'memory-text'), 'A future thread should not rediscover this.')
        .click(button('feedback'))
        .click(button('personal'))
        .click(button('Add note'))
        .expectExact(AddNote.make({ scope: 'personal', kind: 'feedback', text: 'A future thread should not rediscover this.' }))
        .resolve(AddNote, MemoryMessage.Saved({ note: note('n1', { scope: 'personal', kind: 'feedback' }) }))
        .expect(Locator.text('Saved the note.'))
        .toExist()
        .expectExact(LoadNotes)
        .resolve(LoadNotes, loaded([note('n1', { scope: 'personal', kind: 'feedback' })]))
        .expect(Locator.attr('data-note', 'n1'))
        .toExist()
    }),
  )

  it.effect('scene: a failed read shows why as an alert, and no empty state claims there is nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MemoryNoDeps, {}).pipe(Effect.map(s => s.resolve(memoryUrl.reading, memoryUrl.defaults)))
      s.resolve(LoadProposals, MemoryMessage.LoadedProposals({ proposals: [] }))
        .resolve(LoadNotes, MemoryMessage.Failed({ message: 'MemoryStorageFailure: the notes table could not be read — check the SQLite file' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('MemoryStorageFailure: the notes table could not be read — check the SQLite file')
        .expect(Locator.text('No note stored yet.'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a note names its kind, its scope, its text, its moment and its uses, and Archive moves it out with an Undo', () =>
    Effect.gen(function* () {
      const used = note('n1', { tags: ['pnpm', 'packages'], redactions: 1, uses: 2, lastUsedAt: 1_766_100_000_000 })
      const s = yield* opened([used, note('n2')])
      s.expect(inNote('n1', Locator.text('project')))
        .toExist()
        .expect(inNote('n1', Locator.text('Use pnpm, not npm, in this repository.')))
        .toExist()
        .expect(inNote('n1', Locator.text('2025-12-17 19:33')))
        .toExist()
        .expect(inNote('n1', Locator.text('pnpm, packages')))
        .toExist()
        .expect(inNote('n1', Locator.text('1 redaction(s)')))
        .toExist()
        .expect(inNote('n1', Locator.text('used 2× · last 2025-12-18 23:20')))
        .toExist()
        .expect(inNote('n2', Locator.text('never used')))
        .toExist()
        .click(inNote('n1', button('Archive')))
        .expectExact(Archive.make({ ids: ['n1'] }))
        .resolve(Archive, MemoryMessage.Archived({ ids: ['n1'] }))
        .expect(Locator.text('Archived the note.'))
        .toExist()
        .resolve(LoadNotes, loaded([]))
        .resolve(LoadProposals, MemoryMessage.LoadedProposals({ proposals: [] }))
        .expect(Locator.text('No note stored yet.'))
        .toExist()
        .click(button('Undo'))
        .expectExact(Unarchive.make({ ids: ['n1'] }))
        .resolve(Unarchive, MemoryMessage.Unarchived({ ids: ['n1'] }))
        .expect(Locator.text('The note is back in Notes.'))
        .toExist()
        .resolve(LoadNotes, loaded([note('n1')]))
        .resolve(LoadArchived, MemoryMessage.LoadedArchived({ notes: [] }))
        .expect(Locator.attr('data-note', 'n1'))
        .toExist()
    }),
  )

  it.effect('scene: Archived lists archived notes with when and why, and Unarchive brings one back', () =>
    Effect.gen(function* () {
      const archived = note('n9', { archivedAt: 1_766_100_000_000, archiveReason: 'The gateway was retired.' })
      const s = yield* opened([])
      s.click(HtmlLocator.role('tab', { name: 'Archived' }))
        .resolve(memoryUrl.writing, undefined)
        .resolve(LoadArchived, MemoryMessage.LoadedArchived({ notes: [archived] }))
        .expect(inNote('n9', Locator.text('Archived 2025-12-18 23:20 · The gateway was retired.')))
        .toExist()
        .click(inNote('n9', button('Restore')))
        .expectExact(Unarchive.make({ ids: ['n9'] }))
        .resolve(Unarchive, MemoryMessage.Unarchived({ ids: ['n9'] }))
        .resolve(LoadNotes, loaded([note('n9')]))
        .resolve(LoadArchived, MemoryMessage.LoadedArchived({ notes: [] }))
        .expect(Locator.text('No archived note.'))
        .toExist()
    }),
  )

  it.effect('scene: Review shows each change as a removed and an added line, and applies or skips one item or all of them', () =>
    Effect.gen(function* () {
      const s = yield* opened([], [proposal])
      s.expect(Locator.attr('data-review-count', '2'))
        .toExist()
        .click(HtmlLocator.role('tab', { name: 'Review, 2 waiting' }))
        .resolve(memoryUrl.writing, undefined)
        .resolve(LoadProposals, MemoryMessage.LoadedProposals({ proposals: [proposal] }))
        .expect(Locator.inside(Locator.attr('data-item', 'i1'), Locator.attr('data-line', 'removed')))
        .toHaveText('−Always run the whole test suite before every commit.to Archived')
        .expect(Locator.inside(Locator.attr('data-item', 'i1'), Locator.attr('data-line', 'added')))
        .toHaveText('+Run the focused tests before a commit.new note')
        .expect(Locator.inside(Locator.attr('data-item', 'i2'), Locator.attr('data-line', 'added')))
        .toBeAbsent()
        .click(Locator.inside(Locator.attr('data-item', 'i1'), button('Apply')))
        .expectExact(Apply.make({ proposal: 'p1', items: ['i1'] }))
        .resolve(Apply, MemoryMessage.Applied({ applied: 1, stale: 0 }))
        .expect(Locator.text('Applied 1 change.'))
        .toExist()
        .resolve(
          LoadProposals,
          MemoryMessage.LoadedProposals({
            proposals: [{ ...proposal, items: proposal.items.map(item => (item.id === 'i1' ? { ...item, state: 'applied' as const } : item)) }],
          }),
        )
        .resolve(LoadNotes, loaded([]))
        .resolve(LoadArchived, MemoryMessage.LoadedArchived({ notes: [] }))
        .expect(Locator.attr('data-item-result', 'applied'))
        .toHaveText('✓ Shortened')
        .expect(button('Open in Archived'))
        .toExist()
        // GitHub's batch: a checked item turns Apply all into Apply selected, which sends only the picks.
        .click(Locator.attr('data-item-pick', 'i2'))
        .click(button('Apply 1 selected'))
        .expectExact(Apply.make({ proposal: 'p1', items: ['i2'] }))
        .resolve(Apply, MemoryMessage.Applied({ applied: 0, stale: 1 }))
        .expect(Locator.text('Applied 0 changes. 1 change not applied: the note changed since.'))
        .toExist()
        .resolve(
          LoadProposals,
          MemoryMessage.LoadedProposals({
            proposals: [{ ...proposal, items: proposal.items.map(item => (item.id === 'i1' ? { ...item, state: 'applied' as const } : item)) }],
          }),
        )
        .resolve(LoadNotes, loaded([]))
        .resolve(LoadArchived, MemoryMessage.LoadedArchived({ notes: [] }))
        .expect(button('Apply all 1'))
        .toExist()
        .click(button('Skip all'))
        .expectExact(Dismiss.make({ proposal: 'p1', item: null }))
        .resolve(Dismiss, MemoryMessage.Dismissed({ skipped: 1 }))
        .resolve(LoadProposals, MemoryMessage.LoadedProposals({ proposals: [] }))
        .expect(Locator.text('No change waiting for review.'))
        .toExist()
        .click(button('Suggest clean-up'))
        .expectExact(Clean)
        .resolve(Clean, MemoryMessage.Cleaned({ proposal: null, hint: 'Nothing to clean.' }))
        .expect(Locator.text('Nothing to clean.'))
        .toExist()
        .resolve(LoadProposals, MemoryMessage.LoadedProposals({ proposals: [] }))
    }),
  )

  it.effect('scene: a search asks by its words and shows each hit with its score, and Show newest goes back to the list', () =>
    Effect.gen(function* () {
      const s = yield* opened([note('n1')])
      s.type(Locator.attr('id', 'memory-search'), 'pnpm')
        .resolve(memoryUrl.writing, undefined)
        .click(button('Search'))
        .expectExact(Search.make({ query: 'pnpm', archived: false }))
        .resolve(Search, MemoryMessage.Searched({ query: 'pnpm', hits: [hit(note('n1'), 12.5)] }))
        .expect(Locator.attr('data-search-hit', 'n1'))
        .toExist()
        .expect(Locator.attr('data-search-score', '12.50'))
        .toExist()
        .click(button('Show newest'))
        .expectExact(LoadNotes)
        .resolve(LoadNotes, loaded([note('n1')]))
        .expect(Locator.attr('data-search-hit', 'n1'))
        .toBeAbsent()
        .expect(Locator.attr('data-note', 'n1'))
        .toExist()
    }),
  )

  it.effect('story: the form keeps typing local until Add note, and the list is read again once it is saved', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(MemoryNoDeps, {}).pipe(Effect.map(s => s.resolve(memoryUrl.reading, memoryUrl.defaults)))
      s.resolve(LoadNotes, loaded([])).resolve(LoadProposals, MemoryMessage.LoadedProposals({ proposals: [] }))
      s.send(MemoryMessage.TypedText({ value: 'A correction from the user.' }))
      // The search is the page's URL state: typing it writes the address bar and reads nothing yet.
      s.send(MemoryMessage.TypedQuery({ value: 'sql' }))
        .expectExact(memoryUrl.save({ kind: '', q: 'sql', view: 'notes' }))
        .resolve(memoryUrl.writing, undefined)
      assert.strictEqual(s.model.text, 'A correction from the user.')
      assert.deepStrictEqual(s.pending, [])
      s.send(MemoryMessage.ClickedAdd()).expectExact(AddNote.make({ scope: 'project', kind: 'project', text: 'A correction from the user.' }))
      s.resolve(AddNote, MemoryMessage.Saved({ note: note('n2') }))
      s.expectExact(LoadNotes)
      s.resolve(LoadNotes, loaded([note('n2')]))
      assert.strictEqual(s.model.text, '', 'a saved note leaves the field empty')
      assert.strictEqual(s.model.notes.length, 1)
    }),
  )
})

describe('the Memory panel is the memory plugin’s own panel, and Settings keeps only its configuration', () => {
  it('is listed by the plugin as a rail panel drawn by its island, and contributes no Settings section of its own', () => {
    assert.deepInclude(memoryUi.memoryPanel, { _tag: 'PanelKind', plugin: 'memory', id: 'memory', rail: true, opensIn: 'main' })
    assert.deepStrictEqual(memoryUi.memoryPanel.source, { _tag: 'Island', module: '@notrecode/memory/ui/memory' })
    assert.deepStrictEqual(Object.keys(memoryUi), ['memoryPanel'], 'the notes browser is no Settings section any more')
    assert.strictEqual(Island.component, Memory)
  })

  it('exposes the memory options as the built-in config, so Settings › Memory lists that form', () => {
    assert.deepStrictEqual(Object.keys(memoryBuiltin.config.fields), [
      'search',
      'rerank',
      'supersedeAdvice',
      'purifyModel',
      'purifyMaxBytes',
      'purifyModelName',
      'redactLiterals',
    ])
  })

  it.effect('draws the shared panel page: the Memory header above its tabs', () =>
    Effect.gen(function* () {
      const s = yield* opened([])
      s.expect(Locator.attr('data-panel-header', ''))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-panel-header', ''), Locator.text('Memory')))
        .toExist()
        .expect(Locator.attr('data-memory-empty', ''))
        .toExist()
    }),
  )

  // Writing-plugins rule 7: the Settings dialog and a Settings tab are two instances; each keeps its own read.
  it.effect('two instances keep their own state: a failed read in one leaves the other’s answer alone', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(MemoryNoDeps, {}).pipe(Effect.map(s => s.resolve(memoryUrl.reading, memoryUrl.defaults)))
      const second = yield* HtmlScene.make(MemoryNoDeps, {}).pipe(Effect.map(s => s.resolve(memoryUrl.reading, memoryUrl.defaults)))
      first.resolve(LoadNotes, MemoryMessage.Failed({ message: 'boom' })).resolve(LoadProposals, MemoryMessage.LoadedProposals({ proposals: [] }))
      second.resolve(LoadNotes, MemoryMessage.Loaded({ notes: [] })).resolve(LoadProposals, MemoryMessage.LoadedProposals({ proposals: [] }))
      first.expect(HtmlLocator.role('alert')).toExist().expect(Locator.attr('data-memory-empty', '')).toBeAbsent()
      second.expect(Locator.attr('data-memory-empty', '')).toExist().expect(HtmlLocator.role('alert')).toBeAbsent()
    }),
  )
})
