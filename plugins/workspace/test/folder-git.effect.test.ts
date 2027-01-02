// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { FolderStatus } from '../src/folder-vcs-contracts.ts'
import { Commit, FolderGit, FolderGitNoDeps, Load, Message, OpenPullRequest, Push } from '../src/ui/folder-git.ts'

/**
 * The folder git actions of a thread in its project folder: the branch, its files and their age, then Commit, Push and
 * Create PR, each opening its confirmation first. Commit sends exactly the list it showed, a refusal keeps the
 * confirmation with its next step, and a pack's words replace the buttons' own.
 */

const status = (over: Partial<FolderStatus> = {}): FolderStatus => ({
  root: '/p',
  vcs: 'git',
  branch: 'feature',
  upstream: 'origin/feature',
  ahead: 0,
  behind: 0,
  files: [
    { path: 'src/a.ts', change: 'modified', from: null },
    { path: 'notes.md', change: 'untracked', from: null },
  ],
  state: 'changes',
  busy: null,
  hint: null,
  ...over,
})

const labels = { commit: 'Commit', push: 'Push', pullRequest: 'Create PR' }
const now = 1_800_000_000_000
const loaded = (over: Partial<FolderStatus> = {}, words = labels, checkedAt = now - 5 * 60_000, look: 'bar' | 'split' = 'bar') =>
  Message.Loaded({ thread: 't1', read: { state: 'known', checkedAt, status: status(over) }, labels: words, look, now })

const part = (name: string) => Locator.attr('data-part', name)

