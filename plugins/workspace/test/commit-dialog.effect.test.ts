// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { centredPanel } from '@notrecode/web-plugin/anchored-panel'
import { Effect } from 'effect'
import { CommitDialogNoDeps, type Info, Load, Message, Run, stepRefusal } from '../src/ui/commit-dialog.ts'

/**
 * The header's Commit and its dialog (`ui/commit-dialog.ts`), after the Codex desktop app's "Commit your changes": it
 * draws only while there is something to commit, Continue commits with the typed message or the change's own
 * description, and the picked next step decides whether the branch is pushed and a pull request opened. The writes
 * themselves are the workspace plugin's operations, each covered by its own tests.
 */

const info = (over: Partial<Info> = {}): Info => ({
  vcs: 'jj',
  base: 'main',
  branch: 'feat/x',
  description: '',
  stats: { files: 18, additions: 179, deletions: 34 },
  clean: false,
  forge: true,
  multi: false,
  ...over,
})

const loaded = (over: Partial<Info> = {}) => Message.Loaded({ thread: 't1', info: info(over) })

describe('the header Commit', () => {
  it.effect('draws nothing while the workspace has nothing to commit', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CommitDialogNoDeps, {})
      s.resolve(Load, loaded({ clean: true, stats: null }))
      s.expect(Locator.attr('data-commit-chip', 'none')).toExist()
      s.expect(Locator.attr('data-commit-chip', 'ready')).toBeAbsent()
    }),
  )

  it.effect('draws Commit while there are changes, and opens the dialog with the branch and the changes', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CommitDialogNoDeps, {})
      s.resolve(Load, loaded())
      const chip = Locator.attr('data-commit-chip', 'ready')
      s.expect(chip).toHaveText('Commit')
      s.click(chip)
      s.expect(Locator.attr('data-commit-branch')).toHaveText('feat/x')
      s.expect(Locator.attr('data-commit-changes')).toHaveText('18 files+179-34')
      s.expect(Locator.attr('data-commit-step', 'commit')).toHaveAttribute('aria-checked', 'true')
    }),
  )

  // Codex draws it as a modal in the middle of the window, not hung from the chip: the kit's centred placement, a large
  // title under the icon, and the always-on switch (NOTREcode commits the whole working copy).
  it.effect('opens in the middle of the page, under its title, with Include unstaged on and fixed', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CommitDialogNoDeps, {})
      s.resolve(Load, loaded())
      s.click(Locator.attr('data-commit-chip', 'ready'))
      const words = (classes: string) => new RegExp(classes.split(' ').map(word => `(?=.*\\b${word}\\b)`).join(''), 'u')
      s.expect(Locator.attr('aria-labelledby', 'commit-t1-title')).toHaveAttribute('class', words(centredPanel.popup))
      s.expect(Locator.attr('id', 'commit-t1-title')).toHaveText('Commit your changes')
      s.expect(Locator.attr('id', 'commit-t1-title')).toHaveAttribute('class', words(centredPanel.title))
      s.expect(Locator.attr('data-commit-unstaged')).toHaveAttribute('aria-checked', 'true')
      s.expect(Locator.attr('data-commit-unstaged')).toHaveAttribute('disabled', '')
      s.expect(Locator.attr('data-commit-unstaged')).toHaveText('Include unstaged')
    }),
  )
})

describe('Continue', () => {
  it.effect('commits with the typed message', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CommitDialogNoDeps, {})
      s.resolve(Load, loaded())
      s.send(Message.Toggled())
      s.send(Message.Typed({ value: 'feat: the app is ready' }))
      s.send(Message.Continued())
        .expectExact(Run.make({ thread: 't1', message: 'feat: the app is ready', step: 'commit', vcs: 'jj', branch: 'feat/x' }))
        .keepPending(Run)
      assert.isTrue(s.model.running)
      s.resolve(Run, Message.Ran({ said: 'Committed abcdefgh.', url: '' }))
      assert.strictEqual(s.model.said, 'Committed abcdefgh.')
      assert.isFalse(s.model.running)
    }),
  )

  it.effect('a blank message keeps the description the change already has, and refuses when it has none', () =>
    Effect.gen(function* () {
      const kept = yield* Story.make(CommitDialogNoDeps, {})
      kept.resolve(Load, loaded({ description: 'fix: the flaky test' }))
      kept.send(Message.Toggled())
      kept.send(Message.Picked({ step: 'pr' }))
      kept
        .send(Message.Continued())
        .expectExact(Run.make({ thread: 't1', message: 'fix: the flaky test', step: 'pr', vcs: 'jj', branch: 'feat/x' }))
        .keepPending(Run)
      kept.resolve(Run, Message.Ran({ said: 'Committed abcdefgh, pushed feat/x and opened pull request #7.', url: 'https://github.com/o/r/pull/7' }))
      assert.strictEqual(kept.model.url, 'https://github.com/o/r/pull/7')

      const none = yield* Story.make(CommitDialogNoDeps, {})
      none.resolve(Load, loaded())
      none.send(Message.Toggled())
      none.send(Message.Continued())
      assert.strictEqual(none.model.error, 'Write a commit message: this change has no description yet.')
      assert.isFalse(none.model.running)
    }),
  )

  it.effect('a failure stays open with its words', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CommitDialogNoDeps, {})
      s.resolve(Load, loaded())
      s.send(Message.Toggled())
      s.send(Message.Typed({ value: 'feat: x' }))
      s.send(Message.Continued()).keepPending(Run)
      s.resolve(Run, Message.Failed({ message: 'jj refused: the working copy is stale.' })).keepPending(Load)
      s.resolve(Load, loaded())
      assert.isTrue(s.model.open)
      assert.strictEqual(s.model.error, 'jj refused: the working copy is stale.')
    }),
  )
})

describe('the next steps', () => {
  it('push and pull request need a branch, one repository and, for a pull request, GitHub', () => {
    assert.strictEqual(stepRefusal(info(), 'pr'), '')
    assert.strictEqual(stepRefusal(info({ branch: null }), 'push'), 'No branch to push: set a bookmark on the change first.')
    assert.strictEqual(stepRefusal(info({ forge: false }), 'push'), '')
    assert.strictEqual(stepRefusal(info({ forge: false }), 'pr'), 'Pull requests open on a GitHub remote.')
    assert.strictEqual(stepRefusal(info({ multi: true }), 'commit'), '')
    assert.strictEqual(stepRefusal(info({ multi: true }), 'push'), 'A workspace of several repositories has no one branch to push.')
  })

  it.effect('a refused step cannot be picked', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CommitDialogNoDeps, {})
      s.resolve(Load, loaded({ forge: false }))
      s.send(Message.Toggled())
      s.send(Message.Picked({ step: 'pr' }))
      assert.strictEqual(s.model.step, 'commit')
      s.send(Message.Picked({ step: 'push' }))
      assert.strictEqual(s.model.step, 'push')
    }),
  )
})
