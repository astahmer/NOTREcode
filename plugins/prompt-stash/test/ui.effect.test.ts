import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toasts } from '@notrecode/web-plugin/toast'
import { Effect, Schema } from 'effect'
import { type SavedPrompt } from '../src/contracts.ts'
import { promptStashPlugin } from '../src/index.ts'
import PromptsIsland, {
  AskRemove,
  CopyPrompt,
  LoadPrompts,
  Prompts,
  PromptsEvents,
  PromptsMessage,
  PromptsNoDeps,
  RemovePrompt,
  SavePrompt,
  clipboardHint,
  copiedNote,
  mutationNote,
  promptsUrl,
} from '../src/ui/prompts.ts'
import { promptsPanel } from '../src/ui-metadata.ts'
import { database } from './harness.ts'

/**
 * The Prompts panel: the saved prompt library with a search box, the text of one prompt, Copy, Save and Remove.
 *
 * The scenes drive the component itself, one press at a time, and assert the one operation each press asks for; the
 * library behind it is `prompt-stash.test.ts`. The layout package's `ui.contributions` seam is a fixture here, so this is
 * the kernel a prompt-only installation runs and the panel kind still arrives (as `plugins/drop` proves it for Drops).
 */

/** The layout package's seam as a fixture: `ui.contributions` with no contribution of its own. */
const uiContributions = defineOperation({
  id: 'ui.contributions',
  kind: 'query',
  input: Schema.Struct({ slot: Schema.optionalKey(Schema.String) }),
  output: Schema.Array(Schema.Unknown),
})

const uiSeam = definePlugin({
  id: 'ui-seam-fixture',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'empty', strength: 'default', run: () => Effect.succeed([]) })]),
})

/** A contribution entry as the shell reads it: a panel kind naming the island module it draws. */
const PanelKind = Schema.Struct({
  _tag: Schema.Literal('PanelKind'),
  plugin: Schema.String,
  id: Schema.String,
  title: Schema.String,
  multiple: Schema.optionalKey(Schema.Boolean),
  source: Schema.Struct({ _tag: Schema.String, module: Schema.optionalKey(Schema.String) }),
})

const prompt = (over: Partial<SavedPrompt> = {}): SavedPrompt => ({
  id: '11111111-1111-4111-8111-111111111111',
  revision: '22222222-2222-4222-8222-222222222222',
  title: 'Review the diff',
  text: 'Review the diff before merging.',
  updatedAt: 1_700_000_000_000,
  ...over,
})

describe('Prompts panel', () => {
  it.effect('the prompt-stash plugin contributes one panel kind, drawn by its own Effect UI island', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([promptStashPlugin(), uiSeam])
      const entries = yield* kernel.invoke(uiContributions, {})
      const panels = entries.flatMap(entry => {
        const decoded = Schema.decodeUnknownOption(PanelKind)(entry)
        return decoded._tag === 'Some' && decoded.value.plugin === 'prompt-stash' ? [decoded.value] : []
      })
      assert.deepStrictEqual(
        panels.map(panel => [
          panel.id,
          panel.title,
          panel.multiple ?? false,
          panel.source._tag,
          panel.source._tag === 'Island' ? panel.source.module : panel.source._tag,
        ]),
        // `multiple`: two Prompts panels are two independent views, which the last scene below proves.
        [['prompts', 'Prompts', true, 'Island', '@notrecode/prompt-stash/ui/prompts']],
      )
    }).pipe(Effect.provide(database)),
  )
})

/** Two prompts as `prompts.list` answers them: newest edit first, so the release notes open the list. */
const notes = prompt({
  id: '33333333-3333-4333-8333-333333333333',
  revision: '44444444-4444-4444-8444-444444444444',
  title: 'Release notes',
  text: 'Summarize the changes since the last tag.',
  updatedAt: 1_700_000_100_000,
})
const review = prompt()

/** The library these scenes read: the release notes first, the diff review second. */
const library = [notes, review]

/** A panel opened on a URL that names no search: the read of its URL state answers the default. */
const opened = () => Effect.map(HtmlScene.make(PromptsNoDeps, {}), s => s.resolve(promptsUrl.reading, promptsUrl.defaults))

