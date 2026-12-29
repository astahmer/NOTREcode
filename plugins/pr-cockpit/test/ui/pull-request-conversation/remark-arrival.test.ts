import '../../support/no-network.ts'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { vi } from 'vitest'
import { makePullRequestActivity, makePullRequestComment, makeReviewThread, makeSubmittedReview } from '../../support/pull-request-fixtures.ts'
import { initialReviewState } from '../../../src/ui/pull-request-review/pull-request-review-state.ts'
import {
  locateRemarkInConversation,
  nextRemarkSearchAction,
  prefersReducedMotion,
  remarkFocusIsFree,
  threadCursorKey,
} from '../../../src/ui/pull-request-conversation/remark-arrival.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

const base = 'https://github.com/octo-org/octo-repo/pull/7'

describe('remark arrival search', () => {
  const comment = makePullRequestComment({ id: 'comment-1', url: `${base}#issuecomment-5` })
  const review = makeSubmittedReview({ id: 'review-1', url: `${base}#pullrequestreview-9`, body: 'Looks good' })
  const threadComment = makePullRequestComment({ id: 'thread-comment', url: `${base}#discussion_r12` })
  const thread = makeReviewThread({ id: 'thread-1', comments: [threadComment] })

  it('finds a comment, a review and a line comment in the loaded conversation', () => {
    const activity = makePullRequestActivity({ comments: [comment], reviews: [review], threads: [thread] })
    expect(locateRemarkInConversation(activity, initialReviewState, 'issuecomment-5')).toEqual({ _tag: 'Entry', entryId: 'comment-1' })
    expect(locateRemarkInConversation(activity, initialReviewState, 'pullrequestreview-9')).toEqual({
      _tag: 'Entry',
      entryId: 'review-1',
    })
    expect(locateRemarkInConversation(activity, initialReviewState, 'discussion_r12')).toEqual({
      _tag: 'ThreadComment',
      threadId: 'thread-1',
      commentId: 'thread-comment',
    })
    expect(locateRemarkInConversation(activity, initialReviewState, 'issuecomment-6')).toBeNull()
  })

  it('does not treat an empty commented review as a row', () => {
    const empty = makeSubmittedReview({ id: 'review-empty', url: `${base}#pullrequestreview-10`, state: 'commented', body: '' })
    const activity = makePullRequestActivity({ reviews: [empty] })
    expect(locateRemarkInConversation(activity, initialReviewState, 'pullrequestreview-10')).toBeNull()
  })

  it('asks to read deeper while a truncated kind can still be read', () => {
    const shallow = makePullRequestActivity({ comments: [comment], truncated: true, commentsTruncated: true, commentsTotalCount: 2 })
    expect(
      nextRemarkSearchAction({
        activity: shallow,
        review: initialReviewState,
        anchor: 'issuecomment-6',
        depth: 1,
        activityLoading: false,
        tried: [],
      }),
    ).toEqual({ _tag: 'ReadDeeper' })
    expect(
      nextRemarkSearchAction({
        activity: shallow,
        review: initialReviewState,
        anchor: 'issuecomment-6',
        depth: 1,
        activityLoading: true,
        tried: [],
      }),
    ).toEqual({ _tag: 'Wait' })
    expect(
      nextRemarkSearchAction({
        activity: shallow,
        review: initialReviewState,
        anchor: 'issuecomment-6',
        depth: 20,
        activityLoading: false,
        tried: [],
      }),
    ).toEqual({ _tag: 'NotFound' })
  })

  it('says not found when the kind is fully read, without reading deeper for another kind', () => {
    const cutThreads = makePullRequestActivity({
      comments: [comment],
      truncated: true,
      threadsTruncated: true,
      commentsTruncated: false,
      commentsTotalCount: 2,
      threadsTotalCount: 2,
    })
    expect(
      nextRemarkSearchAction({
        activity: cutThreads,
        review: initialReviewState,
        anchor: 'issuecomment-6',
        depth: 1,
        activityLoading: false,
        tried: [],
      }),
    ).toEqual({ _tag: 'NotFound' })
  })

  it('reads the next page of a long discussion, waits while it reads, and skips a cursor already tried', () => {
    const long = makeReviewThread({
      id: 'thread-1',
      comments: [threadComment],
      nextCommentsCursor: 'cursor-1',
    })
    const activity = makePullRequestActivity({ threads: [long] })
    expect(
      nextRemarkSearchAction({
        activity,
        review: initialReviewState,
        anchor: 'discussion_r13',
        depth: 1,
        activityLoading: false,
        tried: [],
      }),
    ).toEqual({ _tag: 'ReadThread', threadId: 'thread-1', cursor: 'cursor-1' })
    const reading = {
      ...initialReviewState,
      threadReadings: { 'thread-1': { cursor: 'cursor-1', comments: [], minimumCount: 1 } },
    }
    expect(
      nextRemarkSearchAction({
        activity,
        review: reading,
        anchor: 'discussion_r13',
        depth: 1,
        activityLoading: false,
        tried: [],
      }),
    ).toEqual({ _tag: 'Wait' })
    expect(
      nextRemarkSearchAction({
        activity,
        review: initialReviewState,
        anchor: 'discussion_r13',
        depth: 1,
        activityLoading: false,
        tried: [threadCursorKey('thread-1', 'cursor-1')],
      }),
    ).toEqual({ _tag: 'NotFound' })
  })

  it('finds a line comment among later comments already read', () => {
    const later = makePullRequestComment({ id: 'thread-later', url: `${base}#discussion_r13` })
    const thread = makeReviewThread({ id: 'thread-1', comments: [threadComment], nextCommentsCursor: 'cursor-2' })
    const activity = makePullRequestActivity({ threads: [thread] })
    const review = {
      ...initialReviewState,
      laterComments: { 'thread-1': { comments: [later], nextCommentsCursor: 'cursor-2' } },
    }
    expect(locateRemarkInConversation(activity, review, 'discussion_r13')).toEqual({
      _tag: 'ThreadComment',
      threadId: 'thread-1',
      commentId: 'thread-later',
    })
  })
})

