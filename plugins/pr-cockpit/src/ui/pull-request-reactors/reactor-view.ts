import { Component, Mount } from '@effect/ui'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { Effect } from 'effect'
import { ReactionContent } from '../../domain/pull-request-activity.ts'
import type { Reaction } from '../../domain/pull-request-activity.ts'
import { css } from '@notrecode/design/css'
import { gotReactorMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import { ReviewMessage } from '../pull-request-review/pull-request-review-message.ts'
import { isTaskRunning, taskOf } from '../pull-request-review/pull-request-review-state.ts'
import { reviewing } from '../pull-request-review/review-context.ts'
import type { ReviewContext, ReviewH } from '../pull-request-review/review-context.ts'
import { reactionTaskKey } from '../pull-request-review/review-task-keys.ts'
import { TaskProblem } from '../pull-request-review/review-field-view.ts'
import {
  isListOpen,
  isReactionBubbleOpen,
  reactionSignatureOf,
  reactorBubbleKey,
  reactorNamesTextOf,
  reactorPanelSubjectKey,
  reactorSubjectKey,
  ReactorMessage,
  readingOf,
} from './reactor-state.ts'
import type { ReactorReading } from './reactor-state.ts'

const styles = {
  reactions: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.5 }),
  reaction: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '24px',
    paddingBlock: 0,
    paddingInline: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg-muted',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    transitionProperty: 'background-color, opacity',
    transitionDuration: 'fast',
    transitionTimingFunction: 'out',
    '&[aria-pressed]': { cursor: 'pointer' },
    '&[aria-pressed="true"]': { borderColor: 'accent', backgroundColor: 'accent-subtle', color: 'accent-ink' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    '@media (prefers-reduced-motion: reduce)': { transitionProperty: 'none' },
    phone: { minHeight: '44px', minWidth: '44px', paddingInline: 1.25 },
  }),
  anchor: css.class({ position: 'relative', display: 'inline-flex', minWidth: 0 }),
  srOnly: css.class({
    position: 'absolute',
    width: '1px',
    height: '1px',
    margin: 0,
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
  }),
  bubble: css.class({
    position: 'fixed',
    inset: 'auto',
    top: 0,
    left: 0,
    margin: 0,
    overflow: 'visible',
    zIndex: 50,
    boxSizing: 'border-box',
    width: 'max-content',
    maxWidth: 'min(280px, calc(100vw - 16px))',
    paddingBlock: 0.5,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    $raw: { boxShadow: '0 8px 24px rgb(0 0 0 / 0.16)' },
    fontFamily: 'sans',
    fontSize: 'xs',
    lineHeight: 'base',
    overflowWrap: 'anywhere',
  }),
  bubbleText: css.class({ margin: 0 }),
  list: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    margin: 0,
    padding: 0,
    listStyle: 'none',
    maxHeight: 'min(60vh, calc(100vh - 48px))',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
  }),
  listLine: css.class({ display: 'flex', alignItems: 'baseline', gap: 0.5, minWidth: 0 }),
  whoWrap: css.class({
    display: 'none',
    phone: { display: 'inline-flex' },
    touch: { display: 'inline-flex' },
    minWidth: 0,
  }),
  whoButton: css.class({
    color: 'fg-muted',
    fontWeight: 'normal',
    phone: { minHeight: '44px', minWidth: '44px' },
  }),
}

const reactionFaces = {
  'thumbs-up': { emoji: '👍', name: 'Thumbs up' },
  'thumbs-down': { emoji: '👎', name: 'Thumbs down' },
  laugh: { emoji: '😄', name: 'Laugh' },
  hooray: { emoji: '🎉', name: 'Hooray' },
  confused: { emoji: '😕', name: 'Confused' },
  heart: { emoji: '❤️', name: 'Heart' },
  rocket: { emoji: '🚀', name: 'Rocket' },
  eyes: { emoji: '👀', name: 'Eyes' },
} satisfies Readonly<Record<ReactionContent, { readonly emoji: string; readonly name: string }>>

const descriptionIdOf = (pullRequest: Parameters<typeof reactorPanelSubjectKey>[0], subjectId: string | null, content: ReactionContent): string =>
  `pr-reactor-names-${reactorPanelSubjectKey(pullRequest, subjectId).replaceAll(/[^a-zA-Z0-9_-]/gu, '-')}-${content}`

const namesTextOf = (reading: ReactorReading | null, content: ReactionContent): string | null => {
  if (reading === null || reading._tag !== 'Found') {
    return null
  }
  const reaction = reading.reactions.find(each => each.content === content)
  return reaction === undefined ? null : reactorNamesTextOf(reaction)
}