describe('the folder git part', () => {
  it('offers only the writes the status allows', () => {
    assert.deepStrictEqual(FolderGit.actions(status()), { commit: true, push: false, pullRequest: true })
    assert.deepStrictEqual(FolderGit.actions(status({ ahead: 2, state: 'clean', files: [] })), { commit: false, push: true, pullRequest: false })
    assert.deepStrictEqual(FolderGit.actions(status({ upstream: null })), { commit: true, push: true, pullRequest: false })
    assert.deepStrictEqual(FolderGit.actions(status({ state: 'busy', busy: 'rebase' })), { commit: false, push: false, pullRequest: false })
    assert.strictEqual(FolderGit.pushTarget(status({ upstream: null })), 'origin/feature')
  })

  it.effect('draws nothing for a thread with its own workspace', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FolderGitNoDeps, {})
      s.resolve(Load, Message.Loaded({ thread: 't1', read: null, labels, look: 'bar', now }))
      s.expect(Locator.attr('data-folder-git', 'none')).toHaveAttribute('hidden', '')
    }),
  )

  it.effect('draws the branch, the files and their age', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FolderGitNoDeps, {})
      s.resolve(Load, loaded())
      s.expect(part('folder-branch')).toHaveText('feature')
      s.expect(part('folder-facts')).toHaveText('2 files ↑0 ↓0 · 5m')
      s.expect(part('folder-push')).toBeAbsent()
    }),
  )

  it.effect('says not known yet before git answered, and asks again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FolderGitNoDeps, {})
      s.resolve(Load, Message.Loaded({ thread: 't1', read: { state: 'unknown', checkedAt: null, status: null }, labels, look: 'bar', now }))
      s.expect(part('folder-facts')).toHaveText('not known yet')
      s.expect(part('folder-commit')).toBeAbsent()
      s.resolve(Load, loaded())
      s.expect(part('folder-commit')).toExist()
    }),
  )

  it.effect('Commit shows the files first and sends exactly that list with the message', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FolderGitNoDeps, {})
      s.resolve(Load, loaded())
      s.expect(part('folder-commit')).toHaveAttribute('aria-expanded', 'false')
      s.click(part('folder-commit'))
      // Unfolded: the composer's dock gives an unfolded row its taller room, so the confirmation is not cut off.
      s.expect(part('folder-commit')).toHaveAttribute('aria-expanded', 'true')
      s.expect(part('folder-files')).toHaveText('Msrc/a.tsUnotes.md')
      s.expect(part('folder-confirm-commit')).toHaveAttribute('disabled', '')
      s.type(part('folder-message'), 'Fix the parser')
      s.click(part('folder-confirm-commit'))
      s.expectHas(Commit.make({ thread: 't1', message: 'Fix the parser', files: ['src/a.ts', 'notes.md'] }))
      s.resolve(Commit, Message.Done({ line: 'Committed 2 files on feature', pr: null, at: now }))
      s.expect(part('folder-done')).toHaveText('Committed 2 files on feature')
      s.expect(part('folder-confirm')).toBeAbsent()
      // A read git gave before the commit answered still lists its files: it is asked again, not believed.
      s.resolve(Load, loaded())
      s.expectHas(Load.make({ wait: true }))
      s.resolve(Load, loaded({ state: 'clean', files: [], ahead: 1 }, labels, now + 200))
      s.expect(part('folder-push')).toExist()
    }),
  )

  it.effect('a refusal keeps the confirmation open with its next step', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FolderGitNoDeps, {})
      s.resolve(Load, loaded({ upstream: null }))
      s.click(part('folder-push'))
      s.expect(part('folder-confirm')).toHaveAttribute('data-step', 'push')
      s.click(part('folder-confirm-push'))
      s.expectHas(Push.make({ thread: 't1' }))
      s.resolve(Push, Message.Refused({ message: 'The remote branch moved.', hint: 'Run `git fetch origin` first.' }))
      s.expect(Locator.attr('data-refusal-message', '')).toHaveText('The remote branch moved.')
      s.expect(part('folder-confirm')).toExist()
      s.resolve(Load, loaded({ upstream: null }))
      s.click(part('folder-cancel'))
      s.expect(part('folder-confirm')).toBeAbsent()
    }),
  )

  it.effect('Create PR asks for its title, the branch name first', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FolderGitNoDeps, {})
      s.resolve(Load, loaded({ state: 'clean', files: [] }))
      s.click(part('folder-pull-request'))
      s.expect(part('folder-title')).toHaveValue('feature')
      s.click(part('folder-confirm-pull-request'))
      s.expectHas(OpenPullRequest.make({ thread: 't1', title: 'feature' }))
      s.resolve(
        OpenPullRequest,
        Message.Done({ line: 'Opened pull request #7', pr: { number: 7, url: 'https://github.com/o/r/pull/7' }, at: now - 5 * 60_000 }),
      )
      s.expect(part('folder-done')).toHaveText('Opened pull request #7 · open')
      s.resolve(Load, loaded({ state: 'clean', files: [] }))
    }),
  )

  it.effect('a pack’s words replace the buttons’ own', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FolderGitNoDeps, {})
      s.resolve(Load, loaded({}, { commit: 'Commit changes', push: 'Publish', pullRequest: 'Open PR' }))
      s.expect(part('folder-commit')).toHaveText('Commit changes')
      s.expect(part('folder-pull-request')).toHaveText('Open PR')
    }),
  )

  it.effect('a half-done rebase names itself and its next step, with no write offered', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FolderGitNoDeps, {})
      s.resolve(Load, loaded({ state: 'busy', busy: 'rebase', hint: 'Finish it with `git rebase --continue` or stop it with `git rebase --abort`.' }))
      s.expect(Locator.attr('data-refusal-message', '')).toHaveText('A rebase is half done in this folder.')
      s.expect(part('folder-commit')).toBeAbsent()
    }),
  )

  it('the split look’s button is the next step: Commit, then Push, then Create PR', () => {
    assert.strictEqual(FolderGit.quick(status()), 'commit')
    assert.strictEqual(FolderGit.quick(status({ ahead: 2, state: 'clean', files: [] })), 'push')
    assert.strictEqual(FolderGit.quick(status({ state: 'clean', files: [] })), 'pull-request')
    assert.strictEqual(FolderGit.quick(status({ state: 'busy', busy: 'rebase' })), null)
  })

  it.effect('the split look draws one button for the next step and a menu of all three', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FolderGitNoDeps, {})
      s.resolve(Load, loaded({ ahead: 1, state: 'clean', files: [] }, labels, now - 5 * 60_000, 'split'))
      s.expect(part('folder-bar')).toBeAbsent()
      s.expect(part('folder-split-primary')).toHaveText('Push')
      s.expect(part('folder-split-primary')).toHaveAttribute('data-step', 'push')
      s.expect(part('folder-menu')).toBeAbsent()
      s.click(part('folder-menu-button'))
      s.expect(part('folder-menu-button')).toHaveAttribute('aria-expanded', 'true')
      s.expect(part('folder-menu')).toHaveText('CommitPushCreate PR')
      s.expect(Locator.inside(part('folder-menu'), Locator.attr('data-step', 'commit'))).toHaveAttribute('aria-disabled', 'true')
      // A menu row opens the same confirmation as the bar's button, and closes the menu.
      s.childEmit(Menu, 'folder-menu', MenuEvents.Picked({ value: 'push' }))
      s.expect(part('folder-menu')).toBeAbsent()
      s.expect(part('folder-confirm')).toHaveAttribute('data-step', 'push')
      s.expect(part('folder-split-primary')).toHaveAttribute('disabled', '')
    }),
  )
})
