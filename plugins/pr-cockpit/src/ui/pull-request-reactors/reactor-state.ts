import { Subscription, UiSchema } from '@effect/ui'
import { Effect, Match, Queue, Record, Schema, Stream } from 'effect'
import { ReactionContent } from '../../domain/pull-request-activity.ts'
import type { PullRequestActivity } from '../../domain/pull-request-activity.ts'
import { reactionSignatureOf, ReactionReactors } from '../../domain/pull-request-reactors.ts'
import { PullRequestTarget, pullRequestTargetKey, samePullRequestTarget } from '../../domain/pull-request-target.ts'

export { reactionSignatureOf }

const HOVER_REST_MILLIS = 300

const REACTOR_HOVER_SUBSCRIPTION = 'reactor-hover'
export const REACTOR_ESCAPE_SUBSCRIPTION = 'reactor-escape'
export const REACTOR_OUTSIDE_SUBSCRIPTION = 'reactor-outside'

const ReactorTargetFields = {
  subjectId: Schema.NullOr(Schema.NonEmptyString),
  content: ReactionContent,
  signature: Schema.String,
}

export const ReactorTarget = Schema.Struct(ReactorTargetFields)
export type ReactorTarget = typeof ReactorTarget.Type

export const ReactorBubble = Schema.TaggedUnion({
  Reaction: { subjectId: Schema.NullOr(Schema.NonEmptyString), content: ReactionContent },
  List: { subjectId: Schema.NullOr(Schema.NonEmptyString) },
})
export type ReactorBubble = typeof ReactorBubble.Type

export const ReactorReading = Schema.TaggedUnion({
  Reading: { signature: Schema.String },
  Found: { signature: Schema.String, reactions: Schema.Array(ReactionReactors) },
  Failed: { signature: Schema.String },
})
export type ReactorReading = typeof ReactorReading.Type

export const ReactorsState = Schema.Struct({
  hoverWaiting: Schema.NullOr(ReactorTarget),
  focused: Schema.NullOr(ReactorTarget),
  open: Schema.NullOr(ReactorBubble),
  readings: Schema.Record(Schema.String, ReactorReading),
})
export type ReactorsState = typeof ReactorsState.Type

export const initialReactorsState: ReactorsState = {
  hoverWaiting: null,
  focused: null,
  open: null,
  readings: {},
}

// oxlint-disable-next-line antislop/no-export-bag -- the reactions state seam: the detail panel and views, conversation entry keys and reactor tests share its state, target keys, counting and naming helpers
export const reactorsForViewSwitch = (state: ReactorsState): ReactorsState => ({
  ...state,
  hoverWaiting: null,
  focused: null,
  open: null,
})

export const ReactorMessage = UiSchema.TaggedEnum({
  HoverStarted: ReactorTargetFields,
  HoverLeft: ReactorTargetFields,
  HoverRested: ReactorTargetFields,
  Focused: ReactorTargetFields,
  Blurred: ReactorTargetFields,
  Dismissed: {},
  ToggledList: { subjectId: Schema.NullOr(Schema.NonEmptyString), signature: Schema.String },
  Retried: { subjectId: Schema.NullOr(Schema.NonEmptyString), signature: Schema.String },
  PressedReaction: {},
  Loaded: {
    pullRequest: PullRequestTarget,
    subjectId: Schema.NullOr(Schema.NonEmptyString),
    signature: Schema.String,
    reactions: Schema.Array(ReactionReactors),
  },
  Failed: {
    pullRequest: PullRequestTarget,
    subjectId: Schema.NullOr(Schema.NonEmptyString),
    signature: Schema.String,
  },
  ReactionsChanged: {},
})
export type ReactorMessage = typeof ReactorMessage.Type

export const reactorSubjectKey = (subjectId: string | null): string => (subjectId === null ? 'description' : `remark:${subjectId}`)

export const reactorPanelSubjectKey = (pullRequest: PullRequestTarget, subjectId: string | null): string =>
  `${pullRequestTargetKey(pullRequest)}:${reactorSubjectKey(subjectId)}`

export const reactionSignaturesOf = (
  activity: PullRequestActivity,
  moreRemarks: ReadonlyArray<{
    readonly id: string
    readonly reactions: ReadonlyArray<{ readonly content: ReactionContent; readonly count: number; readonly viewerHasReacted: boolean }>
  }> = [],
): Record.ReadonlyRecord<string, string> => {
  const entries: Array<readonly [string, string]> = [[reactorSubjectKey(null), reactionSignatureOf(activity.reactions)]]
  for (const remark of [...activity.comments, ...activity.reviews, ...activity.threads.flatMap(thread => thread.comments), ...moreRemarks]) {
    entries.push([reactorSubjectKey(remark.id), reactionSignatureOf(remark.reactions)])
  }
  return Record.fromEntries(entries)
}

