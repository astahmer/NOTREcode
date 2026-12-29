import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import {
  beginTitleEdit,
  cancelTitleEdit,
  initialTitleEditState,
  settleTitleSaveFailure,
  settleTitleSaveOutput,
  shownTitleOf,
  titleEditAfterDetailRead,
  titleSaveFailureReasonOf,
  titleSaveOf,
  titleSaveReasonTextOf,
  typeTitle,
  TITLE_SAVE_REFUSED,
} from '../../../src/ui/pull-request-detail/pull-request-title-edit.ts'

const target = makePullRequestTarget(7)

const opened = () => beginTitleEdit(initialTitleEditState, 'Add the merge queue')

describe('title edit state', () => {
  it('trims the saved title, keeps the raw typed draft, and pins expectedTitle to the title the editor opened with', () => {
    const typed = typeTitle(opened(), '  Add the merge queue (fixed)  ')
    const saved = titleSaveOf(typed, target)

    expect(saved.request).toEqual({
      pullRequest: target,
      saveId: 1,
      title: 'Add the merge queue (fixed)',
      draft: '  Add the merge queue (fixed)  ',
      expectedTitle: 'Add the merge queue',
    })
    expect(saved.state).toMatchObject({
      editor: null,
      saving: { saveId: 1, title: 'Add the merge queue (fixed)', expectedTitle: 'Add the merge queue' },
      optimisticTitle: 'Add the merge queue (fixed)',
      nextSaveId: 1,
    })
    expect(shownTitleOf(saved.state, 'Add the merge queue')).toBe('Add the merge queue (fixed)')
  })

  it('closes without a write when the title is unchanged apart from spaces, or empty', () => {
    const unchanged = titleSaveOf(typeTitle(opened(), '  Add the merge queue  '), target)
    expect(unchanged.request).toBeNull()
    expect(unchanged.state).toEqual({ ...unchanged.state, editor: null, saving: null })

    const empty = titleSaveOf(typeTitle(opened(), '   '), target)
    expect(empty.request).toBeNull()
    expect(empty.state.editor).toBeNull()
    expect(empty.state.saving).toBeNull()
  })

  it('writes nothing while a save is already in flight, and cancels an open editor without writing', () => {
    const saveStarted = titleSaveOf(typeTitle(opened(), 'New title'), target).state
    const reopened = beginTitleEdit(saveStarted, 'New title')
    expect(titleSaveOf(reopened, target).request).toBeNull()
    expect(cancelTitleEdit(opened()).editor).toBeNull()
    expect(shownTitleOf(opened(), 'Add the merge queue')).toBe('Add the merge queue')
  })

  it('settles Done by keeping the new title shown, dropping the save, and accepting at the current detail read', () => {
    const { state, request } = titleSaveOf(typeTitle(opened(), 'New title'), target)
    const settled = settleTitleSaveOutput(state, request!, { _tag: 'Done' }, 3)

    expect(settled.outcome).toBe('saved')
    expect(settled.state).toMatchObject({ editor: null, saving: null, optimisticTitle: 'New title', acceptedAtReadSeq: 3 })
  })

  it('settles ChangedOnForge by reopening with the typed text, warning of the current title, and comparing the next save with it', () => {
    const { state, request } = titleSaveOf(typeTitle(opened(), '  My new title  '), target)
    const settled = settleTitleSaveOutput(state, request!, { _tag: 'ChangedOnForge', current: 'The title someone else wrote' }, 0)

    expect(settled.outcome).toBe('changed')
    expect(settled.state).toMatchObject({
      saving: null,
      optimisticTitle: null,
      editor: {
        draft: '  My new title  ',
        expectedTitle: 'The title someone else wrote',
        problem: { _tag: 'ChangedOnForge', current: 'The title someone else wrote', attempted: '  My new title  ' },
      },
    })

    const again = titleSaveOf(settled.state, target)
    expect(again.request).toMatchObject({ saveId: 2, title: 'My new title', expectedTitle: 'The title someone else wrote' })
  })

  it('settles a refusal or transport failure by reopening with the typed text kept and its reason', () => {
    const blocked = titleSaveOf(typeTitle(opened(), '  My new title  '), target)
    const refused = settleTitleSaveOutput(blocked.state, blocked.request!, { _tag: 'Blocked', message: 'The repository is archived.' }, 0)
    expect(refused.outcome).toBe('failed')
    expect(refused.state).toMatchObject({
      saving: null,
      optimisticTitle: null,
      editor: {
        draft: '  My new title  ',
        expectedTitle: 'Add the merge queue',
        problem: { _tag: 'Failed', message: 'The repository is archived.', attempted: '  My new title  ' },
      },
    })
    expect(titleSaveReasonTextOf('')).toBe(TITLE_SAVE_REFUSED)

    const failed = settleTitleSaveFailure(blocked.state, blocked.request!, 'Lost the connection')
    expect(failed.state.editor).toMatchObject({
      draft: '  My new title  ',
      problem: { _tag: 'Failed', message: 'Lost the connection', attempted: '  My new title  ' },
    })
  })

  it('keeps text typed into an editor reopened while a save was in flight when that save fails', () => {
    const blocked = titleSaveOf(typeTitle(opened(), 'First title'), target)
    const reopened = typeTitle(beginTitleEdit(blocked.state, 'First title'), 'Second title')
    const failed = settleTitleSaveFailure(reopened, blocked.request!, 'Lost the connection')

    expect(failed.state.editor).toMatchObject({
      draft: 'Second title',
      expectedTitle: 'Add the merge queue',
      problem: { _tag: 'Failed', message: 'Lost the connection', attempted: 'First title' },
    })
  })

  it('names each refusal kind in words', () => {
    const host = ForgeHost.make('github.com')
    expect(titleSaveFailureReasonOf({ _tag: 'NotPermitted', message: 'No write access' })).toBe('No write access')
    expect(titleSaveFailureReasonOf({ _tag: 'Blocked', message: 'Problem' })).toBe('Problem')
    expect(titleSaveFailureReasonOf({ _tag: 'NotFound', message: 'Gone' })).toBe('Gone')
    expect(titleSaveFailureReasonOf({ _tag: 'UnsupportedHost', host, message: 'No forge' })).toBe('No forge')
    expect(
      titleSaveFailureReasonOf({ _tag: 'SignInRequired', host, forgeName: 'GitHub', reason: 'signed-out', message: 'Sign in', hint: 'Run gh auth login' }),
    ).toBe('Sign in Run gh auth login')
    expect(titleSaveFailureReasonOf({ _tag: 'ForgeRequestFailed', host, forgeName: 'GitHub', message: '502' })).toBe('GitHub could not do it: 502')
  })

  it('ignores a late answer for an earlier save', () => {
    const first = titleSaveOf(typeTitle(opened(), 'New title'), target)
    const settled = settleTitleSaveOutput(first.state, { ...first.request!, saveId: 99 }, { _tag: 'Done' }, 0)
    expect(settled.outcome).toBe('stale')
    expect(settled.state).toBe(first.state)
  })

  it('never replaces the open draft or expected title on a background detail read, ignores reads started before acceptance and lets later reads win', () => {
    const open = typeTitle(opened(), 'Still typing')
    expect(titleEditAfterDetailRead(open, 7)).toBe(open)
    expect(open.editor?.draft).toBe('Still typing')
    expect(open.editor?.expectedTitle).toBe('Add the merge queue')

    const { state, request } = titleSaveOf(typeTitle(opened(), 'New title'), target)
    expect(titleEditAfterDetailRead(state, 7)).toBe(state)

    const done = settleTitleSaveOutput(state, request!, { _tag: 'Done' }, 4).state
    expect(titleEditAfterDetailRead(done, 4)).toBe(done)
    expect(titleEditAfterDetailRead(done, 3)).toBe(done)
    const fresh = titleEditAfterDetailRead(done, 5)
    expect(fresh).toMatchObject({ optimisticTitle: null, acceptedAtReadSeq: null })
  })
})