const bubbleTextOf = (reading: ReactorReading | null, content: ReactionContent): string => {
  if (reading === null || reading._tag === 'Reading') {
    return 'Reading who reacted…'
  }
  if (reading._tag === 'Failed') {
    return 'Could not read who reacted.'
  }
  const reaction = reading.reactions.find(each => each.content === content)
  return reaction === undefined ? 'someone' : reactorNamesTextOf(reaction)
}

export interface ReactorRect {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

export interface ReactorVisibleArea extends ReactorRect {
  readonly width: number
  readonly height: number
}

export const reactorVisibleAreaOf = (
  viewport: { readonly width: number; readonly height: number },
  container: ReactorRect | null,
  header: ReactorRect | null,
): ReactorVisibleArea => {
  const left = Math.max(0, container?.left ?? 0)
  const right = Math.min(viewport.width, container?.right ?? viewport.width)
  const bottom = Math.min(viewport.height, container?.bottom ?? viewport.height)
  const top = Math.min(Math.max(0, container?.top ?? 0, header?.bottom ?? 0), bottom)
  return { left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) }
}

export const reactorAnchorVisibleIn = (anchor: ReactorRect, area: ReactorRect): boolean =>
  anchor.bottom > area.top && anchor.top < area.bottom && anchor.right > area.left && anchor.left < area.right

const scrollContainerOf = (node: HTMLElement): HTMLElement | null => {
  let parent = node.parentElement
  while (parent !== null) {
    const overflowY = globalThis.getComputedStyle?.(parent).overflowY
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
      return parent
    }
    parent = parent.parentElement
  }
  return null
}

const panelHeaderOf = (node: HTMLElement): HTMLElement | null =>
  node.closest<HTMLElement>('[data-pr-cockpit="pull-request"]')?.querySelector<HTMLElement>('[data-panel-header]') ?? null

const canHover = (): boolean => globalThis.matchMedia?.('(hover: none)').matches !== true

const showReactorPopover = (node: HTMLElement): void => {
  if (typeof node.showPopover !== 'function' || !node.isConnected) {
    return
  }
  if (!node.hasAttribute('popover')) {
    node.setAttribute('popover', 'manual')
  }
  if (!node.matches(':popover-open')) {
    node.showPopover()
  }
}

const hideReactorPopover = (node: HTMLElement): void => {
  if (typeof node.hidePopover === 'function' && node.isConnected && node.matches(':popover-open')) {
    node.hidePopover()
  }
}

export const PlaceReactorBubble = Mount.make('PlaceReactorBubble', { args: {} }, (node: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const anchor = node.closest<HTMLElement>('[data-pr-reactor-anchor]') ?? node.parentElement
      const doc = globalThis.document
      const scrollContainer = scrollContainerOf(node)
      const header = panelHeaderOf(node)
      const place = () => {
        if (anchor === null) {
          return
        }
        const viewportWidth = globalThis.innerWidth ?? doc?.documentElement?.clientWidth ?? 1024
        const viewportHeight = globalThis.innerHeight ?? doc?.documentElement?.clientHeight ?? 768
        const area = reactorVisibleAreaOf(
          { width: viewportWidth, height: viewportHeight },
          scrollContainer?.getBoundingClientRect() ?? null,
          header?.getBoundingClientRect() ?? null,
        )
        const anchorBox = anchor.getBoundingClientRect()
        if (!reactorAnchorVisibleIn(anchorBox, area)) {
          hideReactorPopover(node)
          return
        }
        showReactorPopover(node)
        const bubbleBox = node.getBoundingClientRect()
        const margin = 8
        const gap = 6
        const left = Math.min(Math.max(area.left + margin, anchorBox.left), Math.max(area.left + margin, area.right - bubbleBox.width - margin))
        const below = anchorBox.bottom + gap
        const top = below + bubbleBox.height <= area.bottom - margin ? below : Math.max(area.top + margin, anchorBox.top - gap - bubbleBox.height)
        node.style.left = `${left}px`
        node.style.top = `${top}px`
      }
      place()
      const win = globalThis.window
      win?.addEventListener('resize', place)
      doc?.addEventListener('scroll', place, { capture: true, passive: true })
      const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place)
      resizeObserver?.observe(node)
      if (anchor !== null) {
        resizeObserver?.observe(anchor)
      }
      if (scrollContainer !== null) {
        resizeObserver?.observe(scrollContainer)
      }
      if (header !== null) {
        resizeObserver?.observe(header)
      }
      return () => {
        win?.removeEventListener('resize', place)
        doc?.removeEventListener('scroll', place, true)
        resizeObserver?.disconnect()
        hideReactorPopover(node)
      }
    }),
    cleanup => Effect.sync(cleanup),
  ).pipe(Effect.as(Component.noop)),
)

