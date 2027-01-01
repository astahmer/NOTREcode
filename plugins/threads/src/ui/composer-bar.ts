import type { Html } from '@effect/ui/html'
import { classes, phoneTargets, srOnly } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { scopedId } from '@notrecode/web-plugin/id-scope'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { viewer } from '@notrecode/web-plugin/viewer'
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
  phone: { width: 'tap', height: 'tap' },
  touch: { width: 'tap', height: 'tap' },
  // Under these phone settings Send and Stop draw a 36 px square centred in their 44 px target; the ::after keeps the
  // whole 44 px as the hit area and the states keep the tone's own colours.
  ':is([data-phone-header="project"], [data-phone-header="crumb"], [data-new-page-choosers]) &': {
    '&:is([id^="send"], [id^="interrupt"])': {
      position: 'relative',
      minWidth: '36px',
      minHeight: '36px',
      width: '36px',
      height: '36px',
      margin: 0.5,
      borderRadius: 'md',
      '&::after': { content: '""', position: 'absolute', inset: '-4px' },
    },
  },
  // `threads.phoneHeader: crumb` (t3code's phone): the 36 px seat stays round, as t3code's send is.
  '[data-phone-header="crumb"] &': { '&:is([id^="send"], [id^="interrupt"])[id]': { borderRadius: 'full' } },
} as const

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
    // A phone, a touch screen and a narrow pane keep the round arrow (the row has no room for the word), 44 px where a finger
    // presses it; the label stays for screen readers.
    phone: { width: 'tap', paddingInline: 0 },
    touch: { width: 'tap', paddingInline: 0, composerCramped: { width: 'tap' }, composerPaneCramped: { width: 'tap' } },
    composerCramped: { width: '32px', paddingInline: 0 },
    composerPaneCramped: { width: '32px', paddingInline: 0 },
  }),
  sendWord: css.class({
    phone: { display: 'none' },
    touch: { display: 'none' },
    composerCramped: { display: 'none' },
    composerPaneCramped: { display: 'none' },
  }),
  // As wide as the row under it and with its inset, so both measure the same width.
  noteSeat: css.class({ containerType: 'inline-size', paddingInline: 1 }),
  note: css.class({ margin: 0, paddingInline: 0.5, paddingBottom: 0.5, color: 'fg-muted', fontSize: 'sm' }),
  // A desk reads the word on the button itself, down to the width that takes the word off it (`composerCramped`, in plan mode
  // `composerPaneCramped`).
  noteFolded: css.class({
    display: 'none',
    phone: { display: 'block' },
    touch: { display: 'block' },
    '@container (inline-size < 29rem)': { display: 'block' },
    '@container (inline-size < 36rem)': { '[data-part="composer-card"]:has([data-part="composer-bar"] [data-mode="plan"]) &': { display: 'block' } },
  }),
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
  /** What a double click ends with, where its second click alone would undo the first. */
  readonly twice?: ThreadViewMessage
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
    .class(classes(spec.tone, spec.words !== undefined && styles.sendWords, phoneTargets))
    .disabled(spec.disabled)
    .on('click', spec.message === null ? noClick : wrap(spec.message))
    .on('dblclick', spec.twice === undefined ? noClick : wrap(spec.twice))
    .children(
      h.span.class(spec.icon).attr('aria-hidden', 'true'),
      spec.words === undefined ? h.span.class(srOnly).children(spec.label) : h.span.attr('aria-hidden', 'true').class(styles.sendWord).children(spec.words),
    )

/** Enter puts the message in the queue: by `web.busyEnter`, or because the turn has no id yet, so nothing can be steered. */
const enterQueues = (model: ThreadViewModel) => model.busyEnter === 'queue' || model.runId === ''

/**
 * The queue control names who the message waits for (multiplayer M9, Sol's "Queue for Finch"): the agent the page sends
 * to, or the thread's own when it names none (a guest's page), by the name the agent directory gives it, or its id.
 */
const queueLabel = (model: ThreadViewModel) => {
  const target = model.agent.id === '' ? model.threadAgent : model.agent.id
  return `Queue for ${model.agentNames[target] ?? (target === '' ? 'the agent' : target)} (${enterQueues(model) ? 'Enter' : 'Alt+Enter'})`
}

/** Words written while a turn works: Stop, Steer and Queue stand side by side on a phone, and the model chip gives them its name's room. */
const drawsEverySend = (model: ThreadViewModel) => model.busy && !model.answerWait && model.answering === '' && model.draft.trim() !== ''

/** The turn's Stop as the page keeps it: null until it is pressed, `force` once the turn ran on past it. */
const pressedStop = (model: ThreadViewModel) => (model.busy && model.stopping !== null && model.stopping.runId === model.runId ? model.stopping : null)

/**
 * The line above the composer's controls while a turn is asked to stop: the row of a phone or a narrow pane has no room
 * for the button's word, and a finger reads no tooltip. Once Force stop is offered it says, on every width, what a press ends and what it
 * leaves: the background commands by name (`agent.backgroundCommands`), or that there may be some until those are read. A guest may not force a stop, so their line says who can.
 */