export const readingOf = (state: ReactorsState, subjectId: string | null, signature: string): ReactorReading | null => {
  const reading = state.readings[reactorSubjectKey(subjectId)]
  return reading === undefined || reading.signature !== signature ? null : reading
}

const answerSignatureOf = (reactions: ReadonlyArray<ReactionReactors>): string =>
  reactionSignatureOf(
    reactions.map(reaction => ({
      content: reaction.content,
      count: reaction.count,
      viewerHasReacted: reaction.names.includes('you'),
    })),
  )

export const readingCountsMatch = (reading: ReactorReading): boolean => reading._tag !== 'Found' || answerSignatureOf(reading.reactions) === reading.signature

export const isReactionBubbleOpen = (state: ReactorsState, subjectId: string | null, content: ReactionContent): boolean =>
  state.open?._tag === 'Reaction' && state.open.subjectId === subjectId && state.open.content === content

export const isListOpen = (state: ReactorsState, subjectId: string | null): boolean => state.open?._tag === 'List' && state.open.subjectId === subjectId

interface ReactorAsk {
  readonly subjectId: string | null
  readonly signature: string
}

export interface ReactorStep {
  readonly state: ReactorsState
  readonly reads: ReadonlyArray<ReactorAsk>
}

const sameReaction = (left: ReactorTarget | null, right: { readonly subjectId: string | null; readonly content: ReactionContent }): boolean =>
  left !== null && left.subjectId === right.subjectId && left.content === right.content

const sameTarget = (
  left: ReactorTarget | null,
  right: { readonly subjectId: string | null; readonly content: ReactionContent; readonly signature: string },
): boolean => left !== null && left.subjectId === right.subjectId && left.content === right.content && left.signature === right.signature

const targetOfMessage = (message: { readonly subjectId: string | null; readonly content: ReactionContent; readonly signature: string }): ReactorTarget => ({
  subjectId: message.subjectId,
  content: message.content,
  signature: message.signature,
})

const withReading = (state: ReactorsState, subjectId: string | null, reading: ReactorReading): ReactorsState => ({
  ...state,
  readings: { ...state.readings, [reactorSubjectKey(subjectId)]: reading },
})

const keptReading = (held: ReactorReading | undefined, signature: string): boolean =>
  held !== undefined && held.signature === signature && held._tag !== 'Failed' && readingCountsMatch(held)

const startReadIfNeeded = (state: ReactorsState, subjectId: string | null, signature: string): ReactorStep => {
  const held = state.readings[reactorSubjectKey(subjectId)]
  if (keptReading(held, signature)) {
    return { state, reads: [] }
  }
  return {
    state: withReading(state, subjectId, { _tag: 'Reading', signature }),
    reads: [{ subjectId, signature }],
  }
}

const forceRead = (state: ReactorsState, subjectId: string | null, signature: string): ReactorStep => ({
  state: withReading(state, subjectId, { _tag: 'Reading', signature }),
  reads: [{ subjectId, signature }],
})

