import { Command, Subscription, UiSchema } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { HeldRun, PendingApproval, PendingWait, RunEvent, runsApprove, runsGet, runsReject, runsRetry, runsSignal, runsWatch } from '../follow-contracts.ts'
import { Effect, Layer, Match, Option, Queue, Schema, Stream } from 'effect'
import { pageCode, pagePart } from '@notrecode/web-plugin/page-part'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { explainError } from '@notrecode/web-plugin/errors'
import { scopedId } from '@notrecode/web-plugin/id-scope'
import { Intent, KernelClient } from '@notrecode/web-plugin/client'
import { sameSlotPlace, SlotPlace } from '../slot-place.ts'
import type { RunControlEvents } from './run-control-component.ts'
import { composerRequest } from '@notrecode/web-plugin/composer-requests'
import { Decided, type RunControlCall, runControlChannels, RunControlFacts, WaitingQuestion } from '@notrecode/web-plugin/run-control'
import { pageCommandId } from '@notrecode/web-plugin/palette-command'
import { pageApprovalViews } from '@notrecode/web-plugin/approval-views'

/** Loaded with the first panel that draws it, as the islands were: the page's entry carries none of them. */
const RunControl = pagePart('RunControl', () => import('./run-control-component.ts').then(module => module.RunControl))

/**
 * The run control as a part of the Effect UI shell (`plans/30-effect-ui.md` §6): the run's state and the
 * approval it waits on, from `runs.watch`, and the answer the card reports. The page's commands and the ui-control
 * snapshot read this Model, so it stays in the shell's composed Model; the card itself is `run-control-component.ts`.
 */
export const RunControlModel = Schema.Struct({
  runId: Schema.String,
  state: Schema.String,
  reason: Schema.String,
  /** A queued turn's place in the line for a slot; null once it runs, or while it waits for something else. */
  place: Schema.NullOr(SlotPlace),
  pendingApproval: Schema.NullOr(PendingApproval),
  /** The explained wait the run rests in (a rate limit's countdown, a parked retry): the card draws its line, Retry now and Stop. */
  pendingWait: Schema.NullOr(PendingWait),
  /** The run is held back for its project's settings (`RunSummary.held`): it does no work, and the card says what it waits for. */
  held: Schema.NullOr(HeldRun),
  /** The held run's command was copied. */
  copied: Schema.Boolean,
  /** An answer is on its way: both buttons wait for it. */
  answering: Schema.Boolean,
  /** The approval a lost race answered: the winning kind and the name it resolved to, until the run says something new. */
  decided: Decided,
  /** What a failed answer said, in the page's words (`explainError`). */
  error: Schema.String,
  /** The wire tag behind `error`, drawn as `data-error-tag`; empty when nothing failed. */
  errorTag: Schema.String,
  /** The open question the run waits on (`ApprovalView.question`), read once per wait; null otherwise. */
  question: Schema.NullOr(WaitingQuestion),
  /** The wait whose question was asked for: each question wait is read once, whichever of its event or its views came last. */
  questionReadFor: Schema.String,
  /** The moving notes of the change the run waits on, as they read when this page got the wait (`ProposedChange.notesNow`). */
  changeNotes: Schema.NullOr(Schema.Array(Schema.String)),
  /**
   * The question wait this page answered: the run still rests on it until its driver hears the answer, but the header,
   * the composer, the tab and the context column stop asking at once.
   */
  answeredWait: Schema.String,
  /** What this page answered that wait with ("Concise"), for the record the transcript keeps once the run moves on. */
  answeredWith: Schema.String,
})
export type RunControlModel = typeof RunControlModel.Type

