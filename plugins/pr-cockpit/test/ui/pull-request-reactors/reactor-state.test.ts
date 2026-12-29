import '../../support/no-network.ts'
import { afterEach, describe, expect, it } from '@effect/vitest'
import { Effect, Fiber, Stream } from 'effect'
import { vi } from 'vitest'
import { makePullRequestActivity, makePullRequestComment, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import {
  reactionSignatureOf,
  reactionSignaturesOf,
  readingCountsMatch,
  reactorBubbleKey,
  reactorNamesSentenceOf,
  reactorNamesTextOf,
  reactorPanelSubjectKey,
  reactorsAfter,
  reactorsForViewSwitch,
  reactorSubscriptions,
  ReactorMessage,
  REACTOR_ESCAPE_SUBSCRIPTION,
  REACTOR_OUTSIDE_SUBSCRIPTION,
} from '../../../src/ui/pull-request-reactors/reactor-state.ts'
import type { ReactorTarget, ReactorsState } from '../../../src/ui/pull-request-reactors/reactor-state.ts'

const pullRequest = makePullRequestTarget(7)
const otherPullRequest = makePullRequestTarget(8)
const signature = reactionSignatureOf([{ content: 'thumbs-up', count: 3, viewerHasReacted: false }])
const signatureFour = reactionSignatureOf([{ content: 'thumbs-up', count: 4, viewerHasReacted: false }])
const signatures = { 'remark:comment-1': signature }
const target = { subjectId: 'comment-1' as const, content: 'thumbs-up' as const, signature }
const targetFour = { ...target, signature: signatureFour }
const loaded = (options: {
  readonly pullRequest?: typeof pullRequest
  readonly subjectId?: string | null
  readonly signature?: string
  readonly count?: number
  readonly names?: ReadonlyArray<string>
}) =>
  ReactorMessage.Loaded({
    pullRequest: options.pullRequest ?? pullRequest,
    subjectId: options.subjectId ?? 'comment-1',
    signature: options.signature ?? signature,
    reactions: [{ content: 'thumbs-up', count: options.count ?? 3, names: options.names ?? ['bo'] }],
  })

const hoverRested = (state: ReactorsState, rest: ReactorTarget = target) => {
  const started = reactorsAfter(state, ReactorMessage.HoverStarted(rest)).state
  return reactorsAfter(started, ReactorMessage.HoverRested(rest))
}

describe('reactorsAfter', () => {
  it('starts one read on rest with the row’s own signature, keeps the names for the same reactions, and reads again when counts change', () => {
    const opened = hoverRested(initial())
    expect(opened.reads).toEqual([{ subjectId: 'comment-1', signature }])
    expect(opened.state.open).toEqual({ _tag: 'Reaction', subjectId: 'comment-1', content: 'thumbs-up' })

    const loadedState = reactorsAfter(opened.state, loaded({}), signatures, pullRequest).state
    const left = reactorsAfter(loadedState, ReactorMessage.HoverLeft(target)).state
    const reopened = hoverRested(left)
    expect(reopened.reads).toEqual([])
    expect(reopened.state.readings['remark:comment-1']).toEqual({
      _tag: 'Found',
      signature,
      reactions: [{ content: 'thumbs-up', count: 3, names: ['bo'] }],
    })

    const changed = reactionSignaturesOf(
      makePullRequestActivity({
        comments: [makePullRequestComment({ id: 'comment-1', reactions: [{ content: 'thumbs-up', count: 4, viewerHasReacted: false }] })],
      }),
    )
    const afterChange = reactorsAfter(reopened.state, ReactorMessage.ReactionsChanged(), changed)
    expect(afterChange.state.readings).toEqual({})
    const reread = hoverRested(afterChange.state, targetFour)
    expect(reread.reads).toEqual([{ subjectId: 'comment-1', signature: signatureFour }])
  })

  it('reads nothing for a quick pass and closes only the bubble it belongs to', () => {
    const waiting = reactorsAfter(initial(), ReactorMessage.HoverStarted(target)).state
    const left = reactorsAfter(waiting, ReactorMessage.HoverLeft(target), signatures)
    expect(left.state.open).toBeNull()
    expect(left.state.hoverWaiting).toBeNull()
    expect(left.reads).toEqual([])

    const opened = hoverRested(waiting)
    const other = reactorsAfter(opened.state, ReactorMessage.Focused({ subjectId: 'comment-1', content: 'heart', signature }), signatures)
    expect(other.state.open).toEqual({ _tag: 'Reaction', subjectId: 'comment-1', content: 'heart' })
    const leftOther = reactorsAfter(other.state, ReactorMessage.HoverLeft(target), signatures)
    expect(leftOther.state.open).toEqual({ _tag: 'Reaction', subjectId: 'comment-1', content: 'heart' })
  })

  it('matches hover left and blur on subject and content only, while hover rest needs the exact signature', () => {
    const waiting = reactorsAfter(initial(), ReactorMessage.HoverStarted(target)).state
    const left = reactorsAfter(waiting, ReactorMessage.HoverLeft(targetFour), signatures)
    expect(left.state.hoverWaiting).toBeNull()
    const restedWrong = reactorsAfter(waiting, ReactorMessage.HoverRested(targetFour), signatures)
    expect(restedWrong.state.open).toBeNull()
    expect(restedWrong.reads).toEqual([])

    const focused = reactorsAfter(initial(), ReactorMessage.Focused(target), signatures).state
    const blurred = reactorsAfter(focused, ReactorMessage.Blurred(targetFour), signatures)
    expect(blurred.state.focused).toBeNull()
    expect(blurred.state.open).toBeNull()
  })

  it('reads a failed remark again on the next hover or focus, while an open bubble does not loop', () => {
    const opened = hoverRested(initial())
    const failedStep = reactorsAfter(opened.state, ReactorMessage.Failed({ pullRequest, subjectId: 'comment-1', signature }), signatures, pullRequest)
    expect(failedStep.reads).toEqual([])
    const failed = failedStep.state
    expect(failed.readings['remark:comment-1']?._tag).toBe('Failed')

    const dismissed = reactorsAfter(failed, ReactorMessage.Dismissed(), signatures, pullRequest).state
    const reopened = hoverRested(dismissed)
    expect(reopened.reads).toEqual([{ subjectId: 'comment-1', signature }])
    expect(reopened.state.readings['remark:comment-1']?._tag).toBe('Reading')

    const focused = reactorsAfter(failed, ReactorMessage.Focused(target), signatures, pullRequest)
    expect(focused.reads).toEqual([{ subjectId: 'comment-1', signature }])

    const retried = reactorsAfter(failed, ReactorMessage.Retried({ subjectId: 'comment-1', signature }), signatures, pullRequest)
    expect(retried.reads).toEqual([{ subjectId: 'comment-1', signature }])
    expect(retried.state.readings['remark:comment-1']?._tag).toBe('Reading')

    const stillOpen = hoverRested(initial())
    expect(reactorsAfter(stillOpen.state, ReactorMessage.HoverRested(target), signatures).reads).toEqual([])
    expect(reactorsAfter(failed, ReactorMessage.HoverRested(target), signatures).reads).toEqual([])
  })

  it('keeps one bubble open at a time, closes it on Escape and on a reaction press, and toggles the list', () => {
    const focused = reactorsAfter(initial(), ReactorMessage.Focused(target), signatures).state
    const openedList = reactorsAfter(focused, ReactorMessage.ToggledList({ subjectId: 'comment-1', signature }), signatures).state
    expect(openedList.open).toEqual({ _tag: 'List', subjectId: 'comment-1' })
    expect(reactorsAfter(openedList, ReactorMessage.ToggledList({ subjectId: 'comment-1', signature }), signatures).state.open).toBeNull()

    const dismissed = reactorsAfter(openedList, ReactorMessage.Dismissed(), signatures).state
    expect(dismissed.open).toBeNull()
    expect(dismissed.focused).toEqual(target)

    const pressed = reactorsAfter(openedList, ReactorMessage.PressedReaction(), signatures).state
    expect(pressed.open).toBeNull()
    expect(pressed.focused).toBeNull()
  })

  it('clears the open bubble, hover waiting and focus when the view changes, keeping readings', () => {
    const opened = hoverRested(initial())
    const loadedState = reactorsAfter(opened.state, loaded({}), signatures, pullRequest).state
    const focused = reactorsAfter(loadedState, ReactorMessage.Focused(target), signatures).state
    const waiting = reactorsAfter(focused, ReactorMessage.HoverStarted(targetFour), signatures).state
    expect(waiting.open).not.toBeNull()
    expect(waiting.focused).not.toBeNull()
    expect(waiting.hoverWaiting).not.toBeNull()
    const switched = reactorsForViewSwitch(waiting)
    expect(switched.open).toBeNull()
    expect(switched.focused).toBeNull()
    expect(switched.hoverWaiting).toBeNull()
    expect(switched.readings).toEqual(waiting.readings)
  })

  it('ignores a late answer for a reading that changed in the meantime', () => {
    const opened = hoverRested(initial())
    const changed = reactionSignaturesOf(
      makePullRequestActivity({
        comments: [makePullRequestComment({ id: 'comment-1', reactions: [{ content: 'thumbs-up', count: 5, viewerHasReacted: false }] })],
      }),
    )
    const afterChange = reactorsAfter(opened.state, ReactorMessage.ReactionsChanged(), changed).state
    const late = reactorsAfter(afterChange, loaded({}), changed, pullRequest)
    expect(late.state.readings).toEqual({})
  })

  it('builds signatures from every loaded remark, later comments included', () => {
    const later = makePullRequestComment({ id: 'later-comment', reactions: [{ content: 'heart', count: 2, viewerHasReacted: true }] })
    const activity = makePullRequestActivity({
      comments: [makePullRequestComment({ id: 'comment-1', reactions: [{ content: 'thumbs-up', count: 1, viewerHasReacted: false }] })],
    })
    const all = reactionSignaturesOf(activity, [later])
    expect(all['remark:comment-1']).toBe(reactionSignatureOf([{ content: 'thumbs-up', count: 1, viewerHasReacted: false }]))
    expect(all['remark:later-comment']).toBe(reactionSignatureOf([{ content: 'heart', count: 2, viewerHasReacted: true }]))
  })

  it('keeps a later comment’s reading and bubble while present, and drops them when its signature changes or it is gone', () => {
    const laterSignature = reactionSignatureOf([{ content: 'heart', count: 2, viewerHasReacted: false }])
    const later = { subjectId: 'later-comment', content: 'heart' as const, signature: laterSignature }
    const opened = hoverRested(initial(), later)
    expect(opened.reads).toEqual([{ subjectId: 'later-comment', signature: laterSignature }])
    const withLater = { ...signatures, 'remark:later-comment': laterSignature }

    const kept = reactorsAfter(opened.state, ReactorMessage.ReactionsChanged(), withLater)
    expect(kept.state.open).toEqual({ _tag: 'Reaction', subjectId: 'later-comment', content: 'heart' })
    expect(kept.state.readings['remark:later-comment']?._tag).toBe('Reading')
    const loadedLater = reactorsAfter(
      kept.state,
      ReactorMessage.Loaded({
        pullRequest,
        subjectId: 'later-comment',
        signature: laterSignature,
        reactions: [{ content: 'heart', count: 2, names: ['you', 'Bo'] }],
      }),
      withLater,
      pullRequest,
    ).state
    expect(loadedLater.readings['remark:later-comment']?._tag).toBe('Found')

    const changedSignature = reactionSignatureOf([{ content: 'heart', count: 3, viewerHasReacted: true }])
    const changed = reactorsAfter(kept.state, ReactorMessage.ReactionsChanged(), { ...signatures, 'remark:later-comment': changedSignature })
    expect(changed.state.open).toBeNull()
    expect(changed.state.readings['remark:later-comment']).toBeUndefined()

    const gone = reactorsAfter(kept.state, ReactorMessage.ReactionsChanged(), signatures)
    expect(gone.state.open).toBeNull()
    expect(gone.state.readings['remark:later-comment']).toBeUndefined()
  })

  it('shows an answer whose counts disagree with the row, and reads again on the next opening', () => {
    const opened = hoverRested(initial(), targetFour)
    const mismatched = reactorsAfter(opened.state, loaded({ signature: signatureFour, count: 3 }), signatures, pullRequest).state
    expect(mismatched.readings['remark:comment-1']).toMatchObject({ _tag: 'Found', signature: signatureFour })
    expect(mismatched.readings['remark:comment-1'] !== undefined && readingCountsMatch(mismatched.readings['remark:comment-1'])).toBe(false)
    expect(reactorsAfter(mismatched, ReactorMessage.HoverLeft(targetFour)).state.open).toBeNull()
    const again = hoverRested(mismatched, targetFour)
    expect(again.reads).toEqual([{ subjectId: 'comment-1', signature: signatureFour }])
  })

  it('keeps names only when the viewer’s you matches the row, and shows a mismatched answer once without keeping it', () => {
    const viewerReacted = reactionSignatureOf([{ content: 'thumbs-up', count: 3, viewerHasReacted: true }])
    const restViewer = { subjectId: 'comment-1', content: 'thumbs-up' as const, signature: viewerReacted }
    const map = { 'remark:comment-1': viewerReacted }
    const opened = hoverRested(initial(), restViewer)
    const mismatched = reactorsAfter(opened.state, loaded({ signature: viewerReacted, names: ['bo'] }), map, pullRequest).state
    const shown = mismatched.readings['remark:comment-1']
    expect(shown).toMatchObject({ _tag: 'Found', signature: viewerReacted })
    expect(shown !== undefined && readingCountsMatch(shown)).toBe(false)
    expect(mismatched.open).not.toBeNull()
    expect(reactorsAfter(mismatched, ReactorMessage.HoverRested(restViewer), map).reads).toEqual([])

    const left = reactorsAfter(mismatched, ReactorMessage.HoverLeft(restViewer), map).state
    const again = hoverRested(left, restViewer)
    expect(again.reads).toEqual([{ subjectId: 'comment-1', signature: viewerReacted }])
    const matched = reactorsAfter(again.state, loaded({ signature: viewerReacted, names: ['you', 'bo'] }), map, pullRequest).state
    const kept = matched.readings['remark:comment-1']
    expect(kept !== undefined && readingCountsMatch(kept)).toBe(true)
    const closed = reactorsAfter(matched, ReactorMessage.HoverLeft(restViewer), map).state
    expect(hoverRested(closed, restViewer).reads).toEqual([])

    const viewerNotReacted = reactionSignatureOf([{ content: 'thumbs-up', count: 3, viewerHasReacted: false }])
    const restWithout = { subjectId: 'comment-1', content: 'thumbs-up' as const, signature: viewerNotReacted }
    const withoutMap = { 'remark:comment-1': viewerNotReacted }
    const openedWithout = hoverRested(initial(), restWithout)
    const wrongYou = reactorsAfter(openedWithout.state, loaded({ signature: viewerNotReacted, names: ['you', 'bo'] }), withoutMap, pullRequest).state
    const wrong = wrongYou.readings['remark:comment-1']
    expect(wrong !== undefined && readingCountsMatch(wrong)).toBe(false)
  })

  it('ignores answers for another pull request', () => {
    const opened = hoverRested(initial())
    const wrongLoaded = reactorsAfter(opened.state, loaded({ pullRequest: otherPullRequest }), signatures, pullRequest)
    expect(wrongLoaded.state.readings['remark:comment-1']?._tag).toBe('Reading')
    const wrongFailed = reactorsAfter(
      opened.state,
      ReactorMessage.Failed({ pullRequest: otherPullRequest, subjectId: 'comment-1', signature }),
      signatures,
      pullRequest,
    )
    expect(wrongFailed.state.readings['remark:comment-1']?._tag).toBe('Reading')
    const right = reactorsAfter(opened.state, loaded({}), signatures, pullRequest)
    expect(right.state.readings['remark:comment-1']?._tag).toBe('Found')
  })

  it('writes the names as a sentence, and says how many more there are past the first 20 without a second and', () => {
    expect(reactorNamesSentenceOf(['Ana'])).toBe('Ana')
    expect(reactorNamesSentenceOf(['Ana', 'Bo'])).toBe('Ana and Bo')
    expect(reactorNamesSentenceOf(['Ana', 'Bo', 'Chloé'])).toBe('Ana, Bo and Chloé')
    expect(reactorNamesTextOf({ count: 23, names: ['a', 'b', 'c'] })).toBe('a, b, c and 20 more')
    const names = Array.from({ length: 20 }, (_, index) => `person-${index + 1}`)
    expect(reactorNamesTextOf({ count: 32, names })).toBe(`${names.join(', ')} and 12 more`)
    expect(reactorNamesTextOf({ count: 21, names: ['a', 'b', 'c', ...names.slice(3)] })).toBe(`${['a', 'b', 'c', ...names.slice(3)].join(', ')} and 1 more`)
  })
})

interface RecordedListener {
  readonly type: string
  readonly listener: (event: FakeEvent) => void
  readonly capture: boolean
}

interface FakeEvent {
  readonly type: string
  readonly key?: string
  readonly target?: unknown
  defaultPrevented: boolean
  propagationStopped: boolean
  preventDefault(): void
  stopImmediatePropagation(): void
  stopPropagation(): void
}

class FakeDocument {
  readonly listeners: Array<RecordedListener> = []
  nodes: ReadonlyArray<{ readonly getAttribute: (name: string) => string | null; readonly matches: (selector: string) => boolean }> = []

  addEventListener(type: string, listener: (event: FakeEvent) => void, options?: boolean | { readonly capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : options?.capture === true
    this.listeners.push({ type, listener, capture })
  }

  removeEventListener(type: string, listener: (event: FakeEvent) => void, options?: boolean | { readonly capture?: boolean }): void {
    const capture = typeof options === 'boolean' ? options : options?.capture === true
    const at = this.listeners.findIndex(entry => entry.type === type && entry.listener === listener && entry.capture === capture)
    if (at !== -1) {
      this.listeners.splice(at, 1)
    }
  }

  querySelectorAll(
    selector: string,
  ): ReadonlyArray<{ readonly getAttribute: (name: string) => string | null; readonly matches: (selector: string) => boolean }> {
    return selector === '[data-pr-reactor-bubble]' ? this.nodes : []
  }

  dispatch(type: string, payload: { readonly key?: string; readonly target?: unknown } = {}): FakeEvent {
    const event: FakeEvent = {
      type,
      ...(payload.key === undefined ? null : { key: payload.key }),
      ...(payload.target === undefined ? null : { target: payload.target }),
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() {
        event.defaultPrevented = true
      },
      stopImmediatePropagation() {
        event.propagationStopped = true
      },
      stopPropagation() {
        event.propagationStopped = true
      },
    }
    for (const entry of this.listeners.slice()) {
      if (entry.type === type && entry.capture) {
        entry.listener(event)
      }
    }
    return event
  }
}

class FakeBubble {
  readonly bubbleKey: string
  readonly open: boolean

  constructor(bubbleKey: string, open: boolean) {
    this.bubbleKey = bubbleKey
    this.open = open
  }

  getAttribute(name: string): string | null {
    return name === 'data-pr-reactor-bubble-key' ? this.bubbleKey : null
  }

  matches(selector: string): boolean {
    return selector === ':popover-open' && this.open
  }
}

class FakeToggle {
  readonly value: string

  constructor(value: string) {
    this.value = value
  }

  getAttribute(name: string): string | null {
    return name === 'data-pr-reactors-toggle' ? this.value : null
  }
}

const fakePointerTarget = (toggle: FakeToggle) => ({
  getAttribute(): string | null {
    return null
  },
  closest(selector: string): FakeToggle | null {
    return selector === '[data-pr-reactors-toggle]' ? toggle : null
  },
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('reactorSubscriptions', () => {
  it.effect('treats another pull request’s Who reacted button as outside its open list', () =>
    Effect.gen(function* () {
      const doc = new FakeDocument()
      vi.stubGlobal('document', doc)
      const opened = reactorsAfter(initial(), ReactorMessage.ToggledList({ subjectId: null, signature }), signatures).state
      const outside = reactorSubscriptions(opened, message => message, pullRequest).find(subscription => subscription.name === REACTOR_OUTSIDE_SUBSCRIPTION)
      expect(outside).toBeDefined()
      if (outside === undefined) {
        return
      }
      const listening = yield* outside.stream.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped({ startImmediately: true }))
      yield* Effect.yieldNow
      doc.dispatch('pointerdown', { target: fakePointerTarget(new FakeToggle(reactorPanelSubjectKey(pullRequest, null))) })
      yield* Effect.yieldNow
      expect(listening.pollUnsafe()).toBeUndefined()
      doc.dispatch('pointerdown', { target: fakePointerTarget(new FakeToggle(reactorPanelSubjectKey(otherPullRequest, null))) })
      expect([...(yield* Fiber.join(listening))]).toEqual([ReactorMessage.Dismissed()])
    }),
  )

  it.effect('closes a shown bubble on Escape and stops the event, while a hidden bubble lets Escape through', () =>
    Effect.gen(function* () {
      const opened = hoverRested(initial(), { subjectId: 'comment-1', content: 'thumbs-up', signature }).state
      const bubbleKey = reactorBubbleKey(pullRequest, { _tag: 'Reaction', subjectId: 'comment-1', content: 'thumbs-up' })
      const escapeOf = (state: ReactorsState) =>
        reactorSubscriptions(state, message => message, pullRequest).find(subscription => subscription.name === REACTOR_ESCAPE_SUBSCRIPTION)

      const shownDoc = new FakeDocument()
      shownDoc.nodes = [new FakeBubble(bubbleKey, true)]
      vi.stubGlobal('document', shownDoc)
      const shown = escapeOf(opened)
      expect(shown).toBeDefined()
      if (shown === undefined) {
        return
      }
      const shownListening = yield* shown.stream.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped({ startImmediately: true }))
      yield* Effect.yieldNow
      const shownEvent = shownDoc.dispatch('keydown', { key: 'Escape' })
      expect([...(yield* Fiber.join(shownListening))]).toEqual([ReactorMessage.Dismissed()])
      expect(shownEvent.defaultPrevented).toBe(true)
      expect(shownEvent.propagationStopped).toBe(true)

      const hiddenDoc = new FakeDocument()
      hiddenDoc.nodes = [new FakeBubble(bubbleKey, false)]
      vi.stubGlobal('document', hiddenDoc)
      const hidden = escapeOf(opened)
      expect(hidden).toBeDefined()
      if (hidden === undefined) {
        return
      }
      const hiddenListening = yield* hidden.stream.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped({ startImmediately: true }))
      yield* Effect.yieldNow
      const hiddenEvent = hiddenDoc.dispatch('keydown', { key: 'Escape' })
      yield* Effect.yieldNow
      expect(hiddenListening.pollUnsafe()).toBeUndefined()
      expect(hiddenEvent.defaultPrevented).toBe(false)
      expect(hiddenEvent.propagationStopped).toBe(false)
      yield* Fiber.interrupt(hiddenListening)
    }),
  )
})

const initial = (): ReactorsState => ({ hoverWaiting: null, focused: null, open: null, readings: {} })