const stopNote = <M>(h: Html.H<M>, model: ThreadViewModel) => {
  const pressed = pressedStop(model)
  if (pressed === null) return null
  const { also } = pressed
  const agent = model.agent.id === '' ? model.threadAgent : model.agent.id
  const external = agent !== '' && !model.profiles.includes(agent)
  const line = h.p
    .class(classes(styles.note, !pressed.force && styles.noteFolded))
    .attr('data-part', 'stop-note')
    .attr('role', 'status')
    .children(
      !pressed.force
        ? 'Stopping…'
        : viewer.guest()
          ? 'Still stopping. Ask the thread’s owner to force it.'
          : `${external ? 'The command is still running. ' : ''}Force stop ends this turn${also === null ? " and the thread's background commands." : `. ${also}`.trimEnd()}`,
    )
  return h.div.class(styles.noteSeat).children(line)
}

/**
 * One seat at the row's end, whatever the run is doing: Send while idle, Stop on a busy empty draft, Steer once a busy
 * draft holds text, with Stop and the other way to send beside it. The seat never moves, so the hand that pressed Send finds Stop in
 * the same place.
 */
const send = <M>(h: Html.H<M>, model: ThreadViewModel, wrap: (message: ThreadViewMessage) => M) => {
  const empty = model.draft.trim() === ''
  const noRun = model.runId === ''
  // A thread the server has not made yet knows no turn: nothing runs to stop, and the next message waits for the first one.
  const noTurn = noRun && model.threadId === ''
  const preparing = model.preparing > 0
  // A press waits for the read it caught up with: the seat names what it is waiting for, and sends when it is ready.
  const spoken = (label: string) => (preparing ? 'Preparing your files…' : label)
  // A turn still running past its Stop (it never reached a step boundary) gets Force stop in the same place, but for a guest.
  const pressed = pressedStop(model)
  const forced = pressed?.force === true && !viewer.guest()
  const stopping = pressed !== null && !forced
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
          // Pressed before the turn has its id, the press is kept until it has one.
          disabled: false,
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
  if (!model.busy) {
    // A machine is being started for this thread: a press waits for it, and a second one on this button takes it back.
    const waits = ThreadViewPart.startRuns(model) && model.held !== ''
    const name = model.starting?.name ?? ''
    const failed = model.starting !== null && !ThreadViewPart.startRuns(model)
    return [
      seat({
        id: 'send',
        label: waits
          ? `Sends when ${name} is ready. Press to take it back`
          : failed
            ? `Not sent: NOTREcode did not start on ${name}`
            : spoken(model.answering === '' ? 'Send' : `Answer ${model.answering}`),
        busy: preparing,
        icon: waits ? iconMasks.clock : iconMasks.send,
        tone: styles.send,
        disabled: failed || (empty && model.pending.length === 0 && !ThreadViewPart.sendsAlone(model)),
        // The form's own submit: the composer decides whether it answers.
        message: waits ? ThreadViewMessage.Unheld() : model.answering === '' ? ThreadViewMessage.Submitted({}) : null,
        // The second click of a double click on Send is not a wish to take it back: the message waits.
        ...(ThreadViewPart.startRuns(model) ? { twice: ThreadViewMessage.Submitted({}) } : {}),
      }),
    ]
  }
  // The seat does what Enter does: DSH's queue icon by default, the steer arrow when Enter steers.
  const queues = enterQueues(model)
  const queue: ButtonSpec = {
    id: queues ? 'send' : 'queue',
    label: spoken(queueLabel(model)),
    busy: preparing,
    icon: iconMasks.queue,
    tone: queues ? styles.send : styles.alternative,
    disabled: false,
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
        disabled: empty && model.pending.length === 0,
        message: null,
      }),
    ]
  }
  if (!drawsEverySend(model)) return noTurn ? [seat({ ...queue, disabled: empty && model.pending.length === 0 })] : [seat(stop)]
  const steer: ButtonSpec = {
    id: queues ? 'steer' : 'send',
    label: spoken(noRun ? 'Steer now, once the turn has started' : `Steer now (${queues ? (model.modifierHeld ? '⌘/Ctrl+Enter' : 'Alt+Enter') : 'Enter'})`),
    busy: preparing,
    icon: iconMasks.steer,
    tone: queues ? styles.alternative : styles.send,
    disabled: noRun,
    message: ThreadViewMessage.SubmittedNow(),
  }
  // Holding Cmd/Ctrl over a queueing seat previews the steer it sends, and releasing it restores Queue. With no turn to
  // steer yet, that press queues too.
  const sends = seat(queues && model.modifierHeld && !noRun ? { ...steer, id: 'send', tone: styles.send } : queues ? queue : steer)
  // A turn that is stopping takes no steer: its word has the room of the other ways to send.
  if (stopping) return [iconButton(h, stop, wrap), sends]
  // With no turn to stop, the queue is the only other way to send: no Stop beside the draft.
  if (noTurn) return [iconButton(h, queues ? steer : queue, wrap), sends]
  return [iconButton(h, besideDraft, wrap), iconButton(h, queues ? steer : queue, wrap), sends]
}

export const ComposerBar = { drawsEverySend, send, stopNote, queueLabel }