export const reactorsAfter = (
  state: ReactorsState,
  message: ReactorMessage,
  signatures: Record.ReadonlyRecord<string, string> = {},
  target: PullRequestTarget | null = null,
): ReactorStep =>
  Match.valueTags(message, {
    HoverStarted: message => ({ state: { ...state, hoverWaiting: targetOfMessage(message) }, reads: [] }),
    HoverLeft: message => {
      const hoverWaiting = sameReaction(state.hoverWaiting, message) ? null : state.hoverWaiting
      const closes =
        state.open?._tag === 'Reaction' &&
        state.open.subjectId === message.subjectId &&
        state.open.content === message.content &&
        (state.focused === null || state.focused.subjectId !== message.subjectId || state.focused.content !== message.content)
      return { state: { ...state, hoverWaiting, open: closes ? null : state.open }, reads: [] }
    },
    HoverRested: message => {
      if (!sameTarget(state.hoverWaiting, message)) {
        return { state, reads: [] }
      }
      const opened: ReactorsState = {
        ...state,
        hoverWaiting: null,
        open: { _tag: 'Reaction', subjectId: message.subjectId, content: message.content },
      }
      return startReadIfNeeded(opened, message.subjectId, message.signature)
    },
    Focused: message => {
      const target = targetOfMessage(message)
      const opened: ReactorsState = { ...state, focused: target, open: { _tag: 'Reaction', subjectId: target.subjectId, content: target.content } }
      return startReadIfNeeded(opened, message.subjectId, message.signature)
    },
    Blurred: message => {
      const focused = sameReaction(state.focused, message) ? null : state.focused
      const closes =
        state.open?._tag === 'Reaction' &&
        state.open.subjectId === message.subjectId &&
        state.open.content === message.content &&
        sameReaction(state.focused, message)
      return { state: { ...state, focused, open: closes ? null : state.open }, reads: [] }
    },
    Dismissed: () => ({ state: state.open === null ? state : { ...state, open: null }, reads: [] }),
    ToggledList: message => {
      if (isListOpen(state, message.subjectId)) {
        return { state: { ...state, open: null }, reads: [] }
      }
      const opened: ReactorsState = {
        ...state,
        hoverWaiting: null,
        open: { _tag: 'List', subjectId: message.subjectId },
      }
      return startReadIfNeeded(opened, message.subjectId, message.signature)
    },
    Retried: message => {
      const { state: next, reads } = forceRead(state, message.subjectId, message.signature)
      return { state: next, reads }
    },
    PressedReaction: () => ({
      state: state.open === null && state.hoverWaiting === null && state.focused === null ? state : { ...state, open: null, hoverWaiting: null, focused: null },
      reads: [],
    }),
    Loaded: message => {
      if (target !== null && !samePullRequestTarget(message.pullRequest, target)) {
        return { state, reads: [] }
      }
      const key = reactorSubjectKey(message.subjectId)
      const held = state.readings[key]
      return {
        state:
          held?._tag === 'Reading' && held.signature === message.signature
            ? withReading(state, message.subjectId, { _tag: 'Found', signature: message.signature, reactions: message.reactions })
            : state,
        reads: [],
      }
    },
    Failed: message => {
      if (target !== null && !samePullRequestTarget(message.pullRequest, target)) {
        return { state, reads: [] }
      }
      const key = reactorSubjectKey(message.subjectId)
      const held = state.readings[key]
      return {
        state:
          held?._tag === 'Reading' && held.signature === message.signature
            ? withReading(state, message.subjectId, { _tag: 'Failed', signature: message.signature })
            : state,
        reads: [],
      }
    },
    ReactionsChanged: () => {
      const readings = Record.filter(state.readings, (reading, key) => signatures[key] === reading.signature)
      const alive = (subjectId: string | null, signature?: string): boolean => {
        const key = reactorSubjectKey(subjectId)
        const current = signatures[key]
        if (current === undefined) {
          return false
        }
        if (signature !== undefined) {
          return current === signature
        }
        return readings[key] !== undefined
      }
      return {
        state: {
          ...state,
          readings,
          open: state.open !== null && alive(state.open.subjectId) ? state.open : null,
          hoverWaiting: state.hoverWaiting !== null && alive(state.hoverWaiting.subjectId, state.hoverWaiting.signature) ? state.hoverWaiting : null,
          focused: state.focused !== null && alive(state.focused.subjectId, state.focused.signature) ? state.focused : null,
        },
        reads: [],
      }
    },
  })

const bubbleKeyOf = (bubble: ReactorBubble): string =>
  bubble._tag === 'List' ? `L:${reactorSubjectKey(bubble.subjectId)}` : `R:${reactorSubjectKey(bubble.subjectId)}:${bubble.content}`

export const reactorBubbleKey = (pullRequest: PullRequestTarget, bubble: ReactorBubble): string => `${pullRequestTargetKey(pullRequest)}:${bubbleKeyOf(bubble)}`

const afterDelay = <Msg>(millis: number, message: Msg) =>
  Stream.callback<Msg>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => setTimeout(() => Queue.offerUnsafe(queue, message), millis)),
      timer => Effect.sync(() => clearTimeout(timer)),
    ),
  )

interface ClosestElement {
  closest(selector: string): ClosestElement | null
  getAttribute(name: string): string | null
}

const isClosestElement = (value: unknown): value is ClosestElement => {
  if (typeof value !== 'object' || value === null || !('closest' in value) || typeof value.closest !== 'function') {
    return false
  }
  return 'getAttribute' in value && typeof value.getAttribute === 'function'
}

