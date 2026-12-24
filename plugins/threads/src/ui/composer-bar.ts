import type { Html } from '@effect/ui/html'
import { classes, phoneTargets, srOnly } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { scopedId } from '@notrecode/web-plugin/id-scope'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { ThreadViewMessage, type ThreadViewModel, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'

/**
 * The composer card's own control: the send seat at the row's end (the `+` menu is `@notrecode/agent-loop/web/thread-context`). Each is a binding to
 * a thread view message the page's commands send too (`page.composer.pickfiles`, `page.composer.send`,
 * `page.composer.sendnow`, `page.agentloop.interrupt`), drawn from the thread view's Model, so the row holds no state.
 */

/** One round 32 px control (44 on a phone or touch), its own box: no shared button class decides its radius. */
const roundBase = {
  display: 'inline-flex',
  flex: 'none',
  alignItems: 'center',
  justifyContent: 'center',
  boxSizing: 'border-box',
  width: '32px',
  height: '32px',
  padding: 0,
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: 'transparent',
  borderRadius: 'full',
  backgroundColor: 'transparent',
  color: 'fg-muted',
  cursor: 'pointer',
  transitionProperty: 'background-color, color, border-color, transform',
  transitionDuration: 'fast',
  transitionTimingFunction: 'out',
  _active: { transform: 'scale(0.96)' },
  _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  '&:disabled': { cursor: 'default', transform: 'none' },
  phone: { width: '44px', height: '44px' },
  touch: { width: '44px', height: '44px' },
} as const

/** A control folded into ⋯: laid out at the card's start, unseen, so ⋯ can still press it. Per module: the style extractor folds no imported object. */
const foldedSeat = { display: 'block', position: 'absolute', left: 0, bottom: 0, visibility: 'hidden' } as const

const styles = {
  seat: css.class({ display: 'inline-flex', flex: 'none' }),
  ghost: css.class(roundBase, { borderColor: 'border-strong', color: 'fg', _hover: { backgroundColor: 'bg-hover' }, '&:disabled': { opacity: 0.5 } }),
  // Stop from its press until the turn settles: the same seat, its word folding to the icon on a phone, where the note says it.
  stopping: css.class(roundBase, { borderColor: 'border-strong', cursor: 'default', _active: { transform: 'none' } }),
  // Stop once the turn ran on past it: the same seat in the danger ink, its words folding to the icon on a phone as Answer's do.
  force: css.class(roundBase, { borderColor: 'danger', color: 'danger-ink', _hover: { backgroundColor: 'bg-hover' }, '&:disabled': { opacity: 0.5 } }),
  // The other ways to send while a turn runs: a keyboard has Alt+Enter and Mod+Enter, so only a touch screen (or a
  // phone) draws them beside the seat, as DSH's seat stands alone on a desktop.
  alternative: css.class(roundBase, {
    display: 'none',
    borderColor: 'border-strong',
    color: 'fg',
    _hover: { backgroundColor: 'bg-hover' },
    '&:disabled': { opacity: 0.5 },
    touch: { display: 'inline-flex' },
    phone: { display: 'inline-flex' },
  }),
  // The ways to send that are neither Stop nor the seat: a row as narrow as a phone has no room for them, so they fold into
  // ⋯ (`foldsAs`, read by `composer-more-component.ts`), which presses the hidden button. Stop and the seat never fold.
  foldable: css.class(roundBase, {
    display: 'none',
    borderColor: 'border-strong',
    color: 'fg',
    _hover: { backgroundColor: 'bg-hover' },
    '&:disabled': { opacity: 0.5 },
    touch: { display: 'inline-flex', paneCompact: foldedSeat },
    phoneLayout: foldedSeat,
  }),
  send: css.class(roundBase, {
    backgroundColor: 'fg',
    color: 'bg',
    _hover: { backgroundColor: 'fg-muted' },
    '&:disabled': { backgroundColor: 'bg-active', color: 'fg-subtle' },
  }),
  // The seat that answers a question says so in words beside its arrow (Slack's "Reply" button, GitHub's "Submit review").
  sendWords: css.class({
    width: 'auto',
    gap: 0.5,
    paddingInline: 1.5,
    fontSize: 'sm',
    fontWeight: 'medium',
    // A phone or a touch screen keeps the round 44 px arrow (the composer row has no room for the word); the label stays for screen readers.
    phone: { width: '44px', paddingInline: 0 },
    touch: { width: '44px', paddingInline: 0 },
  }),
  sendWord: css.class({ phone: { display: 'none' }, touch: { display: 'none' } }),
  note: css.class({ margin: 0, paddingInline: 1.5, paddingBottom: 0.5, color: 'fg-muted', fontSize: 'sm' }),
  // A desk reads the word on the button itself.
  notePhone: css.class({ display: 'none', phone: { display: 'block' }, touch: { display: 'block' } }),
}

interface ButtonSpec {
  readonly id: string
  readonly label: string
  readonly icon: string
  readonly tone: string
  readonly disabled: boolean
  /** Words drawn beside the icon; without them the label is the tooltip and the reader's name only. */
  readonly words?: string
  /** null submits the composer's form: the composer decides whether the draft answers the waiting question. */
  readonly message: ThreadViewMessage | null
  /** The press is being worked on (files still read, a turn stopping): the button says so, and another press adds nothing. */
  readonly busy?: boolean
  /** How ⋯ draws this button while the row is too narrow for it. */
  readonly foldsAs?: { readonly label: string; readonly icon: 'queue' | 'now' } | undefined
}

/** The form's Send seat: its submit is the click. */
const noClick = () => undefined

const iconButton = <M>(h: Html.H<M>, spec: ButtonSpec, wrap: (message: ThreadViewMessage) => M) =>
  h.button
    .attr('id', scopedId(spec.id))
    .attr('type', spec.message === null ? 'submit' : 'button')
    .attr('form', spec.message === null ? scopedId('composer') : undefined)
    .attr('aria-label', spec.label)
    .attr('aria-busy', spec.busy === true ? 'true' : 'false')
    .attr('data-tip', spec.label)
    .attr('data-folds-as', spec.foldsAs?.label)
    .attr('data-folds-icon', spec.foldsAs?.icon)
    .class(classes(spec.tone, spec.words !== undefined && styles.sendWords, phoneTargets))
    .disabled(spec.disabled)
    .on('click', spec.message === null ? noClick : wrap(spec.message))
    .children(
      h.span.class(spec.icon).attr('aria-hidden', 'true'),
      spec.words === undefined ? h.span.class(srOnly).children(spec.label) : h.span.attr('aria-hidden', 'true').class(styles.sendWord).children(spec.words),
    )

/**
 * The queue control names who the message waits for (multiplayer M9, Sol's "Queue for Finch"): the agent the page sends
 * to, or the thread's own when it names none (a guest's page), by the name the agent directory gives it, or its id.
 */
const queueLabel = (model: ThreadViewModel) => {
  const target = model.agent.id === '' ? model.threadAgent : model.agent.id
  return `Queue for ${model.agentNames[target] ?? (target === '' ? 'the agent' : target)} (${model.busyEnter === 'queue' ? 'Enter' : 'Alt+Enter'})`
}

/** The turn's Stop as the page keeps it: null until it is pressed, `force` once the turn ran on past it. */
const pressedStop = (model: ThreadViewModel) => (model.busy && model.stopping !== null && model.stopping.runId === model.runId ? model.stopping : null)

/**
 * The line above the composer's controls while a turn is asked to stop: a phone's row has no room for the button's word,
 * and no pointer to read a tooltip. Once Force stop is offered it says, on every width, what a press ends and what it
 * leaves. NOTREcode's own loop (its agents are `profiles`) keeps background commands with the server; an external CLI
 * takes the ones it started with it. An agent the page cannot name gets no claim.
 */
const stopNote = <M>(h: Html.H<M>, model: ThreadViewModel) => {
  const pressed = pressedStop(model)
  if (pressed === null) return null
  const agent = model.agent.id === '' ? model.threadAgent : model.agent.id
  const forced = model.profiles.includes(agent)
    ? 'Force stop ends this turn. Background commands keep running.'
    : agent === ''
      ? 'Force stop ends this turn.'
      : 'The command is still running. Force stop ends this turn and its background commands.'
  return h.p
    .class(classes(styles.note, !pressed.force && styles.notePhone))
    .attr('data-part', 'stop-note')
    .attr('role', 'status')
    .children(pressed.force ? forced : 'Stopping…')
}

/**
 * One seat at the row's end, whatever the run is doing: Send while idle, Stop on a busy empty draft, Steer once a busy
 * draft holds text, with Stop and "send now" beside it. The seat never moves, so the hand that pressed Send finds Stop in
 * the same place.
 */
const send = <M>(h: Html.H<M>, model: ThreadViewModel, wrap: (message: ThreadViewMessage) => M) => {
  const empty = model.draft.trim() === ''
  const noRun = model.runId === ''
  const preparing = model.preparing > 0
  // A press waits for the read it caught up with: the seat names what it is waiting for, and sends when it is ready.
  const spoken = (label: string) => (preparing ? 'Preparing your files…' : label)
  // A turn still running past its Stop (it never reached a step boundary) gets Force stop in the same place.
  const pressed = pressedStop(model)
  const forced = pressed?.force === true
  const stopping = pressed?.force === false
  const stop: ButtonSpec = forced
    ? {
        id: 'interrupt',
        label: 'Force stop',
        words: 'Force stop',
        icon: iconMasks.stop,
        tone: styles.force,
        disabled: noRun,
        message: ThreadViewMessage.ForceStop(),
      }
    : stopping
      ? {
          id: 'interrupt',
          label: 'Stopping…',
          words: 'Stopping…',
          busy: true,
          icon: iconMasks.stop,
          tone: styles.stopping,
          disabled: noRun,
          message: ThreadViewMessage.Interrupt(),
        }
      : {
          id: 'interrupt',
          // A turn in line has not started: stopping it takes it out of the line, and it never runs.
          label: model.place === null ? 'Stop' : 'Leave the line',
          icon: iconMasks.stop,
          tone: styles.ghost,
          disabled: noRun,
          message: ThreadViewMessage.Interrupt(),
        }
  // Beside a draft a desk leaves Stop to the keyboard; once pressed, what it does stays in sight.
  const besideDraft = pressed === null ? { ...stop, tone: styles.alternative } : stop
  // The one right seat (W10): a real box whose right edge never moves, holding the control the draft asks for now.
  const seat = (spec: ButtonSpec) =>
    h.span
      .class(styles.seat)
      .attr('data-part', 'composer-seat')
      .children(iconButton(h, spec, wrap))
  if (!model.busy)
    return [
      seat({
        id: 'send',
        label: spoken(model.answering === '' ? 'Send' : `Answer ${model.answering}`),
        busy: preparing,
        icon: iconMasks.send,
        tone: styles.send,
        disabled: empty && model.pending.length === 0 && !ThreadViewPart.sendsAlone(model),
        // The form's own submit: the composer decides whether it answers.
        message: model.answering === '' ? ThreadViewMessage.Submitted({}) : null,
      }),
    ]
  // The seat does what Enter does (`web.busyEnter`): DSH's queue icon by default, the steer arrow when Enter steers.
  const queues = model.busyEnter === 'queue'
  const queue: ButtonSpec = {
    id: queues ? 'send' : 'queue',
    label: spoken(queueLabel(model)),
    foldsAs: queues ? undefined : { label: 'Queue this message', icon: 'queue' },
    busy: preparing,
    icon: iconMasks.queue,
    tone: queues ? styles.send : styles.foldable,
    disabled: model.threadId === '',
    message: ThreadViewMessage.SubmittedQueue(),
  }
  // A turn parked on its own question does no work: nothing to stop or steer, so the seat keeps the send arrow. Under the
  // Answering chip it answers (Slack's reply-in-place); with the chip closed a message waits for after the answer, still
  // behind the send arrow, since nothing runs to queue behind. A turn that works while a docked question waits (a
  // subagent's) keeps its Stop beside that seat.
  if (model.answerWait || model.answering !== '') {
    const answers = { ...queue, label: model.answering === '' ? 'Send after the answer' : `Answer ${model.answering}` }
    return [
      ...(model.answerWait ? [] : [iconButton(h, besideDraft, wrap)]),
      seat({
        ...answers,
        id: 'send',
        icon: iconMasks.send,
        tone: styles.send,
        disabled: queue.disabled || (empty && model.pending.length === 0),
        message: null,
      }),
    ]
  }
  if (empty) return [seat(stop)]
  const steer: ButtonSpec = {
    id: queues ? 'steer' : 'send',
    label: spoken(`Steer now (${queues ? (model.modifierHeld ? '⌘/Ctrl+Enter' : 'Alt+Enter') : 'Enter'})`),
    busy: preparing,
    icon: iconMasks.steer,
    tone: queues ? styles.foldable : styles.send,
    disabled: noRun,
    message: ThreadViewMessage.SubmittedNow(),
  }
  // Holding Cmd/Ctrl over a queueing seat previews the steer it sends, and releasing it restores Queue.
  const sends = seat(queues && model.modifierHeld ? { ...steer, id: 'send', tone: styles.send } : queues ? queue : steer)
  // A turn that is stopping takes no steer: its word has the room of the other ways to send.
  if (stopping) return [iconButton(h, stop, wrap), sends]
  return [
    iconButton(h, besideDraft, wrap),
    iconButton(
      h,
      {
        id: 'steer-now',
        label: spoken('Interrupt and send now (⌘/Ctrl+Enter)'),
        busy: preparing,
        // Steer sends the same message today, so a folded row's ⋯ offers the pair once, under the name of what it does. A
        // seat that steers is that press already.
        foldsAs: queues ? { label: 'Interrupt and send now', icon: 'now' } : undefined,
        icon: iconMasks.now,
        tone: styles.foldable,
        disabled: noRun,
        message: ThreadViewMessage.SubmittedNow(),
      },
      wrap,
    ),
    iconButton(h, queues ? steer : queue, wrap),
    sends,
  ]
}

export const ComposerBar = { send, stopNote, queueLabel }