describe('remark focus and motion', () => {
  const body = {}
  type TestPanel = { readonly tagName?: string }
  type TestNode = {
    readonly getAttribute: (name: string) => string | null
    readonly getRootNode: () => { readonly body: object }
    readonly querySelector?: (selector: string) => TestPanel | null
    readonly tagName?: string
    readonly isContentEditable?: boolean
    readonly parentElement?: TestNode | null
    readonly shadowRoot?: { readonly activeElement: TestNode | null } | null
  }
  const node = (
    attributes: Readonly<Record<string, string>> = {},
    extra: Partial<Pick<TestNode, 'tagName' | 'isContentEditable' | 'parentElement' | 'shadowRoot' | 'querySelector'>> = {},
  ): TestNode => ({
    getAttribute: (name: string) => attributes[name] ?? null,
    getRootNode: () => ({ body }),
    ...extra,
  })

  it('is free on nothing, the body, a link, an entry, Load more or a tab, and not in a text field', () => {
    expect(remarkFocusIsFree(undefined)).toBe(true)
    expect(remarkFocusIsFree({ activeElement: null, body })).toBe(true)
    expect(remarkFocusIsFree({ activeElement: body, body })).toBe(true)
    expect(remarkFocusIsFree({ activeElement: node({ href: `${base}#issuecomment-5` }), body })).toBe(true)
    expect(remarkFocusIsFree({ activeElement: node({ 'data-pr-conversation-entry': 'comment:c1' }), body })).toBe(true)
    expect(remarkFocusIsFree({ activeElement: node({ 'data-pr-load-more': '' }), body })).toBe(true)
    expect(remarkFocusIsFree({ activeElement: node({ 'data-wb-tab': 'p1' }), body })).toBe(true)
    expect(remarkFocusIsFree({ activeElement: node({ role: 'tab' }), body })).toBe(true)
    expect(remarkFocusIsFree({ activeElement: node(), body })).toBe(true)
    expect(remarkFocusIsFree({ activeElement: node({}, { tagName: 'INPUT' }), body })).toBe(false)
    expect(remarkFocusIsFree({ activeElement: node({}, { tagName: 'textarea' }), body })).toBe(false)
    expect(remarkFocusIsFree({ activeElement: node({ contenteditable: 'true' }), body })).toBe(false)
    expect(remarkFocusIsFree({ activeElement: node({}, { isContentEditable: true }), body })).toBe(false)
    expect(
      remarkFocusIsFree({
        activeElement: node({}, { parentElement: node({ contenteditable: 'plaintext-only' }) }),
        body,
      }),
    ).toBe(false)
    const field = node({}, { tagName: 'TEXTAREA' })
    expect(remarkFocusIsFree({ activeElement: node({}, { shadowRoot: { activeElement: field } }), body })).toBe(false)
  })

  it('is not free in a select, an open dialog, menu or listbox, or on a button that holds one open', () => {
    const inside = (parent: TestNode, child: TestNode = node()) => ({ ...child, parentElement: parent })
    expect(remarkFocusIsFree({ activeElement: node({}, { tagName: 'SELECT' }), body })).toBe(false)
    expect(remarkFocusIsFree({ activeElement: inside(node({}, { tagName: 'dialog' })), body })).toBe(false)
    expect(remarkFocusIsFree({ activeElement: node({}, { tagName: 'DIALOG' }), body })).toBe(false)
    for (const role of ['dialog', 'alertdialog', 'menu', 'listbox']) {
      expect(remarkFocusIsFree({ activeElement: node({ role }), body })).toBe(false)
      expect(remarkFocusIsFree({ activeElement: inside(node({ role })), body })).toBe(false)
      expect(remarkFocusIsFree({ activeElement: inside(node({}, { tagName: 'DIALOG' })), body })).toBe(false)
    }
    const filterItem = inside(node({ role: 'menu' }, { parentElement: node({}, { tagName: 'DIALOG' }) }), node({ role: 'menuitemcheckbox' }))
    expect(remarkFocusIsFree({ activeElement: filterItem, body })).toBe(false)
    const dialogButton = inside(node({}, { tagName: 'DIALOG' }), node({}, { tagName: 'BUTTON' }))
    expect(remarkFocusIsFree({ activeElement: dialogButton, body })).toBe(false)
    expect(
      remarkFocusIsFree({
        activeElement: node({ 'aria-haspopup': 'dialog', 'aria-expanded': 'true' }, { tagName: 'BUTTON' }),
        body,
      }),
    ).toBe(false)
    expect(remarkFocusIsFree({ activeElement: node({ 'aria-haspopup': 'dialog', 'aria-expanded': 'false' }), body })).toBe(true)
    expect(remarkFocusIsFree({ activeElement: node({ 'aria-haspopup': 'dialog' }), body })).toBe(true)
    expect(remarkFocusIsFree({ activeElement: node({ 'aria-expanded': 'true' }), body })).toBe(true)
    expect(remarkFocusIsFree({ activeElement: node({}, { tagName: 'BUTTON' }), body })).toBe(true)
  })

  it('does not hold focus for a host dialog or role wrapper that contains the panel', () => {
    const panel = { tagName: 'MAIN' }
    const containsPanel = (selector: string) => (selector === '[data-pr-cockpit="pull-request"]' ? panel : null)
    const focused = node({ href: `${base}#issuecomment-5` })
    expect(
      remarkFocusIsFree({
        activeElement: { ...focused, parentElement: node({}, { tagName: 'DIALOG', querySelector: containsPanel }) },
        body,
      }),
    ).toBe(true)
    expect(
      remarkFocusIsFree({
        activeElement: { ...focused, parentElement: node({ role: 'dialog' }, { querySelector: containsPanel }) },
        body,
      }),
    ).toBe(true)
  })

  it('still holds focus for our own dialog inside the panel', () => {
    const focused = node({ href: `${base}#issuecomment-5` })
    expect(
      remarkFocusIsFree({
        activeElement: { ...focused, parentElement: node({}, { tagName: 'DIALOG', querySelector: () => null }) },
        body,
      }),
    ).toBe(false)
    expect(
      remarkFocusIsFree({
        activeElement: { ...focused, parentElement: node({ role: 'menu' }, { querySelector: () => null }) },
        body,
      }),
    ).toBe(false)
  })

  it('still holds focus for a host dialog beside the panel', () => {
    const focused = node({ href: `${base}#issuecomment-5` })
    expect(
      remarkFocusIsFree({
        activeElement: { ...focused, parentElement: node({}, { tagName: 'DIALOG', querySelector: () => null }) },
        body,
      }),
    ).toBe(false)
  })

  it('reads the reduced-motion preference when the browser offers matchMedia', () => {
    expect(prefersReducedMotion()).toBe(false)
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    expect(prefersReducedMotion()).toBe(true)
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    expect(prefersReducedMotion()).toBe(false)
  })
})