// The thread panel supplies uploaded parts. The question operation validates them.
const AnswerFiles = Schema.optionalKey(Schema.Array(Schema.Record(Schema.String, Schema.Json)))
export const RunControlMessage = UiSchema.TaggedEnum({
  ReceivedRunEvent: { event: RunEvent },
  /** What a queued run waits for, read again while it waits: its place in the line for a run slot moves without an event. */
  ReadQueued: { runId: Schema.String, reason: Schema.String, place: Schema.NullOr(SlotPlace) },
  Approve: {},
  /** "Allow for this thread": approves and lets the same tool run unasked in this thread's later turns (D49). */
  ApproveForThread: {},
  /** `reason`: the person's words for the agent (`''`: none typed, the page's own line goes). */
  Reject: { reason: Schema.String },
  /** Retry on the failed run's line, or `page.run.retry`: `runs.retry` runs the turn again from its journal. */
  Retry: {},
  /** `approval`: the wait this answer was for; the reply can arrive after the run's stream already moved on. */
  Answered: { approval: Schema.String, state: Schema.String, decided: Decided },
  /** `participants.resolve` named the participant who answered: the receipt reads the name, not the id. */
  NamedDecider: { by: Schema.String, name: Schema.String },
  /** `runs.retry` answered: the run is live again, so the failure line goes and the thread works. */
  Retried: { runId: Schema.String, state: Schema.String },
  /** Retry now on a waiting run's line, or `page.run.resume`: ends the wait at once (`runs.signal` on the wait's event). */
  RetryNow: {},
  /** Copy command on a held run's card: the command that runs it with its project's settings. */
  CopyHeld: {},
  CopiedHeld: {},
  /** Trust project on a held run's card: asks the person in the page dialog, then grants (`trust.grant`). */
  TrustHeld: {},
  /** Stop on a waiting or held run's line: the run is cancelled (`agent.interrupt`), as the composer's Stop does. */
  Stop: {},
  /**
   * An answer the waiting tool declares (`ApprovalView`): a page command opens what it names, an operation (Skip's
   * `runs.approve`) is sent and the run's own events move the card.
   */
  RanDeclared: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
  /** The approval views may have changed: a question wait drawn before its plugin's views loaded is read now. */
  ApprovalViewsChanged: {},
  /** `questions.list` answered for the question wait: the question it asked, or null when none matches. */
  ReadQuestion: { approval: Schema.String, question: Schema.NullOr(WaitingQuestion) },
  /** The query a change names answered its notes as they are now. */
  ReadChangeNotes: { approval: Schema.String, notes: Schema.Array(Schema.String) },
  /** The person answered the question in the card: `questions.answer`, and the run's own events move the card. */
  AnswerQuestion: { attachments: AnswerFiles, selected: Schema.Array(Schema.String), custom: Schema.String, threadId: Schema.String },
  /** The signal or the stop was delivered; the run's own events move the line. */
  Delivered: {},
  /** `questions.answer` took the answer to the question this wait asked. */
  AnsweredQuestion: { approval: Schema.String, answer: Schema.String },
  Failed: { message: Schema.String, tag: Schema.String },
})
export type RunControlMessage = typeof RunControlMessage.Type

/** The card draws the words and carries the wire tag as data (`errors.ts`): the tag is not part of the sentence. */
const failed = (error: unknown): RunControlMessage => {
  const said = explainError(error)
  return RunControlMessage.Failed({ message: said.text, tag: said.tag })
}

/** What the card's chunk brings for a press or a receipt: it is loaded by the time either can happen. */
const cardCalls = Effect.map(
  pageCode(() => import('./run-control-component.ts')),
  module => module.CardCalls,
)

/** A participant's display name, read with the card's chunk (`card-calls.ts`). */
const nameOf = (client: KernelClient['Service'], participant: string) => cardCalls.pipe(Effect.flatMap(calls => calls.participantName(client, participant)))

/** What `runs.approve` is sent: bound to the request the card showed (M6), and remembered for the thread when asked (D49). */
const approveInput = (answer: { readonly runId: string; readonly approval: string; readonly request: string | null; readonly remember: boolean }) => {
  // The same approval answered twice (two presses, a retry) is one intent: the server records it once.
  const idempotencyKey = Intent.of('approve', answer.runId, answer.approval)
  const bound =
    answer.request === null
      ? { runId: answer.runId, approval: answer.approval, idempotencyKey }
      : { runId: answer.runId, approval: answer.approval, request: answer.request, idempotencyKey }
  return answer.remember ? { ...bound, remember: 'thread' as const } : bound
}