/** One scene of this panel, as `HtmlScene.make` yields it. */
type PromptsScene = Effect.Success<ReturnType<typeof HtmlScene.make<typeof PromptsNoDeps>>>

/** The list the panel draws for a read, ready for the next step. */
const listed = (s: PromptsScene, prompts: ReadonlyArray<SavedPrompt>) => s.resolve(LoadPrompts, PromptsMessage.Loaded({ prompts }))

describe('Prompts panel', () => {
  it.effect('the module the layout loads is the component with its four operations provided, and its events schema', () =>
    Effect.sync(() => {
      assert.strictEqual(PromptsIsland.component, Prompts)
      assert.strictEqual(PromptsIsland.events, PromptsEvents)
      // The entry and the module name the same panel: a kind whose module the page cannot load draws nothing.
      assert.deepStrictEqual(promptsPanel.source, { _tag: 'Island', module: '@notrecode/prompt-stash/ui/prompts' })
    }),
  )

  it.effect('scene: both prompts are listed, and the search box asks prompts.list for the rows it narrows to', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      listed(s, library)
        .expect(Locator.attr('data-prompts-list'))
        .toHaveText(/Release notes[\s\S]*Review the diff/u)
        .expect(Locator.attr('data-prompt'))
        .toHaveCount(2)
        // The search is the plugin's own: the box calls the operation rather than filtering rows it already holds.
        .type(Locator.attr('data-prompts-search'), 'diff')
        .expectExact(promptsUrl.save({ q: 'diff' }), LoadPrompts.make({ search: 'diff' }))
        .resolve(promptsUrl.writing, undefined)
        .resolve(LoadPrompts, PromptsMessage.Loaded({ prompts: [review] }))
        .expect(Locator.attr('data-prompt', review.id))
        .toExist()
        .expect(Locator.attr('data-prompt', notes.id))
        .toBeAbsent()
        .expect(Locator.attr('data-prompts-search'))
        .toHaveValue('diff')
    }),
  )

  it.effect('scene: Open shows the body as characters, and Copy hands over exactly that text', () =>
    Effect.gen(function* () {
      // A body that is markup and a line break: the panel draws characters, never markup.
      const body = 'Review the <b>diff</b> before merging.\nCheck the edge cases.'
      const markup = prompt({ text: body })
      const heard: Array<string> = []
      const stop = toasts.subscribe(input => heard.push(input.message))
      const s = yield* opened()
      listed(s, [markup])
        .click(Locator.attr('data-prompt-action', 'open'))
        .expect(Locator.attr('data-prompt-open', markup.id))
        .toExist()
        .expect(Locator.attr('data-prompt-text'))
        // `toHaveText` collapses whitespace, so the drawn text reads as the body with its line break folded to one space.
        .toHaveText(body.replace('\n', ' '))
        .click(Locator.attr('data-prompt-action', 'copy'))
        .expectExact(CopyPrompt.make({ title: markup.title, text: body }))
        .resolve(CopyPrompt, PromptsMessage.Copied({ title: markup.title }))
        // The receipt rides the page toast: no line enters the panel and pushes the next row down.
        .expect(Locator.attr('data-prompts-notice'))
        .toBeAbsent()
        .click(Locator.attr('data-prompt-action', 'close'))
        .expect(Locator.attr('data-prompt-open', markup.id))
        .toBeAbsent()
      assert.deepStrictEqual(heard, [copiedNote(markup.title)])
      stop()
      // A browser that refuses the clipboard says so, and names the way out rather than failing silently.
      assert.include(clipboardHint, 'https')
    }),
  )

  it.effect('scene: Save asks prompts.save once with the typed title and text, then shows the library it answered', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      listed(s, [])
        .expect(Locator.attr('data-prompts-empty'))
        .toHaveText(/No saved prompt yet/u)
        .type(Locator.attr('data-prompts-title'), 'Standup notes')
        .type(Locator.attr('data-prompts-text'), 'Summarize yesterday, today and the blockers.')
        .click(Locator.attr('data-prompt-action', 'save'))
        .expectExact(SavePrompt.make({ title: 'Standup notes', text: 'Summarize yesterday, today and the blockers.' }))
        .resolve(
          SavePrompt,
          PromptsMessage.Saved({
            mutation: {
              kind: 'applied',
              revision: 1_700_000_200_000,
              prompts: [prompt({ title: 'Standup notes', text: 'Summarize yesterday, today and the blockers.' })],
            },
          }),
        )
        .expect(Locator.attr('data-prompts-notice'))
        .toHaveText(/Saved: the prompt is at the top of the library/u)
        .expect(Locator.attr('data-prompt'))
        .toHaveCount(1)
        // The form starts empty again, so a second Save never repeats the prompt that just went in.
        .expect(Locator.attr('data-prompts-title'))
        .toHaveValue('')
        .expect(Locator.attr('data-prompts-text'))
        .toHaveValue('')
    }),
  )

  it.effect('scene: Remove asks first, names the prompt, and deletes it at the revision the panel read', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      listed(s, library)
        .click(Locator.inside(Locator.attr('data-prompt', notes.id), Locator.attr('data-prompt-action', 'remove')))
        // One press only asks a person, in the page dialog, naming the prompt: the row is still there, and nothing was sent.
        .expectExact(AskRemove.make({ id: notes.id, title: 'Release notes' }))
        .expect(Locator.attr('data-prompt'))
        .toHaveCount(2)
        .resolve(AskRemove, PromptsMessage.ClickedRemoveConfirmed({ id: notes.id }))
        .expectExact(RemovePrompt.make({ id: notes.id, revision: notes.revision }))
        .resolve(RemovePrompt, PromptsMessage.Removed({ mutation: { kind: 'applied', revision: 1_700_000_300_000, prompts: [review] } }))
        .expect(Locator.attr('data-prompts-notice'))
        .toHaveText(/Removed: no read brings that prompt back/u)
        .expect(Locator.attr('data-prompt', notes.id))
        .toBeAbsent()
      // Keep it cancels the removal the first press asked for.
      const kept = yield* opened()
      listed(kept, library)
        .click(Locator.inside(Locator.attr('data-prompt', notes.id), Locator.attr('data-prompt-action', 'remove')))
        .resolve(AskRemove, PromptsMessage.CancelledRemove())
        .expectNone()
        .expect(Locator.attr('data-prompt'))
        .toHaveCount(2)
    }),
  )

  it.effect('scene: two panels keep their own search, prompt and half-typed Save', () =>
    Effect.gen(function* () {
      const first = yield* opened()
      const second = yield* opened()
      listed(first, library)
        .type(Locator.attr('data-prompts-search'), 'diff')
        .resolve(promptsUrl.writing, undefined)
        .resolve(LoadPrompts, PromptsMessage.Loaded({ prompts: [review] }))
        .click(Locator.attr('data-prompt-action', 'open'))
        .type(Locator.attr('data-prompts-text'), 'A prompt the first panel is still writing')
      listed(second, library).expect(Locator.attr('data-prompts-search')).toHaveValue('')
      // Each instance holds its own search, open prompt and form: the second never moved the first.
      first
        .expect(Locator.attr('data-prompts-search'))
        .toHaveValue('diff')
        .expect(Locator.attr('data-prompt'))
        .toHaveCount(1)
        .expect(Locator.attr('data-prompts-text'))
        .toHaveValue('A prompt the first panel is still writing')
      second
        .expect(Locator.attr('data-prompt'))
        .toHaveCount(2)
        .expect(Locator.attr('data-prompt-open', review.id))
        .toBeAbsent()
        .expect(Locator.attr('data-prompts-text'))
        .toHaveValue('')
    }),
  )

  it('names what a refused write did, without pretending the library changed', () => {
    assert.strictEqual(mutationNote('applied'), 'Saved.')
    assert.include(mutationNote('limit'), 'prompt-stash.maxPrompts')
    assert.include(mutationNote('conflict'), 'read it and retry')
  })

  it.effect('scene: a link opens the panel on its search, asked of prompts.list', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PromptsNoDeps, {})
      s.resolve(promptsUrl.reading, { q: 'diff' })
        .expectExact(LoadPrompts.make({ search: 'diff' }))
        .resolve(LoadPrompts, PromptsMessage.Loaded({ prompts: [review] }))
        .expect(Locator.attr('data-prompts-search'))
        .toHaveValue('diff')
    }),
  )
})
