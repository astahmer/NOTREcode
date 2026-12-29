import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime } from 'effect'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import type { LinkedThread } from '../../../src/domain/thread-pull-request-link.ts'
import { PullRequestLinkedThreadsUnreadable } from '../../../src/ui/queries/list-pull-request-linked-threads.ts'
import {
  chosenThreadGoneMessageOf,
  discussionButtonWordsOf,
  fixAllButtonWordsOf,
  handoffButtonWordsOf,
  handoffNoteTextOf,
  handoffProblemAfterLinksRead,
  handoffTargetsOf,
  handoffTargetsOfThreads,
  handoffThreadLabelOf,
  handoffViewOf,
  idleHandoffState,
  sameHandoffSubject,
} from '../../../src/ui/pull-request-handoff/handoff-state.ts'
import type { HandoffProblemKind } from '../../../src/ui/pull-request-handoff/handoff-state.ts'

const thread = (id: string, title: string, at: string): LinkedThread => ({ threadId: ThreadId.make(id), title, linkedAt: DateTime.makeUnsafe(at) })

describe('handoff targets', () => {
  it('reads the known targets from the linked threads answer, newest first', () => {
    expect(handoffTargetsOf({ _tag: 'Initial', waiting: false })).toEqual({ _tag: 'Reading' })
    expect(handoffTargetsOf({ _tag: 'Failure', failure: new PullRequestLinkedThreadsUnreadable({ message: 'away' }), previous: null, waiting: false })).toEqual(
      {
        _tag: 'Unreadable',
      },
    )
    expect(handoffTargetsOf({ _tag: 'Success', value: { threads: [] }, waiting: false })).toEqual({ _tag: 'None' })
    const one = thread('t1', 'Queue merges', '2026-12-13T09:00:00Z')
    expect(handoffTargetsOfThreads([one])).toEqual({ _tag: 'One', thread: one })
    const newest = thread('t2', 'Rework the queue', '2026-12-13T11:00:00Z')
    expect(handoffTargetsOfThreads([one, newest])).toEqual({ _tag: 'Several', threads: [newest, one] })
  })

  it('words the button and tip for each known target', () => {
    expect(handoffButtonWordsOf({ _tag: 'None' })).toEqual({
      label: 'Fix in new thread',
      tip: "Starts a thread on this pull request's branch and puts the prompt in its message box, for you to review and send",
      hasPopup: false,
    })
    const one = thread('t1', 'Queue merges', '2026-12-13T09:00:00Z')
    expect(handoffButtonWordsOf({ _tag: 'One', thread: one })).toEqual({
      label: 'Fix in thread',
      tip: 'Puts a prompt in the message box of “Queue merges”, for you to review and send',
      hasPopup: false,
    })
    expect(handoffButtonWordsOf({ _tag: 'One', thread: thread('t3', '  ', '2026-12-13T09:00:00Z') }).tip).toBe(
      'Puts a prompt in the message box of the linked thread, for you to review and send',
    )
    expect(handoffButtonWordsOf({ _tag: 'Several', threads: [one, thread('t2', 'Other', '2026-12-13T10:00:00Z')] })).toEqual({
      label: 'Fix in thread',
      tip: 'Choose which of the 2 linked threads gets the prompt',
      hasPopup: true,
    })
    expect(handoffButtonWordsOf({ _tag: 'Reading' }).tip).toBe('Reads the linked threads, then puts the prompt in a message box')
    expect(handoffButtonWordsOf({ _tag: 'Unreadable' }).label).toBe('Fix in thread')
  })

  it('words the add discussion button and tip for each known target', () => {
    expect(discussionButtonWordsOf({ _tag: 'None' })).toEqual({
      label: 'Add to new thread',
      tip: "Starts a thread on this pull request's branch and puts this discussion in its message box as context, for you to ask your question",
      hasPopup: false,
    })
    const one = thread('t1', 'Queue merges', '2026-12-13T09:00:00Z')
    expect(discussionButtonWordsOf({ _tag: 'One', thread: one })).toEqual({
      label: 'Add to thread',
      tip: 'Puts this discussion in the message box of “Queue merges” as context, for you to ask your question',
      hasPopup: false,
    })
    expect(discussionButtonWordsOf({ _tag: 'One', thread: thread('t3', '  ', '2026-12-13T09:00:00Z') }).tip).toBe(
      'Puts this discussion in the message box of the linked thread as context, for you to ask your question',
    )
    expect(discussionButtonWordsOf({ _tag: 'Several', threads: [one, thread('t2', 'Other', '2026-12-13T10:00:00Z')] })).toEqual({
      label: 'Add to thread',
      tip: 'Choose which of the 2 linked threads gets this discussion',
      hasPopup: true,
    })
    expect(discussionButtonWordsOf({ _tag: 'Reading' })).toEqual({
      label: 'Add to thread',
      tip: 'Reads the linked threads, then puts this discussion in a message box',
      hasPopup: false,
    })
    expect(discussionButtonWordsOf({ _tag: 'Unreadable' })).toEqual({
      label: 'Add to thread',
      tip: 'Reads the linked threads, then puts this discussion in a message box',
      hasPopup: false,
    })
  })

  it('words the note of an added discussion and leaves out a find with the same id', () => {
    expect(handoffNoteTextOf({ subject: { _tag: 'Discussion', subjectId: 'thread-1' }, threadTitle: 'Queue merges', unread: false, cut: false })).toBe(
      'The discussion was added to the message box of “Queue merges”: write your question there, then send it.',
    )
    expect(handoffNoteTextOf({ subject: { _tag: 'Discussion', subjectId: 'thread-1' }, threadTitle: null, unread: true, cut: false })).toBe(
      'The discussion was added to the message box of the thread: write your question there, then send it. It says that later comments of this thread are not in it.',
    )
    expect(handoffNoteTextOf({ subject: { _tag: 'Finding', subjectId: 'thread-1' }, threadTitle: 'Queue merges', unread: false, cut: false })).toBe(
      'The prompt was added to the message box of “Queue merges”: review it there, then send it.',
    )
    expect(handoffNoteTextOf({ subject: { _tag: 'Discussion', subjectId: 'thread-1' }, threadTitle: 'Queue merges', unread: true, cut: true })).toBe(
      'The discussion was added to the message box of “Queue merges”: write your question there, then send it. It says that later comments of this thread are not in it. It was too long to hold everything: it says what is missing.',
    )
    expect(handoffNoteTextOf({ subject: { _tag: 'Finding', subjectId: 'thread-1' }, threadTitle: 'Queue merges', unread: false, cut: true })).toBe(
      'The prompt was added to the message box of “Queue merges”: review it there, then send it. It was too long to hold everything: it says what is missing.',
    )
    expect(sameHandoffSubject({ _tag: 'Finding', subjectId: 'thread-1' }, { _tag: 'Discussion', subjectId: 'thread-1' })).toBe(false)
  })

  it('words the fix all button and tip for each target, count and missing remarks', () => {
    const one = thread('t1', 'Queue merges', '2026-12-13T09:00:00Z')
    expect(fixAllButtonWordsOf({ _tag: 'None' }, 1, false)).toEqual({
      label: 'Fix 1 open remark in new thread',
      tip: "Starts a thread on this pull request's branch and puts the 1 open remark in its message box, for you to review and send",
      hasPopup: false,
    })
    expect(fixAllButtonWordsOf({ _tag: 'One', thread: one }, 3, false)).toEqual({
      label: 'Fix 3 open remarks in thread',
      tip: 'Puts the 3 open remarks in the message box of “Queue merges”, for you to review and send',
      hasPopup: false,
    })
    expect(fixAllButtonWordsOf({ _tag: 'One', thread: thread('t2', '', '2026-12-13T09:00:00Z') }, 2, true)).toEqual({
      label: 'Fix 2 open remarks in thread',
      tip: 'Puts the 2 open remarks in the message box of the linked thread, for you to review and send. Some remarks were not read from the forge; the message says so.',
      hasPopup: false,
    })
    expect(fixAllButtonWordsOf({ _tag: 'Several', threads: [one, thread('t2', 'Other', '2026-12-13T10:00:00Z')] }, 2, false)).toEqual({
      label: 'Fix 2 open remarks in thread',
      tip: 'Choose which of the 2 linked threads gets the 2 open remarks',
      hasPopup: true,
    })
    expect(fixAllButtonWordsOf({ _tag: 'Reading' }, 4, false)).toEqual({
      label: 'Fix 4 open remarks in thread',
      tip: 'Reads the linked threads, then puts the 4 open remarks in a message box',
      hasPopup: false,
    })
    expect(fixAllButtonWordsOf({ _tag: 'Unreadable' }, 4, false).label).toBe('Fix 4 open remarks in thread')
  })

  it('words the note of added open remarks for one and many, says when remarks were not read, and when it was too long', () => {
    expect(handoffNoteTextOf({ subject: { _tag: 'OpenRemarks' }, threadTitle: 'Queue merges', unread: false, cut: false, remarks: 2 })).toBe(
      '2 open remarks were added to the message box of “Queue merges”: review them there, then send.',
    )
    expect(handoffNoteTextOf({ subject: { _tag: 'OpenRemarks' }, threadTitle: null, unread: false, cut: false, remarks: 1 })).toBe(
      '1 open remark was added to the message box of the thread: review it there, then send.',
    )
    expect(handoffNoteTextOf({ subject: { _tag: 'OpenRemarks' }, threadTitle: 'Queue merges', unread: true, cut: false, remarks: 2 })).toBe(
      '2 open remarks were added to the message box of “Queue merges”: review them there, then send. It says what was not read from the forge.',
    )
    expect(handoffNoteTextOf({ subject: { _tag: 'OpenRemarks' }, threadTitle: 'Queue merges', unread: false, cut: true, remarks: 2 })).toBe(
      'The open remarks were added to the message box of “Queue merges”: review them there, then send. It was too long to hold everything: it says what is missing.',
    )
    expect(handoffNoteTextOf({ subject: { _tag: 'OpenRemarks' }, threadTitle: 'Queue merges', unread: true, cut: true, remarks: 2 })).toBe(
      'The open remarks were added to the message box of “Queue merges”: review them there, then send. It says what was not read from the forge. It was too long to hold everything: it says what is missing.',
    )
  })

  it('names a thread without a title for the tip, the chooser and the note', () => {
    expect(handoffThreadLabelOf('Queue merges', 'the linked thread')).toBe('“Queue merges”')
    expect(handoffThreadLabelOf('', 'the linked thread')).toBe('the linked thread')
    expect(handoffThreadLabelOf('  ', 'Untitled thread', false)).toBe('Untitled thread')
    expect(handoffThreadLabelOf(null, 'the thread')).toBe('the thread')
    expect(handoffThreadLabelOf('Rework the queue', 'Untitled thread', false)).toBe('Rework the queue')
  })

  it('shows the running handoff, its problem and the chooser in the view', () => {
    const subject = { _tag: 'Finding', subjectId: 'thread-1' } as const
    const state = {
      running: { _tag: 'Starting' as const, subject, prompt: 'Fix it', unread: true, cut: false },
      problem: { subject, kind: { _tag: 'StartFailed' as const }, message: 'Could not' },
      chooser: { subject, threads: [thread('t1', 'Queue merges', '2026-12-13T09:00:00Z')] },
    }
    expect(handoffViewOf(state, { _tag: 'None' }, false)).toEqual({
      targets: { _tag: 'None' },
      running: state.running,
      problem: state.problem,
      chooser: state.chooser,
      threadStarting: false,
    })
    expect(handoffViewOf(idleHandoffState, { _tag: 'None' }, true).threadStarting).toBe(true)
    expect(sameHandoffSubject(subject, { _tag: 'Finding', subjectId: 'thread-1' })).toBe(true)
    expect(sameHandoffSubject(subject, { _tag: 'Finding', subjectId: 'thread-2' })).toBe(false)
  })

  it('drops a links message when a later links read settles it, and keeps a failed start message', () => {
    const subject = { _tag: 'Finding', subjectId: 'thread-1' } as const
    const problem = (kind: HandoffProblemKind) => ({ subject, kind, message: 'M' })
    const one = thread('t1', 'Queue merges', '2026-12-13T09:00:00Z')
    const other = thread('t2', 'Rework the queue', '2026-12-13T10:00:00Z')
    expect(handoffProblemAfterLinksRead(problem({ _tag: 'LinksUnread' }), { _tag: 'None' })).toBeNull()
    expect(handoffProblemAfterLinksRead(problem({ _tag: 'LinksUnread' }), { _tag: 'One', thread: one })).toBeNull()
    expect(handoffProblemAfterLinksRead(problem({ _tag: 'NoThreadLinked' }), { _tag: 'None' })).toEqual(problem({ _tag: 'NoThreadLinked' }))
    expect(handoffProblemAfterLinksRead(problem({ _tag: 'NoThreadLinked' }), { _tag: 'One', thread: one })).toBeNull()
    expect(handoffProblemAfterLinksRead(problem({ _tag: 'StartFailed' }), { _tag: 'One', thread: one })).toEqual(problem({ _tag: 'StartFailed' }))
    expect(handoffProblemAfterLinksRead(problem({ _tag: 'OtherDialogOpen' }), { _tag: 'None' })).toEqual(problem({ _tag: 'OtherDialogOpen' }))
    const gone = problem({ _tag: 'ChosenGone', threadId: 't2' })
    expect(handoffProblemAfterLinksRead(gone, { _tag: 'None' })).toEqual(gone)
    expect(handoffProblemAfterLinksRead(gone, { _tag: 'One', thread: one })).toEqual(gone)
    expect(handoffProblemAfterLinksRead(gone, { _tag: 'One', thread: other })).toBeNull()
    expect(handoffProblemAfterLinksRead(gone, { _tag: 'Several', threads: [one, other] })).toBeNull()
  })

  it('words the message for a chosen thread that is no longer linked', () => {
    expect(chosenThreadGoneMessageOf('Rework the queue')).toBe(
      '“Rework the queue” is no longer linked to this pull request, so nothing was added. Press the button again.',
    )
    expect(chosenThreadGoneMessageOf('')).toBe('The chosen thread is no longer linked to this pull request, so nothing was added. Press the button again.')
  })
})