class AnswerApproval extends Command.Service<AnswerApproval>()('AnswerApproval', {
  /** `request`: the digest of the call the card showed (M6), so the approval holds for that call only; `null` binds nothing. */
  args: {
    runId: Schema.String,
    approval: Schema.String,
    approve: Schema.Boolean,
    request: Schema.NullOr(Schema.String),
    /** "Allow for this thread" (D49). */
    remember: Schema.Boolean,
    /** A rejection's words for the agent; `''` sends the page's own line. */
    reason: Schema.String,
  },
  success: RunControlMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ runId, approval, approve, request, remember, reason }) =>
        (approve
          ? client.invoke(runsApprove, approveInput({ runId, approval, request, remember }))
          : client.invoke(runsReject, {
              runId,
              approval,
              reason: reason === '' ? 'rejected in the web UI' : reason,
              idempotencyKey: Intent.of('reject', runId, approval),
            })
        ).pipe(
          Effect.flatMap(result => {
            const decision = result.decision
            return result.recorded || decision === null
              ? Effect.succeed(RunControlMessage.Answered({ approval, state: result.run.state, decided: null }))
              : nameOf(client, decision.by).pipe(
                  Effect.map(name => RunControlMessage.Answered({ approval, state: result.run.state, decided: { kind: decision.kind, name, race: true } })),
                )
          }),
          // The call changed after the card drew it: the words the phone card uses (multiplayer §8.8), not the server's.
          Effect.catchTag('ApprovalChanged', () => Effect.succeed(RunControlMessage.Failed({ message: 'Changed, review again', tag: 'ApprovalChanged' }))),
          Effect.catch(error => Effect.succeed(failed(error))),
        )
    }),
  )
}

/** The name behind the participant a lifecycle event says answered the approval. */
class NameDecider extends Command.Service<NameDecider>()('NameDecider', { args: { by: Schema.String }, success: RunControlMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ by }) => Effect.map(nameOf(client, by), name => RunControlMessage.NamedDecider({ by, name }))
    }),
  )
}

/** Committed steps are kept: only the step that failed runs again, so a retry repeats no tool call. */
class RetryRun extends Command.Service<RetryRun>()('RetryRun', { args: { runId: Schema.String }, success: RunControlMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ runId }) =>
        client.invoke(runsRetry, { runId }).pipe(
          Effect.map(run => RunControlMessage.Retried({ runId, state: run.state })),
          Effect.catch(error => Effect.succeed(failed(error))),
        )
    }),
  )
}

/**
 * A press on a held run's card: its command onto the clipboard, or its project trusted once a person said yes. What it
 * does (`card-calls.ts`) comes with the card's own chunk, which is there before a press: a browser may refuse to copy after
 * a download.
 */
class AnswerHeldRun extends Command.Service<AnswerHeldRun>()('AnswerHeldRun', {
  args: { trust: Schema.Boolean, text: Schema.String },
  success: RunControlMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const dialogs = yield* PageDialog

      return ({ trust, text }) => Effect.flatMap(cardCalls, calls => (trust ? calls.trustHeldProject(client, dialogs, text) : calls.copyHeldCommand(text)))
    }),
  )
}

/**
 * An operation by id whose only news is that it was delivered; the run's own events move the card. A declared answer's
 * (the plugin's data, decoded by that operation on the server), the event that ends a wait at once
 * (`WaitReason.retryNow`, for this run only), and Stop, as the composer's: `agent.interrupt` cancels a parked run at once.
 */
class InvokeOperation extends Command.Service<InvokeOperation>()('InvokeOperation', {
  args: { operation: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
  success: RunControlMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ operation, input }) =>
        client.invokeById(operation, input).pipe(
          Effect.as(RunControlMessage.Delivered()),
          Effect.catch(error => Effect.succeed(failed(error))),
        )
    }),
  )
}

/** A declared answer's page command, run as a palette row runs one (`page.panel.open` on the thread's questions). */
const RunDeclaredPage = Command.make(
  'RunDeclaredPage',
  { args: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) } },
  ({ command, input }) =>
    Effect.sync(() => {
      composerRequest({ _tag: 'RunPage', command: { id: pageCommandId(command.replace(/^page\./u, '')), input } })
      return RunControlMessage.Delivered()
    }),
)