const ReactionBubble = (
  h: ReviewH,
  options: {
    readonly pullRequest: ReviewContext['pullRequest']
    readonly subjectId: string | null
    readonly content: ReactionContent
    readonly reading: ReactorReading | null
  },
) => {
  const { pullRequest, subjectId, content, reading } = options
  return h.div
    .key('bubble')
    .class(styles.bubble)
    .attr('role', 'tooltip')
    .attr('data-pr-reactor-bubble', 'reaction')
    .attr('data-pr-reactor-bubble-key', reactorBubbleKey(pullRequest, { _tag: 'Reaction', subjectId, content }))
    .attr('data-pr-reactor-subject', reactorSubjectKey(subjectId))
    .attr('data-pr-reactor-content', content)
    .style({ pointerEvents: 'none' })
    .onMount(PlaceReactorBubble({}))
    .children(h.p.class(styles.bubbleText).children(bubbleTextOf(reading, content)))
}

const ListBubble = (
  h: ReviewH,
  options: {
    readonly pullRequest: ReviewContext['pullRequest']
    readonly subjectId: string | null
    readonly signature: string
    readonly reading: ReactorReading | null
  },
) => {
  const { pullRequest, subjectId, signature, reading } = options
  const subjectKey = reactorSubjectKey(subjectId)
  const lines =
    reading?._tag === 'Found'
      ? reading.reactions.map(reaction => {
          const { emoji, name } = reactionFaces[reaction.content]
          return h.li
            .key(reaction.content)
            .class(styles.listLine)
            .attr('data-pr-reactor-line', reaction.content)
            .children(h.span.attr('aria-hidden', 'true').children(emoji), h.span.children(`${name}: ${reactorNamesTextOf(reaction)}`))
        })
      : null
  return h.div
    .key('list')
    .class(styles.bubble)
    .attr('role', 'dialog')
    .attr('aria-label', 'Who reacted')
    .attr('data-pr-reactor-bubble', 'list')
    .attr('data-pr-reactor-bubble-key', reactorBubbleKey(pullRequest, { _tag: 'List', subjectId }))
    .attr('data-pr-reactor-subject', subjectKey)
    .onMount(PlaceReactorBubble({}))
    .children(
      lines !== null
        ? h.ul.class(styles.list).attr('aria-label', 'Who reacted').children(lines)
        : reading?._tag === 'Failed'
          ? [
              h.p.class(styles.bubbleText).children('Could not read who reacted.'),
              h.button
                .attr('type', 'button')
                .class(`${buttonClasses.ghostXs} ${phoneTargets}`)
                .attr('data-pr-reactors-retry', subjectKey)
                .on('click', gotReactorMessage(ReactorMessage.Retried({ subjectId, signature })))
                .children('Try again'),
            ]
          : h.p.class(styles.bubbleText).children('Reading who reacted…'),
    )
}

export const ReactButton = (
  h: ReviewH,
  options: { readonly subjectId: string | null; readonly reactions: ReadonlyArray<Reaction>; readonly context: ReviewContext },
) => {
  const { subjectId, context } = options
  const { review } = context
  const key = reactionTaskKey(subjectId)
  const running = isTaskRunning(taskOf(review, key))
  const open = review.reactionPicker === key
  return h.button
    .key('react')
    .attr('type', 'button')
    .class(buttonClasses.ghostXs)
    .attr('aria-expanded', String(open))
    .disabled(running)
    .on('click', reviewing(ReviewMessage.ToggledReactionPicker({ subjectId, open: !open })))
    .children('React')
}

