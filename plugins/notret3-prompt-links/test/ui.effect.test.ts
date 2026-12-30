// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { PromptLinkDraft } from '../src/contracts.ts'
import { DraftMessage, DraftNoDeps, PromptLinkDraftApplier } from '../src/ui/draft.ts'
import { LandingMessage, LandingNoDeps, PromptLinkNotice, ReadPromptLink } from '../src/ui/landing.ts'
import { pendingDrafts } from '../src/ui/pending.ts'
import { promptLinksEntries } from '../src/ui-metadata.ts'

const draft: PromptLinkDraft = {
  prompt: 'Fix the failing build',
  project: { path: '/dev/widget', name: 'widget' },
  model: { model: 'scripted/alt', provider: 'scripted', agent: '' },
  notes: [
    {
      code: 'project-unknown',
      message: 'No project here matches repository acme/widget, so this draft has no project.',
      hint: 'Add the project (`notre projects add <folder>`).',
    },
  ],
  hiddenCharacters: 0,
}

const notice = Locator.attr('data-part', 'prompt-link-notice')

describe('the prompt link notice', () => {
  it('lands in the shell notices slot and the draft applier in the new-thread composer start', () => {
    assert.deepStrictEqual(
      promptLinksEntries.flatMap(entry => (entry._tag === 'SlotItem' ? [[entry._tag, entry.plugin, entry.slot, entry.when ?? null]] : [])),
      [
        ['SlotItem', 'notret3-prompt-links', 'shell.notices', null],
        ['SlotItem', 'notret3-prompt-links', 'thread.composer.start', [{ param: 'threadId', equals: '' }]],
      ],
    )
    assert.strictEqual(PromptLinkNotice, PromptLinkNotice)
    assert.strictEqual(PromptLinkDraftApplier, PromptLinkDraftApplier)
  })

  it.effect('draws the opened draft notice with its notes, opens a new-thread page and never emits a send', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LandingNoDeps, {})
      s.expectHas(ReadPromptLink.make({}))
      s.expect(notice).toHaveAttribute('hidden', '')
      s.resolve(ReadPromptLink, LandingMessage.Opened({ draft }))
        .expect(notice)
        .toHaveAttribute('data-state', 'opened')
        .expect(notice)
        .toHaveText(/Prompt link opened a draft/)
        .expect(notice)
        .toHaveText(/nothing runs until you press Send/)
        .expect(Locator.attr('data-note', 'project-unknown'))
        .toExist()
      s.emitted(
        IslandEvents.RunCommand({ command: 'thread.new', input: {} }),
        IslandEvents.RunCommand({ command: 'composer.folder', input: { project: '/dev/widget' } }),
      )
      assert.lengthOf(s.current.emitted, 0, 'only the new-thread and folder commands are emitted: no send or run command')
    }),
  )

  it.effect('draws a refusal with its hint and dismisses the notice', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LandingNoDeps, {})
      s.resolve(ReadPromptLink, LandingMessage.Failed({ message: 'this prompt link has no prompt', hint: 'Add `?prompt=<text>` to the link.' }))
        .expect(notice)
        .toHaveAttribute('data-state', 'failed')
        .expect(Locator.attr('data-part', 'prompt-link-error'))
        .toHaveText('this prompt link has no prompt')
        .expect(Locator.attr('data-part', 'prompt-link-hint'))
        .toHaveText('Add `?prompt=<text>` to the link.')
      s.expect(notice).toHaveAttribute('role', 'alert')
      s.click(Locator.attr('data-dismiss')).expect(notice).toHaveAttribute('hidden', '')
    }),
  )

  it.effect('draws nothing with no link: Idle leaves the notice hidden', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LandingNoDeps, {})
      s.resolve(ReadPromptLink, LandingMessage.Idle()).expect(notice).toHaveAttribute('hidden', '')
    }),
  )
})

describe('the prompt link draft applier', () => {
  it.effect('fills the new-thread draft and model from a pending link, once per link', () =>
    Effect.gen(function* () {
      pendingDrafts.clear()
      const offered = pendingDrafts.offer({ prompt: draft.prompt, project: draft.project?.path ?? '', model: draft.model })
      const s = yield* HtmlScene.make(DraftNoDeps, {})
      s.subscription('pending-draft', DraftMessage.Offered({ draft: offered })).emitted(
        IslandEvents.RunCommand({
          command: 'picker.applied',
          input: { agent: '', model: 'scripted/alt', effort: '', account: '', accountName: '' },
        }),
        IslandEvents.RunCommand({ command: 'composer.type', input: { text: 'Fix the failing build' } }),
      )
      assert.isFalse(pendingDrafts.claim(offered.id), 'the same link never fills a second composer')
      const second = yield* HtmlScene.make(DraftNoDeps, {})
      second.subscription('pending-draft', DraftMessage.Offered({ draft: offered }))
      assert.lengthOf(second.current.emitted, 0, 'a second composer sees the claim and applies nothing')
    }),
  )
})