/**
 * The open question a run parked with, among its own thread's, newest first as `questions.list` lists them; null when
 * the questions plugin is off or nothing matches, and the card keeps its declared answers. The reading carries the wait
 * it was made for (`approval`), and is loaded with the first question wait.
 */
class ReadWaitingQuestion extends Command.Service<ReadWaitingQuestion>()('ReadWaitingQuestion', {
  args: { runId: Schema.String, approval: Schema.String, reason: Schema.String, agent: Schema.String },
  success: RunControlMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ runId, approval, reason, agent }) =>
        pageCode(() => import('./waiting-question.ts')).pipe(
          Effect.flatMap(module => module.readWaitingQuestion({ invokeById: client.invokeById, runId, reason, agent })),
          Effect.map(question => RunControlMessage.ReadQuestion({ approval, question })),
        )
    }),
  )
}

const decodeNotes = Schema.decodeUnknownOption(Schema.Struct({ notes: Schema.Array(Schema.String) }))

/**
 * The notes of a change that move while it waits (how many threads it touches), read when a page gets the wait: the card
 * shows today's numbers. A query that is off or refuses leaves the ones the request was made with.
 */
class ReadNotesNow extends Command.Service<ReadNotesNow>()('ReadNotesNow', {
  args: { approval: Schema.String, operationId: Schema.String, input: Schema.Json, asked: Schema.Array(Schema.String) },
  success: RunControlMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ approval, operationId, input, asked }) =>
        client.invokeById(operationId, input, { readOnly: true }).pipe(
          Effect.map(answer => Option.match(decodeNotes(answer), { onNone: () => asked, onSome: ({ notes }) => notes })),
          Effect.catch(() => Effect.succeed(asked)),
          Effect.map(notes => RunControlMessage.ReadChangeNotes({ approval, notes })),
        )
    }),
  )
}

/** The person's answer, through the same `questions.answer` the Questions panel and `notre questions answer` call. */
class AnswerWaitingQuestion extends Command.Service<AnswerWaitingQuestion>()('AnswerWaitingQuestion', {
  args: {
    id: Schema.String,
    approval: Schema.String,
    threadId: Schema.String,
    attachments: AnswerFiles,
    selected: Schema.Array(Schema.String),
    custom: Schema.String,
  },
  success: RunControlMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, approval, threadId, selected, custom, attachments }) =>
        pageCode(() => import('./waiting-question.ts')).pipe(
          Effect.flatMap(module => module.answerWaitingQuestion({ invokeById: client.invokeById, id, threadId, selected, custom, attachments })),
          Effect.map(answer => RunControlMessage.AnsweredQuestion({ approval, answer })),
          Effect.catch(error => Effect.succeed(failed(error))),
        )
    }),
  )
}

/** The run waits on a question it asked (`ApprovalView.question`): every surface says "Needs your answer". */
/** The run rests on a wait whose approval view asks a question, answered or not. */
const parkedOnQuestion = (model: RunControlModel): boolean =>
  model.state === 'waitingApproval' && model.pendingApproval !== null && pageApprovalViews.asksQuestion(model.pendingApproval.request?.tool)

/** The run waits on the person's answer: parked on a question this page has not answered yet. */
const waitsOnAnswer = (model: RunControlModel): boolean => parkedOnQuestion(model) && model.answeredWait !== model.pendingApproval?.key

interface RunControlStep {
  readonly model: RunControlModel
  readonly commands: ReadonlyArray<
    Command.Command<
      RunControlMessage,
      AnswerApproval | RetryRun | NameDecider | InvokeOperation | AnswerHeldRun | ReadWaitingQuestion | ReadNotesNow | AnswerWaitingQuestion
    >
  >
}