const ReactorControl = (
  h: ReviewH,
  options: {
    readonly subjectId: string | null
    readonly reaction: Reaction
    readonly signature: string
    readonly disabled: boolean
    readonly context: ReviewContext
  },
) => {
  const { subjectId, reaction, signature, disabled, context } = options
  const { content, count, viewerHasReacted } = reaction
  const { emoji, name } = reactionFaces[content]
  const label = `${name}, ${count}`
  const reading = readingOf(context.reactors, subjectId, signature)
  const namesText = namesTextOf(reading, content)
  const descriptionId = descriptionIdOf(context.pullRequest, subjectId, content)
  const bubbleOpen = isReactionBubbleOpen(context.reactors, subjectId, content)
  const control = context.permissions.comment
    ? h.button
        .attr('type', 'button')
        .class(styles.reaction)
        .attr('aria-label', label)
        .attr('aria-pressed', String(viewerHasReacted))
        .attr('aria-describedby', namesText === null ? undefined : descriptionId)
        .disabled(disabled)
        .on('click', reviewing(ReviewMessage.PickedReaction({ subjectId, content, reacted: !viewerHasReacted })))
        .on('mouseenter', () => (canHover() ? gotReactorMessage(ReactorMessage.HoverStarted({ subjectId, content, signature })) : undefined))
        .on('mouseleave', () => gotReactorMessage(ReactorMessage.HoverLeft({ subjectId, content, signature })))
        .on('focus', ({ focusVisible }) => (focusVisible ? gotReactorMessage(ReactorMessage.Focused({ subjectId, content, signature })) : undefined))
        .on('blur', () => gotReactorMessage(ReactorMessage.Blurred({ subjectId, content, signature })))
        .children(`${emoji} ${count}`)
    : h.span
        .class(styles.reaction)
        .attr('role', 'img')
        .attr('tabindex', '0')
        .attr('aria-label', label)
        .attr('aria-describedby', namesText === null ? undefined : descriptionId)
        .on('mouseenter', () => (canHover() ? gotReactorMessage(ReactorMessage.HoverStarted({ subjectId, content, signature })) : undefined))
        .on('mouseleave', () => gotReactorMessage(ReactorMessage.HoverLeft({ subjectId, content, signature })))
        .on('focus', ({ focusVisible }) => (focusVisible ? gotReactorMessage(ReactorMessage.Focused({ subjectId, content, signature })) : undefined))
        .on('blur', () => gotReactorMessage(ReactorMessage.Blurred({ subjectId, content, signature })))
        .children(`${emoji} ${count}`)
  return h.span
    .key(content)
    .class(styles.anchor)
    .attr('data-pr-reactor-anchor', '')
    .children(
      control,
      namesText !== null && h.span.class(styles.srOnly).attr('id', descriptionId).attr('data-pr-reactor-description', content).children(namesText),
      bubbleOpen && ReactionBubble(h, { pullRequest: context.pullRequest, subjectId, content, reading }),
    )
}

const WhoReacted = (h: ReviewH, options: { readonly subjectId: string | null; readonly signature: string; readonly context: ReviewContext }) => {
  const { subjectId, signature, context } = options
  const open = isListOpen(context.reactors, subjectId)
  const reading = readingOf(context.reactors, subjectId, signature)
  return h.span
    .key('who-reacted')
    .class(styles.whoWrap)
    .attr('data-pr-reactor-anchor', '')
    .children(
      h.button
        .attr('type', 'button')
        .class(`${buttonClasses.ghostXs} ${styles.whoButton}`)
        .attr('aria-expanded', String(open))
        .attr('data-pr-reactors-toggle', reactorPanelSubjectKey(context.pullRequest, subjectId))
        .on('click', gotReactorMessage(ReactorMessage.ToggledList({ subjectId, signature })))
        .children('Who reacted'),
      open && ListBubble(h, { pullRequest: context.pullRequest, subjectId, signature, reading }),
    )
}

export const ReactorRow = (
  h: ReviewH,
  options: {
    readonly subjectId: string | null
    readonly reactions: ReadonlyArray<Reaction>
    readonly context: ReviewContext
    readonly includeReact?: boolean
  },
) => {
  const { subjectId, reactions, context, includeReact = false } = options
  const { review, permissions } = context
  const key = reactionTaskKey(subjectId)
  const task = taskOf(review, key)
  const open = review.reactionPicker === key
  const signature = reactionSignatureOf(reactions)
  const missing = ReactionContent.literals.filter(content => !reactions.some(reaction => reaction.content === content && reaction.viewerHasReacted))
  return h.div
    .class(styles.reactions)
    .attr('role', 'group')
    .attr('aria-label', subjectId === null ? 'Reactions to the description' : 'Reactions')
    .attr('data-pr-reactions', subjectId ?? 'description')
    .children(
      reactions.map(reaction =>
        ReactorControl(h, {
          subjectId,
          reaction,
          signature,
          disabled: isTaskRunning(task),
          context,
        }),
      ),
      includeReact && permissions.comment && ReactButton(h, { subjectId, reactions, context }),
      open &&
        permissions.comment &&
        missing.map(content =>
          h.button
            .key(`add-${content}`)
            .attr('type', 'button')
            .class(styles.reaction)
            .attr('aria-label', `React with ${reactionFaces[content].name.toLowerCase()}`)
            .on('click', reviewing(ReviewMessage.PickedReaction({ subjectId, content, reacted: true })))
            .children(reactionFaces[content].emoji),
        ),
      reactions.length > 0 && WhoReacted(h, { subjectId, signature, context }),
      TaskProblem(h, task),
    )
}