const bubbleShown = (doc: Document, bubbleKey: string): boolean =>
  [...doc.querySelectorAll('[data-pr-reactor-bubble]')].some(
    node => node.getAttribute('data-pr-reactor-bubble-key') === bubbleKey && node.matches(':popover-open'),
  )

const listenForEscape = (doc: Document, dismiss: () => void, bubbleKey: string): (() => void) => {
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !bubbleShown(doc, bubbleKey)) {
      return
    }
    event.preventDefault()
    event.stopImmediatePropagation()
    dismiss()
  }
  doc.addEventListener('keydown', onKey, true)
  return () => doc.removeEventListener('keydown', onKey, true)
}

const listenOutsideList = (doc: Document, dismiss: () => void, panelSubjectKey: string): (() => void) => {
  const onDown = (event: Event) => {
    const target = event.target
    if (!isClosestElement(target)) {
      return
    }
    if (target.closest('[data-pr-reactor-bubble="list"]') !== null) {
      return
    }
    const toggle = target.closest('[data-pr-reactors-toggle]')
    if (toggle !== null && toggle.getAttribute('data-pr-reactors-toggle') === panelSubjectKey) {
      return
    }
    dismiss()
  }
  doc.addEventListener('pointerdown', onDown, true)
  return () => doc.removeEventListener('pointerdown', onDown, true)
}

export const reactorSubscriptions = <Msg>(
  state: ReactorsState,
  wrap: (message: ReactorMessage) => Msg,
  pullRequest: PullRequestTarget,
): ReadonlyArray<Subscription.Subscription<Msg, never>> => {
  const subscriptions: Array<Subscription.Subscription<Msg, never>> = []
  if (state.hoverWaiting !== null) {
    const target = state.hoverWaiting
    subscriptions.push(
      Subscription.make(REACTOR_HOVER_SUBSCRIPTION, [reactorPanelSubjectKey(pullRequest, target.subjectId), target.content, target.signature], () =>
        afterDelay(HOVER_REST_MILLIS, wrap(ReactorMessage.HoverRested(target))),
      ),
    )
  }
  if (state.open !== null) {
    const bubbleKey = reactorBubbleKey(pullRequest, state.open)
    subscriptions.push(
      Subscription.make(REACTOR_ESCAPE_SUBSCRIPTION, bubbleKey, () =>
        Stream.callback<Msg>(queue =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const doc = globalThis.document
              return doc === undefined ? () => {} : listenForEscape(doc, () => Queue.offerUnsafe(queue, wrap(ReactorMessage.Dismissed())), bubbleKey)
            }),
            cleanup => Effect.sync(cleanup),
          ),
        ),
      ),
    )
  }
  if (state.open?._tag === 'List') {
    const panelSubjectKey = reactorPanelSubjectKey(pullRequest, state.open.subjectId)
    subscriptions.push(
      Subscription.make(REACTOR_OUTSIDE_SUBSCRIPTION, panelSubjectKey, () =>
        Stream.callback<Msg>(queue =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const doc = globalThis.document
              return doc === undefined ? () => {} : listenOutsideList(doc, () => Queue.offerUnsafe(queue, wrap(ReactorMessage.Dismissed())), panelSubjectKey)
            }),
            cleanup => Effect.sync(cleanup),
          ),
        ),
      ),
    )
  }
  return subscriptions
}

export const reactorsEntryKey = (state: ReactorsState, subjectIds: ReadonlyArray<string>): string => {
  const keys = subjectIds.map(reactorSubjectKey)
  const readings = keys.flatMap(key => {
    const reading = state.readings[key]
    return reading === undefined ? [] : [[key, reading]]
  })
  const open = state.open !== null && keys.includes(reactorSubjectKey(state.open.subjectId)) ? state.open : null
  return JSON.stringify([open, readings])
}

export const reactorNamesSentenceOf = (names: ReadonlyArray<string>): string => {
  if (names.length === 0) {
    return ''
  }
  if (names.length === 1) {
    return names[0] ?? ''
  }
  if (names.length === 2) {
    return `${names[0]} and ${names[1]}`
  }
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}

export const reactorNamesTextOf = (reaction: Pick<ReactionReactors, 'count' | 'names'>): string => {
  const names = reaction.names.length === 0 ? ['someone'] : reaction.names
  const more = Math.max(0, reaction.count - names.length)
  if (more > 0) {
    return `${names.join(', ')} and ${more} more`
  }
  return reactorNamesSentenceOf(names)
}