const init = (runId: string): RunControlModel => ({
  runId,
  state: '',
  reason: '',
  place: null,
  pendingApproval: null,
  pendingWait: null,
  held: null,
  copied: false,
  answering: false,
  decided: null,
  error: '',
  errorTag: '',
  question: null,
  questionReadFor: '',
  changeNotes: null,
  answeredWait: '',
  answeredWith: '',
})

/** Reads the question the run waits on, once per wait, as soon as both the wait and its declared views are known. */
const readQuestion = (model: RunControlModel): RunControlStep =>
  model.pendingApproval === null || model.questionReadFor === model.pendingApproval.key || !parkedOnQuestion(model)
    ? { model, commands: [] }
    : {
        model: { ...model, questionReadFor: model.pendingApproval.key },
        commands: [
          ReadWaitingQuestion.make({
            runId: model.runId,
            approval: model.pendingApproval.key,
            reason: model.pendingApproval.reason,
            agent: model.pendingApproval.request?.agent ?? '',
          }),
        ],
      }

/** Reads the moving notes of the change a new wait asks for. */
const readNotes = (model: RunControlModel) => {
  const { pendingApproval } = model
  const now = pendingApproval?.request?.change?.notesNow

  return pendingApproval === null || now === undefined ? [] : [ReadNotesNow.make({ approval: pendingApproval.key, ...now })]
}

const answer = (model: RunControlModel, approve: boolean, remember = false, reason = ''): RunControlStep =>
  model.pendingApproval === null || model.answering
    ? { model, commands: [] }
    : {
        model: { ...model, answering: true },
        commands: [
          AnswerApproval.make({
            runId: model.runId,
            approval: model.pendingApproval.key,
            approve,
            request: approve ? (model.pendingApproval.request?.digest ?? null) : null,
            remember: approve && remember,
            reason: approve ? '' : reason,
          }),
        ],
      }

const update = (model: RunControlModel, message: RunControlMessage): RunControlStep => {
  return Match.valueTags(message, {
    ReceivedRunEvent: (message): RunControlStep => {
      const event = message.event.event
      if (event._tag !== 'Lifecycle') return { model, commands: [] }
      const sameWait = event.pendingApproval !== null && event.pendingApproval.key === model.pendingApproval?.key
      const moved = {
        ...model,
        state: event.state,
        reason: event.reason ?? '',
        place: event.state === 'queued' ? model.place : null,
        pendingApproval: event.pendingApproval,
        pendingWait: event.state === 'waiting' ? (event.pendingWait ?? null) : null,
        held: event.held ?? null,
        copied: event.held?.command === model.held?.command && model.copied,
        answering: event.state === 'waiting' || event.state === model.state ? model.answering : false,
        question: sameWait ? model.question : null,
        changeNotes: sameWait ? model.changeNotes : null,
      }
      // A new question wait: read the question it asked once, so the card offers its choices in place.
      const asking = readQuestion(moved)
      const read = { model: asking.model, commands: [...asking.commands, ...(sameWait ? [] : readNotes(moved))] }
      // Everyone's receipt (Slack's "Approved by @x" in place of the buttons): it stays after the turn ends, until
      // another approval waits.
      if (event.answered !== undefined) {
        // A question wait reads as answered or skipped, never "Approved by question": the question surface that settled
        // it (`by: 'question'`) is no person to name.
        const asked = parkedOnQuestion(model)
        const byQuestion = asked && event.answered.by === 'question'
        const kind: 'approve' | 'reject' | 'answer' | 'skip' = !asked || event.answered.kind === 'reject' ? event.answered.kind : byQuestion ? 'answer' : 'skip'
        // The transcript keeps what was asked and what this page answered (GitHub's "approved these changes" record).
        // The run may hear the answer before `questions.answer` returns here: an answer still on its way is this page's too.
        const mine = byQuestion && model.answeredWith !== '' && (model.answering || model.answeredWait === model.pendingApproval?.key)
        const decided = { kind, name: mine ? 'You' : byQuestion ? '' : event.answered.by, race: false }
        const record = {
          question: model.question?.text ?? '',
          asker: model.question?.asker ?? '',
          answer: mine ? model.answeredWith : '',
          at: message.event.at,
        }
        return {
          model: { ...read.model, decided: asked ? { ...decided, ...record } : decided },
          commands: byQuestion ? read.commands : [NameDecider.make({ by: event.answered.by }), ...read.commands],
        }
      }
      return { model: { ...read.model, decided: event.pendingApproval === null ? model.decided : null }, commands: read.commands }
    },
    ReadQueued: ({ place, reason, runId }): RunControlStep => {
      if (model.state !== 'queued' || model.runId !== runId) return { model, commands: [] }
      // The same place read again keeps its object: the timeline's rows compare it by identity.
      const same = model.place !== null && place !== null && sameSlotPlace(model.place, place)
      return { model: { ...model, reason, place: same ? model.place : place }, commands: [] }
    },
    ApprovalViewsChanged: (): RunControlStep => readQuestion(model),
    NamedDecider: (message): RunControlStep =>
      model.decided !== null && model.decided.name === message.by
        ? { model: { ...model, decided: { ...model.decided, name: message.name } }, commands: [] }
        : { model, commands: [] },
    Approve: (): RunControlStep => answer(model, true),
    ApproveForThread: (): RunControlStep => answer(model, true, true),
    Reject: (message): RunControlStep => answer(model, false, false, message.reason),
    Retry: (): RunControlStep =>
      model.state !== 'failed' || model.answering || model.runId === ''
        ? { model, commands: [] }
        : { model: { ...model, answering: true, error: '', errorTag: '' }, commands: [RetryRun.make({ runId: model.runId })] },
    Answered: (message): RunControlStep => {
      // The run asked again before this reply came: the next wait keeps its card and its buttons.
      if (model.pendingApproval !== null && model.pendingApproval.key !== message.approval) return { model, commands: [] }
      const settled = { ...model, answering: false, decided: message.decided ?? model.decided, error: '', errorTag: '' }
      // The stream already took the answered wait away: its state is newer than the reply's.
      return { model: model.pendingApproval === null ? settled : { ...settled, state: message.state, pendingApproval: null }, commands: [] }
    },
    Retried: (message): RunControlStep => ({
      model: { ...model, state: message.state, reason: '', answering: false, decided: null, error: '', errorTag: '' },
      commands: [],
    }),
    RetryNow: (): RunControlStep => {
      const event = model.pendingWait?.reason?.retryNow ?? null
      return event === null || model.answering || model.runId === ''
        ? { model, commands: [] }
        : {
            model: { ...model, answering: true, error: '', errorTag: '' },
            commands: [InvokeOperation.make({ operation: runsSignal.id, input: { runId: model.runId, event } })],
          }
    },
    CopyHeld: (): RunControlStep =>
      model.held === null
        ? { model, commands: [] }
        : { model: { ...model, error: '', errorTag: '' }, commands: [AnswerHeldRun.make({ trust: false, text: model.held.command })] },
    TrustHeld: (): RunControlStep =>
      model.held === null || model.held.project === null || !model.held.untrusted || model.answering
        ? { model, commands: [] }
        : { model: { ...model, answering: true, error: '', errorTag: '' }, commands: [AnswerHeldRun.make({ trust: true, text: model.held.project })] },
    CopiedHeld: (): RunControlStep => ({ model: { ...model, copied: model.held !== null }, commands: [] }),
    Stop: (): RunControlStep =>
      (model.pendingWait === null && model.held === null) || model.answering || model.runId === ''
        ? { model, commands: [] }
        : {
            model: { ...model, answering: true, error: '', errorTag: '' },
            commands: [InvokeOperation.make({ operation: 'agent.interrupt', input: { runId: model.runId } })],
          },
    RanDeclared: (message): RunControlStep => {
      if (model.pendingApproval === null || model.answering) return { model, commands: [] }
      return message.command.startsWith('page.')
        ? { model, commands: [RunDeclaredPage.make({ command: message.command, input: message.input })] }
        : {
            model: { ...model, answering: true, error: '', errorTag: '' },
            commands: [InvokeOperation.make({ operation: message.command, input: message.input })],
          }
    },
    // A read for a wait that already moved on (answered, or the next question) is dropped.
    ReadQuestion: (message): RunControlStep => ({
      model: { ...model, question: model.pendingApproval?.key === message.approval ? message.question : null },
      commands: [],
    }),
    ReadChangeNotes: ({ approval, notes }): RunControlStep => ({
      model: model.pendingApproval?.key === approval ? { ...model, changeNotes: notes } : model,
      commands: [],
    }),
    AnswerQuestion: (message): RunControlStep => {
      if (model.question === null || model.answering) return { model, commands: [] }
      return {
        model: {
          ...model,
          answering: true,
          answeredWith: [...message.selected, message.custom.trim(), ...(message.attachments ?? []).map(file => file['name'] ?? file['uri'])]
            .filter(part => part !== '')
            .join(', '),
          error: '',
          errorTag: '',
        },
        commands: [
          AnswerWaitingQuestion.make({
            id: model.question.id,
            approval: model.pendingApproval?.key ?? '',
            threadId: message.threadId,
            selected: message.selected,
            custom: message.custom,
            ...(message.attachments ? { attachments: message.attachments } : {}),
          }),
        ],
      }
    },
    Delivered: (): RunControlStep => ({ model: { ...model, answering: false }, commands: [] }),
    AnsweredQuestion: (message): RunControlStep => ({
      model: { ...model, answering: false, answeredWait: message.approval, answeredWith: message.answer },
      commands: [],
    }),
    Failed: (message): RunControlStep => ({ model: { ...model, answering: false, error: message.message, errorTag: message.tag }, commands: [] }),
  })
}

/** This tab's stream outlives the shell's Subscription restarts (`StreamOptions.linger`, plans/17 WB5). */
const watchRun = (runId: string): Stream.Stream<RunControlMessage, never, KernelClient> =>
  Stream.unwrap(
    KernelClient.use(client => Effect.succeed(client.stream(runsWatch, { runId }, { linger: { key: 'run-control', duration: '5 seconds' } }))),
  ).pipe(
    Stream.map(event => RunControlMessage.ReceivedRunEvent({ event })),
    Stream.catch(error => Stream.make(failed(error))),
  )

/** Why the queued run waits, at once and then every 3 s. A read that fails keeps the last answer: the run's own stream reports a lost server. */
const queuedReads = (runId: string): Stream.Stream<RunControlMessage, never, KernelClient> =>
  Stream.tick('3 seconds').pipe(
    Stream.mapEffect(() => KernelClient.use(client => client.invoke(runsGet, { runId })).pipe(Effect.option)),
    Stream.filter(Option.isSome),
    Stream.map(({ value }) =>
      RunControlMessage.ReadQueued(
        value.state === 'queued' ? { runId, reason: value.reason ?? '', place: value.place ?? null } : { runId, reason: '', place: null },
      ),
    ),
  )

/** One element on start (the views may have loaded before the subscription did), then one per change. */
const approvalViewChanges: Stream.Stream<RunControlMessage> = Stream.callback<RunControlMessage>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      Queue.offerUnsafe(queue, RunControlMessage.ApprovalViewsChanged())
      return pageApprovalViews.subscribe(() => void Queue.offerUnsafe(queue, RunControlMessage.ApprovalViewsChanged()))
    }),
    stop => Effect.sync(stop),
  ),
)

/** `prefix` keeps two panels' keys apart in one shell instance (a key may appear once per instance). */
const subscriptions = <M>(
  model: RunControlModel,
  wrap: (message: RunControlMessage) => M,
  prefix = '',
): ReadonlyArray<Subscription.Subscription<M, KernelClient>> =>
  model.runId === ''
    ? []
    : [
        Subscription.make(`${prefix}runs`, model.runId, runId => watchRun(runId).pipe(Stream.map(wrap))),
        ...(model.state === 'queued' ? [Subscription.make(`${prefix}queued`, model.runId, runId => queuedReads(runId).pipe(Stream.map(wrap)))] : []),
        // Only while a wait's question is unread: the views a plugin declares can load after the run's event.
        ...(model.pendingApproval === null || model.questionReadFor === model.pendingApproval.key
          ? []
          : [Subscription.make(`${prefix}approval-views`, model.pendingApproval.key, () => approvalViewChanges.pipe(Stream.map(wrap)))]),
      ]

interface RunControlInputs<M> {
  /** The call the run is parked on, read from the thread view; absent until its event arrives. */
  readonly call: RunControlCall | null
  /** The layout's panel id: the card's facts travel on this tab's own channel. */
  readonly panel: string
  /** The person holds the thread's `approve` right; false draws the parked call without its answers. */
  readonly mayDecide: boolean
  /** The thread the run is on: a declared answer's `$threadId`. */
  readonly threadId: string
  /** Why the answer waits for its files, in words; `''` when it can go. */
  readonly answerWaits: string
  readonly wrap: (message: RunControlMessage) => M
}

const answerOf = (event: typeof RunControlEvents.Type, threadId: string): RunControlMessage => {
  return Match.valueTags(event, {
    AnsweredQuestion: (event): RunControlMessage => RunControlMessage.AnswerQuestion({ selected: event.selected, custom: event.custom, threadId }),
    Declared: (event): RunControlMessage => RunControlMessage.RanDeclared({ command: event.command, input: event.input }),
    Approve: (): RunControlMessage => RunControlMessage.Approve(),
    ApproveForThread: (): RunControlMessage => RunControlMessage.ApproveForThread(),
    Reject: (event): RunControlMessage => RunControlMessage.Reject({ reason: event.reason }),
    Retry: (): RunControlMessage => RunControlMessage.Retry(),
    RetryNow: (): RunControlMessage => RunControlMessage.RetryNow(),
    Stop: (): RunControlMessage => RunControlMessage.Stop(),
    CopyHeld: (): RunControlMessage => RunControlMessage.CopyHeld(),
    TrustHeld: (): RunControlMessage => RunControlMessage.TrustHeld(),
  })
}

/** The card's host: this draw's run, published on the tab's channel the card reads (`run-control-facts.ts`). */
const view = <M>(h: Html.H<M>, model: RunControlModel, inputs: RunControlInputs<M>) => {
  runControlChannels.of(inputs.panel).publish(
    Schema.decodeUnknownSync(RunControlFacts)({
      scope: scopedId('').replace(/^--/u, ''),
      state: model.state,
      reason: model.reason,
      pendingApproval: model.pendingApproval,
      pendingWait: model.pendingWait,
      held: model.held,
      copied: model.copied,
      decided: model.decided,
      call: inputs.call,
      answering: model.answering,
      error: model.error,
      mayDecide: inputs.mayDecide,
      runId: model.runId,
      threadId: inputs.threadId,
      asksQuestion: parkedOnQuestion(model),
      question: model.question,
      changeNotes: model.changeNotes,
      answerWaits: inputs.answerWaits,
    }),
  )
  return h.div
    .key(`run-control:${inputs.panel}`)
    .attr('data-run-control-island', '')
    .attr('data-error-tag', model.errorTag)
    .children(
      RunControl(h, {
        key: `run-control:${inputs.panel}`,
        props: { panel: inputs.panel },
        onEmit: event => inputs.wrap(answerOf(event, inputs.threadId)),
      }),
    )
}

/** The run control part: what the shell root calls for each thread panel. */
export class RunControlPart {
  /** What the run control's Command needs: the page's connection. */
  static readonly layer = Layer.mergeAll(
    AnswerApproval.layer,
    RetryRun.layer,
    NameDecider.layer,
    AnswerHeldRun.layer.pipe(Layer.provide(PageDialog.layer)),
    InvokeOperation.layer,
    ReadWaitingQuestion.layer,
    ReadNotesNow.layer,
    AnswerWaitingQuestion.layer,
  )
  static readonly waitsOnAnswer = waitsOnAnswer
  static readonly init = init
  static readonly update = update
  static readonly subscriptions = subscriptions
  static readonly approvalViewChanges = approvalViewChanges
  static readonly view = view
  /** The card's chunk, fetched ahead of its first draw: a new thread's page has no card until its first send. */
  static readonly preload = () => RunControl.preload()
}
