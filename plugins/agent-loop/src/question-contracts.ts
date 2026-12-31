import { AnswerFiles } from '@notrecode/threads/contracts/answer-files'
import { defineOperation } from '@notrecode/kernel/operation'
import { Context, Effect, Schema } from 'effect'
import { Mockup, MockupAnswer, MockupAsk } from './mockup-contracts.ts'
import { Refusal } from './refusal.ts'

/**
 * Questions an agent asks the person, with choices and an optional HTML preview; the asking call waits for the answer.
 * Ported from DSH's ask-user tool (`@dshfiles/tool-ask-user` 0.1.0 and `@dshfiles/user-questions` 0.1.0, MIT,
 * astahmer/dshfiles): the input shape (question, options with descriptions, multi-select, a custom answer, a sandboxed
 * HTML preview) and the skip semantics. The asking call is an agent's tool, so questions live with the agent loop; the inbox shows each one as a row.
 */

const maxOptions = 12
const maxQuestions = 12
const maxPreviewChars = 200_000

const QuestionOption = Schema.Struct({
  label: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(120)),
  description: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(500))),
  /** Self-contained HTML shown under this choice in a sandboxed frame: a mockup, a chart or a table for that option. */
  preview: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(maxPreviewChars))),
  /** The choice the asker recommends: marked on the form, and applied as the answer when the question times out. */
  recommended: Schema.optionalKey(Schema.Boolean),
})
type QuestionOption = typeof QuestionOption.Type

/** The labels a question recommends, in option order: what a timeout answers with. */
export const recommendedLabels = (question: { readonly options: ReadonlyArray<QuestionOption> }): ReadonlyArray<string> =>
  question.options.flatMap(option => (option.recommended === true ? [option.label] : []))

const maxReviewChanges = 24
/** The person's own words about a whole review, apart from its answers; absent when they wrote none. */
const ReviewComment = Schema.optionalKey(Schema.String)
/** The person refused the review as a whole; `comment` then says why. */
const ReviewRefused = Schema.optionalKey(Schema.Boolean)
const StoredPicture = Schema.NonEmptyString.annotate({ description: 'A stored picture (`artifacts.put`): its id or uri.' })

/**
 * What a visual review shows: the changes, each a picture after and, unless it is new, one before. The app draws them
 * itself (`ui/visual-review.ts`), so every review looks the same. Until a person answers, nothing deletes the pictures.
 */
const VisualReview = Schema.Struct({
  changes: Schema.Array(
    Schema.Struct({
      title: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200)).annotate({ description: 'What changed, in a few plain words.' }),
      after: StoredPicture,
      before: Schema.optionalKey(StoredPicture).annotate({
        description: 'The same page before, at the same size; leave it out only when the change is new.',
      }),
      note: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(1_000))),
    }),
  ).check(Schema.isNonEmpty(), Schema.isMaxLength(maxReviewChanges)),
})

export const ReviewVerdict = Schema.Literals(['good', 'change'])

/** A person's answer about one change, with the exact pictures (artifact ids) it was given for. */
const ReviewMark = Schema.Struct({
  verdict: ReviewVerdict,
  /** What should change, in the person's words; '' when they said nothing. */
  words: Schema.String,
  after: Schema.String,
  before: Schema.NullOr(Schema.String),
  by: Schema.String,
  /** When it was given: grows with every new answer of the change, so a window tells the answer it shows from a newer one. */
  at: Schema.Int,
})
export type ReviewMark = typeof ReviewMark.Type

/** One change of a stored review: its pictures by artifact id, and the person's answer once they gave one. */
export const ReviewChange = Schema.Struct({
  title: Schema.String,
  note: Schema.String,
  after: Schema.String,
  before: Schema.NullOr(Schema.String),
  mark: Schema.NullOr(ReviewMark),
  /** Its pictures were replaced after they were first shown, so it asks again: why, and the answer the earlier ones got. */
  replaced: Schema.NullOr(Schema.Struct({ why: Schema.String, at: Schema.Int, earlier: Schema.NullOr(ReviewMark) })),
})
export type ReviewChange = typeof ReviewChange.Type

export class VisualReviews {
  /** The answers of every visual review. "Later" keeps it open; the other two are a person having looked. */
  static readonly answers = { good: 'Good', change: 'Change this', later: 'Later' } as const
  /** What a review refused as a whole says, before the person's words: no answer a caller can pick (`questions.sendReview`). */
  static readonly refused = Refusal.word

  /**
   * What a review says once it is sent: "Good" when every mark is, else every wanted change by its number. The comment on
   * the whole of it is a last line of its own, so it never turns a Good into something to change.
   */
  static readonly summary = (
    changes: ReadonlyArray<{ readonly title: string; readonly mark: Pick<ReviewMark, 'verdict' | 'words'> | null }>,
    comment: string,
  ) => {
    const wanted = changes.flatMap((change, index) =>
      change.mark?.verdict === 'change'
        ? [`${index + 1}. ${change.title}: ${change.mark.words === '' ? 'change this (no words given)' : change.mark.words}`]
        : [],
    )
    const lines = [...wanted, ...(comment.trim() === '' ? [] : [`Comment on the whole visual review: ${comment.trim()}`])]
    return {
      selected: wanted.length === 0 ? VisualReviews.answers.good : VisualReviews.answers.change,
      custom: lines.length === 0 ? null : lines.join('\n'),
    }
  }

  /** What a review refused as a whole says: the person's words, then the answers they had already given. */
  static readonly refusal = (changes: Parameters<typeof VisualReviews.summary>[0], words: string) => {
    const given = changes.flatMap((change, index) =>
      change.mark === null
        ? []
        : [`${index + 1}. ${change.title}: ${change.mark.verdict === 'good' ? 'good' : change.mark.words === '' ? 'change this' : change.mark.words}`],
    )
    return { selected: VisualReviews.refused, custom: [words.trim(), ...(given.length === 0 ? [] : ['Answered before that:', ...given])].join('\n') }
  }
}

/** A picture asked about, with its real size: the page never draws it larger, so a small one is hard to judge. */
export const AskedPicture = Schema.Struct({
  /** Which picture it is: the change's title and side, or the option's label. */
  title: Schema.String,
  width: Schema.Int,
  height: Schema.Int,
  small: Schema.Boolean,
})
export type AskedPicture = typeof AskedPicture.Type

export class PictureSizes {
  /** Under a phone's width nothing reads; a picture wider than tall is a desktop screen, or a cut of one. */
  private static readonly narrow = 360
  private static readonly narrowWide = 1_000

  static readonly small = (size: { readonly width: number; readonly height: number }): boolean =>
    size.width < PictureSizes.narrow || (size.width > size.height && size.width < PictureSizes.narrowWide)

  /** What the asking agent is told of its small pictures; '' when every one is large enough. */
  static readonly warning = (pictures: ReadonlyArray<AskedPicture>): string => {
    const small = pictures.filter(picture => picture.small)
    if (small.length === 0) return ''
    const named = small.map(picture => `${picture.title} (${picture.width} × ${picture.height} px)`).join(', ')
    return `Small pictures, shown at their real size, so the person may not be able to judge them: ${named}. If one should show a whole page, store a full-size capture (a desktop at 1280 px wide, a phone at 390) and replace it with questions.replacePicture, or withdraw the question and ask again.`
  }
}

/**
 * What a question can be linked to, by a stable id the caller passes: never a URL that rots and never read from a
 * commit's trailers. `commit`/`change` name a revision, `revset` a jj revset, `pr` a change request, `plan` a work file
 * with an optional `#<row id>`, `phase` a phase, `check` a checklist item and `ask` a WH30 ask. A link is a claim, not a
 * proof: only the workstream ledger proves a commit on trunk.
 */
const WorkLinkKind = Schema.Literals(['change', 'commit', 'revset', 'pr', 'plan', 'phase', 'check', 'ask'])

const linkValuePatterns = {
  change: /^[0-9a-zA-Z]{4,64}$/u,
  commit: /^[0-9a-zA-Z]{4,64}$/u,
  revset: /^\S(?:.{0,198}\S)?$/u,
  pr: /^\d{1,9}$/u,
  plan: /^(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.md(?:#[A-Za-z0-9._-]+)?$/u,
  phase: /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u,
  check: /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u,
  ask: /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u,
} satisfies Record<typeof WorkLinkKind.Type, RegExp>

export const WorkLink = Schema.Struct({
  kind: WorkLinkKind,
  /** The id itself: a commit prefix, a revset, a change-request number, a `plans/…md#row` path, a phase, item or ask id. */
  value: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(300)),
  /** How the id reads in the list ("plan row WH30", "Files highlight"): optional, never the only pointer. */
  label: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(200))),
  /** Who added it (a participant id) and when: absent on a link the workstream ledger derives from a work item. */
  by: Schema.optionalKey(Schema.String),
  at: Schema.optionalKey(Schema.Int),
}).check(Schema.makeFilter(link => linkValueProblem(link.kind, link.value)))
export type WorkLink = typeof WorkLink.Type

const linkValueHints = {
  change: 'a change link is at least 4 letters or digits of the id',
  commit: 'a commit link is at least 4 letters or digits of the id',
  revset: 'a revset link is one jj revset with no surrounding space',
  pr: 'a pr link is the change-request number',
  plan: 'a plan link is a plans/<file>.md path, with an optional #<row id> (plans/work/work-hierarchy.md#WH30)',
  phase: 'a phase link is an id of letters, digits, dots, dashes or underscores',
  check: 'a check link is a checklist id of letters, digits, dots, dashes or underscores',
  ask: 'an ask link is an ask id of letters, digits, dots, dashes or underscores',
} satisfies Record<WorkLink['kind'], string>

/** Why a link value does not fit its kind, in the words the caller reads; undefined when it does. */
export const linkValueProblem = (kind: WorkLink['kind'], value: string): string | undefined =>
  linkValuePatterns[kind].test(value.trim()) ? undefined : linkValueHints[kind]

/** A link given with the question itself: who added it and when come from the ask. */
const AskLink = Schema.Struct({
  kind: WorkLinkKind,
  value: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(300)),
  label: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(200))),
}).check(Schema.makeFilter(link => linkValueProblem(link.kind, link.value)))

/** One question of a `questions.ask` call: its prompt, optional header, choices and answer mode. */
const AskQuestion = Schema.Struct({
  question: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(4_000)),
  /** A short label above the question (`Database`, `Scope`): Claude Code's own question header. */
  header: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(80))),
  options: Schema.optionalKey(Schema.Array(QuestionOption).check(Schema.isMaxLength(maxOptions))),
  multiSelect: Schema.optionalKey(Schema.Boolean),
  allowCustom: Schema.optionalKey(Schema.Boolean),
  preview: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(maxPreviewChars))),
  /** Makes it a visual review: its answers are fixed (`VisualReviews.answers`), only a person gives one, and no timeout does. */
  review: Schema.optionalKey(VisualReview),
  /** Makes it a mockup set: design decisions with drawn options, answered one by one by a person and sent together. */
  mockup: Schema.optionalKey(MockupAsk),
  /** The work it holds, linked as it is asked (the same links `questions.link` adds): an answer frees those items on the board. */
  links: Schema.optionalKey(Schema.Array(AskLink).check(Schema.isMaxLength(20))),
}).check(
  Schema.makeFilter(question =>
    question.mockup !== undefined &&
    [question.review, question.options, question.multiSelect, question.allowCustom, question.preview].some(each => each !== undefined)
      ? 'a mockup set has its own options and pages: leave review, options, multiSelect, allowCustom and preview out'
      : undefined,
  ),
  Schema.makeFilter(question =>
    question.review !== undefined && (question.options !== undefined || question.multiSelect !== undefined || question.allowCustom !== undefined)
      ? 'a visual review has its own answers (Good, Change this, Later): leave options, multiSelect and allowCustom out'
      : undefined,
  ),
  Schema.makeFilter(question =>
    question.multiSelect !== true && recommendedLabels({ options: question.options ?? [] }).length > 1
      ? 'a single-choice question recommends at most one option'
      : undefined,
  ),
)

const QuestionStatus = Schema.Literals(['open', 'answered', 'skipped', 'withdrawn', 'expired'])
type QuestionStatus = typeof QuestionStatus.Type

const Answer = Schema.Struct({
  attachments: AnswerFiles,
  /** Labels of the chosen options; empty with no words or files means the person skipped the question. */
  selected: Schema.Array(Schema.String),
  custom: Schema.NullOr(Schema.String),
  by: Schema.String,
  at: Schema.Int,
  /**
   * The person's own message this answer was confirmed from, when they answered from a chat reply instead of the choices.
   * Set by `questions.answer` only after the agent proposed that message and the person confirmed it: a claim over a
   * message is evidence, never an answer on its own.
   */
  fromMessageId: Schema.optionalKey(Schema.String),
  /**
   * Who answered when the person did not: `parent` is the agent that delegated the asking thread, answering from its own
   * context; `recommended` is the recommended choice applied when the question timed out. Absent: the person answered.
   */
  via: Schema.optionalKey(Schema.Literals(['parent', 'recommended'])),
})
type Answer = typeof Answer.Type

/**
 * The person's chat reply the agent reads as an answer, waiting for the person's confirmation: never terminal, never
 * wakes a run. `questions.answer` with `fromMessageId` is what turns it into the answer.
 */
const AnswerProposal = Schema.Struct({
  messageId: Schema.String,
  selected: Schema.Array(Schema.String),
  custom: Schema.NullOr(Schema.String),
  /** Who proposed it (an agent's participant id) and when. */
  by: Schema.String,
  at: Schema.Int,
})
type AnswerProposal = typeof AnswerProposal.Type

export const Question = Schema.Struct({
  id: Schema.String,
  /** Who asked (an agent's participant id) and on behalf of whom: the person whose inbox shows it. */
  askedBy: Schema.String,
  /** The turn that asked: once it is over, an answer reaches the agent as a message. Absent on older rows. */
  runId: Schema.optionalKey(Schema.String),
  recipient: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  /** The top thread of the asking thread's delegation chain, where the question is relayed; absent when asked in a top-level thread. */
  relayThreadId: Schema.optionalKey(Schema.String),
  /** The asking thread's title when a subagent asked: where the question came from, as the person's form names it. */
  threadTitle: Schema.optionalKey(Schema.String),
  /**
   * The agent that holds the question now (`threadId` is its thread) until `until`: first the one that delegated the asking
   * thread, then each agent above it in turn as the one below passes it up. It answers from its own context or passes it
   * one level up; the person sees it only once the top agent passes it on. Absent once it reached the person; kept on a
   * question settled while it was held, which therefore never reached the person.
   */
  heldBy: Schema.optionalKey(Schema.Struct({ threadId: Schema.String, until: Schema.Int })),
  /** The last pass up the chain (to the agent above, or to the person): who, when, and why it could not answer. */
  escalation: Schema.optionalKey(Schema.Struct({ by: Schema.String, at: Schema.Int, reason: Schema.NullOr(Schema.String) })),
  question: Schema.String,
  /** A short label above the question, when the asker gave one. */
  header: Schema.optionalKey(Schema.String),
  options: Schema.Array(QuestionOption),
  multiSelect: Schema.Boolean,
  allowCustom: Schema.Boolean,
  /** Self-contained HTML the UI shows in a sandboxed frame (no network, no access to the page); null without one. */
  preview: Schema.NullOr(Schema.String),
  /**
   * Where the question sits when one `questions.ask` call asked several: the batch is the first question's id, `index`
   * its 0-based place and `total` how many the call asked. Absent on a single-question call and on older rows.
   */
  batch: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String,
      index: Schema.Int,
      total: Schema.Int,
    }),
  ),
  status: QuestionStatus,
  /**
   * Why a withdrawn question was withdrawn when the agent did not: `asked again`, once a newer identical ask was answered;
   * the asking thread archived or gone; or what the judge read as making it moot.
   */
  withdrawnReason: Schema.optionalKey(Schema.String),
  answer: Schema.NullOr(Answer),
  /** The agent's proposed reading of a chat reply; the question stays `open` until the person confirms it. */
  proposal: Schema.optionalKey(AnswerProposal),
  /**
   * The work this question was about or that resolved it, append-only and by explicit id: `questions.link`. A record
   * written before links existed reads as none.
   */
  links: Schema.Array(WorkLink).pipe(Schema.withDecodingDefaultKey(Effect.succeed<ReadonlyArray<WorkLink>>([]))),
  /** Asked with `wait: false`: no call waits on it, so its answer is posted to the asking thread and wakes its agent. */
  detached: Schema.optionalKey(Schema.Boolean),
  /**
   * Only a person settles it, so no timeout applies: a `wait: false` question its person already held past its timeout
   * before questions timed out on the server.
   */
  waitsForPerson: Schema.optionalKey(Schema.Boolean),
  /**
   * A visual review: its changes with their answers, and every picture it ever showed, held in the store while it is
   * open. `released` once it is settled and the store was told.
   */
  review: Schema.optionalKey(
    Schema.Struct({
      changes: Schema.Array(ReviewChange),
      comment: ReviewComment,
      refused: ReviewRefused,
      pictures: Schema.Array(Schema.String),
      released: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /** A mockup set: its page, and its decisions with the person's answers so far. */
  mockup: Schema.optionalKey(Mockup),
  /** Asked by a CLI turn that parks its run on it: the run's permission request card answers it, so the timeline card only says it waits. */
  onRunCard: Schema.optionalKey(Schema.Boolean),
  createdAt: Schema.Int,
  expiresAt: Schema.NullOr(Schema.Int),
})
export type Question = typeof Question.Type

export class QuestionNotFound extends Schema.TaggedError<QuestionNotFound>()('QuestionNotFound', { message: Schema.String, hint: Schema.String }) {}

export class QuestionRefused extends Schema.TaggedError<QuestionRefused>()('QuestionRefused', { message: Schema.String, hint: Schema.String }) {}

export class QuestionStorageFailure extends Schema.TaggedError<QuestionStorageFailure>()('QuestionStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * The id cannot name one question: shorter than the prefix `notre questions list` prints, or a prefix several questions
 * share. `questions.answer` and `questions.get` accept the first 8+ characters of a question id.
 */
export class QuestionIdInvalid extends Schema.TaggedError<QuestionIdInvalid>()('QuestionIdInvalid', {
  /** What the caller passed, trimmed. */
  id: Schema.String,
  reason: Schema.Literals(['too-short', 'ambiguous']),
  /** The questions the prefix matches, newest first; empty when the prefix is too short to look one up. */
  matches: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

const QuestionError = Schema.Union([QuestionNotFound, QuestionRefused, QuestionIdInvalid, QuestionStorageFailure])

export const AskAnswer = Schema.Struct({
  attachments: AnswerFiles,
  questionId: Schema.String,
  question: Schema.String,
  header: Schema.optionalKey(Schema.String),
  status: QuestionStatus,
  selected: Schema.Array(Schema.String),
  custom: Schema.NullOr(Schema.String),
  /** `parent` or `recommended` when the person did not answer it themselves. */
  via: Schema.optionalKey(Schema.Literals(['parent', 'recommended'])),
})
export type AskAnswer = typeof AskAnswer.Type

export const AskOutcome = Schema.Struct({
  attachments: AnswerFiles,
  /** The first question's id (the batch id when several were asked). */
  questionId: Schema.String,
  /** The call's overall status: `answered` when any question was answered, `skipped` when every one was skipped. */
  status: QuestionStatus,
  /** The first question's answer, mirrored for one-question callers. */
  selected: Schema.Array(Schema.String),
  custom: Schema.NullOr(Schema.String),
  /** Every question of the call, in the order it asked them. */
  answers: Schema.Array(AskAnswer),
  /** Every picture a `wait: false` question or a visual review shows, with its size in pixels; left out when there is none. */
  pictures: Schema.optionalKey(Schema.Array(AskedPicture)),
  /** What to do next, in words the model can act on. */
  note: Schema.String,
})
export type AskOutcome = typeof AskOutcome.Type

export const questionsAsk = defineOperation({
  id: 'questions.ask',
  kind: 'mutation',
  // The stored question is found again by the asking run, thread and text (`callKey` in questions.ts).
  reattaches: true,
  description:
    'Ask the person one or several questions in one form. Unless you pass `timeoutSeconds`, visual reviews and `wait: false` questions have no deadline and waiting calls use the configured timeout (30 minutes by default). Each question is brief and self-contained, with `options` to pick from (`recommended: true` marks the one you recommend: the form shows it, and it is applied as the answer when the question times out), `multiSelect` for several, and `allowCustom` (default true) for a typed answer; `header` is an optional short label (e.g. `Database`). The question text and each option `description` are Markdown; a ```html preview fence in them, like `preview`, is self-contained HTML (a mockup, a chart, a table) shown in a sandboxed frame with no network, and an option can carry its own `preview` shown under its choice. Ask several in one call when they belong together: they render as one form the person submits once, and the call returns every answer; questions still waiting in the same thread join that form in the order they were asked. Asked from a subagent thread, the question goes to the agent that delegated it first, which answers from its own context or passes it one level up; only the top agent passes it to the person, in the top thread’s form. With `review` (`changes`, each with a `title`, an `after` picture and a `before` one unless the change is new, all stored with artifacts.put; asked on its own) it is a visual review: one page shows each change before and after, and the person answers Good, Change this or Later, no timeout answers it, and nothing deletes its files while it is open; the call returns at once, with the size of each picture in `pictures`. A picture is never drawn larger than it is, so store a picture at its full size. The person can also refuse the whole visual review with their words. With `mockup` (asked on its own, never timed out, returns at once) it is a mockup set: use it when a design has one or more decisions to compare on a drawn page. Each of its `decisions` has 2 to 6 `options` and may have a `recommended` one with its reason; one shared `page` draws every decision and follows the picks. The person chooses or asks for a change per decision, comments on spots of the page, and sends everything together; load the `mockup` skill before the first one. Use it only for information or a decision inspection cannot settle; keep working on what the answer does not block. An empty answer means the person skipped that question: continue without it and do not ask it again. Runs only when the work needs the person’s decision.',
  input: Schema.Struct({
    questions: Schema.Array(AskQuestion).check(Schema.isMinLength(1), Schema.isMaxLength(maxQuestions)),
    threadId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
    timeoutSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7 * 24 * 3_600 }))).annotate({
      description: 'Seconds until the recommended option applies or, without one, the question expires unanswered.',
    }),
    wait: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          'false: store the questions for the person and return at once with status `open`; the answer is posted to this thread as a message later and wakes its agent, as is the recommended option applied on timeout. Default true.',
      }),
    ),
  }),
  output: AskOutcome,
  error: QuestionError,
})

/**
 * Told the stored question as soon as `questions.ask` has it, before the call waits for the answer. An in-process caller
 * that must not act before the question is readable (a CLI turn parks its run, and the card reads the question once)
 * provides it around the call; the default, for every other caller, does nothing.
 */
export const QuestionStored = Context.Reference<(question: Question) => Effect.Effect<void>>('notrecode/agent-loop/QuestionStored', {
  defaultValue: () => () => Effect.void,
})

/** True around a `questions.ask` a CLI turn makes while it parks its run on the question (`Question.onRunCard`). */
export const AskedOnRunCard = Context.Reference<boolean>('notrecode/agent-loop/AskedOnRunCard', { defaultValue: () => false })

/**
 * The CLI's own tool call id around a `questions.ask` a CLI turn makes for it (Claude Code's AskUserQuestion `tool_use_id`):
 * the questions are stored under that call, so the call's timeline row finds them whether it was posted before or after
 * the ask, and whatever text the ask carries. Undefined for every other caller.
 */
export const AskedForCall = Context.Reference<string | undefined>('notrecode/agent-loop/AskedForCall', { defaultValue: () => undefined })

const AnswerInput = Schema.Struct({
  attachments: AnswerFiles,
  id: Schema.NonEmptyString.annotate({
    description: 'The full question id, or any unique prefix of at least 8 characters that `notre questions list` prints.',
  }),
  selected: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(maxOptions))),
  custom: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(4_000))),
  fromMessageId: Schema.optionalKey(
    Schema.String.annotate({
      description: "The id of the person's own reply the agent proposed for this question: the answer is confirmed from that message.",
    }),
  ),
})

export const questionsAnswer = defineOperation({
  id: 'questions.answer',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Answer an open question: `selected` option labels, `custom` text or uploaded `attachments`. An empty answer skips it. The waiting agent continues with the answer. An expired question can still be answered: the asking thread gets the answer as a message and its agent is woken. Only a person answers. `fromMessageId` confirms the person’s own chat reply the agent proposed for this question, instead of the choices. Runs only when the person answers.',
  input: AnswerInput,
  output: Question,
  error: QuestionError,
  // The question's own reads and its inbox row (resolved). The run it wakes and the thread an expired answer is posted
  // to reach their views through their watches, so their shared reads stay shared.
  invalidates: ['questions.*', 'inbox.*'],
})

/** The most answers one form sends at once. */
const maxAnswers = 100

export const questionsAnswerMany = defineOperation({
  id: 'questions.answerMany',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Answer several questions at once, from one question or from several: each entry is what `questions.answer` takes. Each thread that asked gets one message with all of its answers and starts one turn. Every answer stands alone: a refused one comes back with its reason in `results`, in the order given, and the others stay answered. Sending the same answers again delivers nothing twice. Only a person answers. Runs only when the person answers.',
  input: Schema.Struct({
    answers: Schema.Array(AnswerInput).check(Schema.isMinLength(1), Schema.isMaxLength(maxAnswers)),
  }),
  output: Schema.Struct({
    results: Schema.Array(
      Schema.Struct({
        /** The id as the entry gave it. */
        id: Schema.String,
        /** The question as it now stands; null when the answer was refused. */
        question: Schema.NullOr(Question),
        refused: Schema.NullOr(Schema.Struct({ message: Schema.String, hint: Schema.String })),
      }),
    ),
  }),
  error: QuestionError,
  invalidates: ['questions.*', 'inbox.*'],
})

export const questionsProposeAnswer = defineOperation({
  id: 'questions.proposeAnswer',
  kind: 'mutation',
  description:
    'Propose one of the person’s own replies as the answer to an open question, with the choice it reads as. Nothing is answered: the person confirms it, or answers another way, and the question stays open until then. Refused when the message is not the person’s own, is in another thread, or predates the question. Runs only when a reply actually answers a question you asked.',
  input: Schema.Struct({
    id: Schema.NonEmptyString.annotate({
      description: 'The full question id, or any unique prefix of at least 8 characters that `notre questions list` prints.',
    }),
    messageId: Schema.NonEmptyString.annotate({ description: 'The id of the person’s own message that reads as the answer.' }),
    selected: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(maxOptions))),
    custom: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(4_000))),
  }),
  output: Question,
  error: QuestionError,
})

export const questionsWithdraw = defineOperation({
  id: 'questions.withdraw',
  kind: 'mutation',
  description:
    'Withdraw your own open question when its answer is no longer needed (the turn was stopped, the answer was found elsewhere): the record keeps the question and its status becomes `withdrawn`, and the waiting call returns without an answer. Only this question goes: the others of its form stay open and can still be answered, and a call that waits returns once none is open. Refused once the question is answered, skipped or expired. Runs only when you withdraw a question you asked.',
  input: Schema.Struct({
    id: Schema.NonEmptyString.annotate({
      description: 'The full question id, or any unique prefix of at least 8 characters that `notre questions list` prints.',
    }),
    skipped: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          'The person skipped it (Skip on the run card or in the inbox): the older identical questions in its thread are withdrawn too, as an answer withdraws them.',
      }),
    ),
  }),
  output: Question,
  error: QuestionError,
})

export const questionsLink = defineOperation({
  id: 'questions.link',
  kind: 'mutation',
  description:
    'Link a question to the work it was about or that resolved it, by an explicit id: a `commit` or `change` prefix, a jj `revset`, a `pr` number, a `plan` file with an optional `#<row id>`, a `phase`, a checklist item (`check`) or an `ask` id. Nothing is derived from a commit’s trailers: those stay evidence, and only the workstream ledger proves a commit on trunk. The same kind and value twice is the link already there, and the record keeps every link append-only. Runs only when the person asked, or when the work that resolved the question is known.',
  input: Schema.Struct({
    id: Schema.NonEmptyString.annotate({
      description: 'The full question id, or any unique prefix of at least 8 characters that `notre questions list` prints.',
    }),
    kind: Schema.Literals(['change', 'commit', 'revset', 'pr', 'plan', 'phase', 'check', 'ask']),
    value: Schema.NonEmptyString.annotate({
      description: 'The id itself: a commit or change prefix, `main@origin..@`, a change-request number, `plans/work/x.md#WH30`, a phase, item or ask id.',
    }),
    label: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(200))).annotate({
      description: 'How the link reads in the list ("plan row WH30"): optional, the id is the pointer.',
    }),
  }),
  output: Question,
  error: QuestionError,
})

export const questionsUnlink = defineOperation({
  id: 'questions.unlink',
  kind: 'mutation',
  description:
    'Remove one link from a question, by its kind and value: the person may remove any link, an agent only the ones it added. Refused when the question holds no such link. Runs only when the person asked.',
  input: Schema.Struct({
    id: Schema.NonEmptyString.annotate({
      description: 'The full question id, or any unique prefix of at least 8 characters that `notre questions list` prints.',
    }),
    kind: Schema.Literals(['change', 'commit', 'revset', 'pr', 'plan', 'phase', 'check', 'ask']),
    value: Schema.NonEmptyString,
  }),
  output: Question,
  error: QuestionError,
})

export const questionsBatch = defineOperation({
  id: 'questions.batch',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Every question a `questions.ask` tool call of a thread asked, in the order it asked them: a one-question call answers a list of one. The timeline card reads it by the slot’s `threadId` and `callId`. Read-only.',
  input: Schema.Struct({
    threadId: Schema.NonEmptyString,
    callId: Schema.NonEmptyString,
  }),
  output: Schema.Array(Question),
  error: QuestionError,
})

export const questionsAnswerSubagent = defineOperation({
  id: 'questions.answerSubagent',
  kind: 'mutation',
  description:
    'Answer a question one of your subagents asked you, from what you already know: `selected` option labels and/or a `custom` text. The subagent continues with your answer and the person is not asked. Refused unless the question waits on you (it was asked in a thread you delegated, directly or through a subagent). When you cannot answer it, or the decision is the person’s, call questions.escalate instead. Runs only when a subagent’s question reached you.',
  input: Schema.Struct({
    id: Schema.NonEmptyString.annotate({ description: 'The question id the subagent’s message names.' }),
    selected: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(maxOptions))),
    custom: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(4_000))),
  }),
  output: Question,
  error: QuestionError,
})

export const questionsEscalate = defineOperation({
  id: 'questions.escalate',
  kind: 'mutation',
  description:
    'Pass a question one of your subagents asked you one level up, with every other question of the same call: to the agent that delegated your thread, or, when none did, to the person’s question form in the top thread, marked with the subagent thread it came from. The subagent keeps waiting for that answer. `reason` says why you could not answer it. Runs only when a subagent’s question needs a decision you cannot make.',
  input: Schema.Struct({
    id: Schema.NonEmptyString.annotate({ description: 'The question id the subagent’s message names.' }),
    reason: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(500))),
  }),
  output: Schema.Array(Question),
  error: QuestionError,
})

export const questionsPending = defineOperation({
  id: 'questions.pending',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Every question waiting on the person in one thread, in the order they were asked: the thread’s own and those its subagents passed up to it. The timeline draws them as one form. Read-only.',
  input: Schema.Struct({ threadId: Schema.NonEmptyString }),
  output: Schema.Array(Question),
  error: QuestionError,
})

/** One write to a question: the threads that show it, so a view of another thread ignores it, and the person it waits on. */
const QuestionChange = Schema.Struct({ questionId: Schema.String, threads: Schema.Array(Schema.String), recipient: Schema.String })

export const questionsWatch = defineOperation({
  id: 'questions.watch',
  kind: 'subscription',
  exposure: ['ui'],
  description:
    'The questions still open when it starts, then every write to a question as it happens (asked, answered, passed up, expired): one thread’s questions with `threadId` (refused without read access to it), or every question waiting on the caller without it, so an open question form or the Questions panel reads again. Read-only.',
  input: Schema.Struct({
    threadId: Schema.optionalKey(Schema.NonEmptyString),
    asks: Schema.optionalKey(
      Schema.Boolean.annotate({ description: 'Also refresh the board when visible questions you asked change. A refresh has empty identifiers.' }),
    ),
  }),
  output: QuestionChange,
  error: Schema.Union([QuestionRefused, QuestionStorageFailure]),
  // Writes are announced inside one generation: a watch kept on the replaced one would hear none of them again.
  onGenerationChange: 'restart',
})

export const questionsGet = defineOperation({
  id: 'questions.get',
  kind: 'query',
  exposure: ['ui'],
  description:
    'One question with its choices, preview and answer: by `id`, or the question a `questions.ask` tool call of a thread asked (`threadId` + `callId`, as the timeline card asks). Read-only.',
  input: Schema.Struct({
    id: Schema.optionalKey(
      Schema.String.annotate({ description: 'The full question id, or any unique prefix of at least 8 characters that `notre questions list` prints.' }),
    ),
    threadId: Schema.optionalKey(Schema.String),
    callId: Schema.optionalKey(Schema.String),
  }),
  output: Question,
  error: QuestionError,
})

export const questionsList = defineOperation({
  id: 'questions.list',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Questions asked of the caller, newest first; `status: "open"` (default) lists what still waits for an answer, and `status: "all"` every status including answered, withdrawn and expired. Read-only.',
  input: Schema.Struct({
    status: Schema.optionalKey(Schema.Literals(['open', 'all', 'answered', 'skipped', 'withdrawn', 'expired'])),
    threadId: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  output: Schema.Array(Question),
  error: QuestionError,
})

/**
 * What the two records read as in one list (`plugins/agent-loop/README.md`): a question keeps its
 * own statuses and an ask its work stages, so the row normalizes only for grouping and filters. `direction` is the
 * person's side of the exchange, rendered "Asked you" or "You asked". `detail` is the one line the thread card and the
 * panel show, and `mark` its glyph state: computed here, never in a view.
 */
const QuestionRowStatus = Schema.Literals(['open', 'answered', 'skipped', 'withdrawn', 'expired', 'decided', 'built', 'landed', 'closed', 'declined'])

const RowAnswer = Schema.Struct({
  attachments: AnswerFiles,
  /** What the person gave: the choices, their own words, or nothing (a skip). */
  kind: Schema.Literals(['choice', 'text', 'none']),
  text: Schema.String,
  selected: Schema.Array(Schema.String),
  custom: Schema.NullOr(Schema.String),
  by: Schema.String,
  at: Schema.Int,
  /** The person's own chat reply the answer was confirmed from, when it was. */
  messageId: Schema.NullOr(Schema.String),
})

export const QuestionRow = Schema.Struct({
  /** Stable across reads: `q:<question id>` for a question, `a:<ask id>` for a work item the person asks for. */
  id: Schema.NonEmptyString,
  source: Schema.Literals(['question', 'ask']),
  direction: Schema.Literals(['asked-me', 'me-asked']),
  /** "Asked you" or "You asked": the same direction, in the words the list shows. */
  directionText: Schema.String,
  /** Who asked it: the agent's participant id for a question, the person's for an ask. */
  participant: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  /** Where it was asked, from the anchor stored at ask time: never a message scan. */
  anchor: Schema.NullOr(Schema.Struct({ messageId: Schema.String, callId: Schema.String })),
  text: Schema.String,
  /** What the words are about when they only point at something ("is this fixed now?"): added, never the person's own words. */
  about: Schema.optionalKey(Schema.String),
  /** A visual review's changes and their answers so far, the comment it was sent with, and whether it was refused as a whole. */
  review: Schema.optionalKey(Schema.Struct({ changes: Schema.Array(ReviewChange), comment: ReviewComment, refused: ReviewRefused })),
  /** A mockup set: how many decisions it has and how they stand. Its pages stay in `questions.get`. */
  mockup: Schema.optionalKey(Schema.Struct({ decisions: Schema.Int, progress: Schema.String })),
  /** One line for the card and the list row: the answer, or where it stands. */
  detail: Schema.String,
  /** The card's second line: the answer a settled row was given, or the state of the reader's own ask; '' for none. */
  cardDetail: Schema.String,
  /** The card's one line: the question's words with its fenced blocks (a preview, code) left to the panel. */
  cardText: Schema.String,
  /** The card's right column: the age, with who asked in front only when the card's rows have more than one asker. */
  cardValue: Schema.String,
  /** Whose the card row is, as its identity tile reads it: the asker's participant id, or who gave the latest answer. */
  cardWho: Schema.String,
  /** That participant as the reader names them (`You`, `coder`): the tile's initial and its accessible name. */
  cardWhoName: Schema.String,
  /** The card's glyph: `done` on the answer under "Latest answer", '' elsewhere (a dot only ever means new). */
  cardMark: Schema.String,
  /** When the card may dot this row: its `updatedAt`, or null on a row that shows a glyph instead (the card counts dots). */
  cardNewAt: Schema.NullOr(Schema.Int),
  /** When someone other than the viewer answered it, null for an open row or the viewer's own answer: "1 answered" counts it. */
  othersAnsweredAt: Schema.NullOr(Schema.Int),
  /** How long an open question has waited (`40m`, `2d`), else when it was answered or settled (`5m`, `Dec 7`), from the board's read. */
  age: Schema.String,
  /** The newest settled row the card draws under its "Latest answer" rule. */
  latestAnswer: Schema.Boolean,
  mark: Schema.Literals(['waiting', 'running', 'done', 'failed', 'idle']),
  status: QuestionRowStatus,
  options: Schema.Array(Schema.Struct({ label: Schema.String, description: Schema.NullOr(Schema.String), recommended: Schema.optionalKey(Schema.Boolean) })),
  multiSelect: Schema.Boolean,
  allowCustom: Schema.Boolean,
  answer: Schema.NullOr(RowAnswer),
  /** The agent's reading of the person's own reply, waiting for their confirmation: never the answer. */
  proposal: Schema.NullOr(
    Schema.Struct({ messageId: Schema.String, selected: Schema.Array(Schema.String), custom: Schema.NullOr(Schema.String), by: Schema.String, at: Schema.Int }),
  ),
  links: Schema.Array(WorkLink),
  /** The one link a view presses beside the row: the change, commit or revset that settled it; null for none. */
  link: Schema.NullOr(WorkLink),
  askedAt: Schema.NullOr(Schema.Int),
  answeredAt: Schema.NullOr(Schema.Int),
  updatedAt: Schema.NullOr(Schema.Int),
  expiresAt: Schema.NullOr(Schema.Int),
  /** This row waits on the person now: an open question, or an ask whose close or decision is theirs. */
  needsPerson: Schema.Boolean,
  /** The answer created follow-up work (an ask, plan, phase or checklist item is linked): only then a missing work link matters. */
  followUp: Schema.Boolean,
  /** `followUp` and no change, commit, revset or change request linked yet: the one case the list flags. */
  missingWorkLink: Schema.Boolean,
  /** The ask's work file, for a row that comes from the workstream ledger. */
  path: Schema.NullOr(Schema.String),
  line: Schema.NullOr(Schema.Int),
})
export type QuestionRow = typeof QuestionRow.Type

export const QuestionBoardCounts = Schema.Struct({
  total: Schema.Int,
  /** Every row that waits on the person, visual reviews too. */
  needsYou: Schema.Int,
  /** The questions among them: what the thread card says waits. */
  waiting: Schema.Int,
  /** The rows the thread card lists. */
  listed: Schema.Int,
  open: Schema.Int,
  answered: Schema.Int,
  history: Schema.Int,
  landed: Schema.Int,
  withdrawn: Schema.Int,
  missingWorkLink: Schema.Int,
})
export type QuestionBoardCounts = typeof QuestionBoardCounts.Type

/** One tab of the Questions list. */
const QuestionBoardGroup = Schema.Literals(['open', 'answered', 'history'])

/** The tabs' counts over every row a read's filters match, `needs` being the rows that wait on the person. */
export const QuestionBoardGroups = Schema.Struct({
  open: Schema.Int,
  answered: Schema.Int,
  history: Schema.Int,
  needs: Schema.Int,
})
export type QuestionBoardGroups = typeof QuestionBoardGroups.Type

/**
 * The one list every surface reads: every row, open first, the thread card's short list, and the counts the card and the
 * panel group by. `questions.board` answers with its own questions and the workstream plugin appends its ask rows, so a
 * projection is the same list whether or not that plugin is loaded.
 */
export const QuestionBoard = Schema.Struct({
  /** Who read it (the person behind the caller): rows they asked or answered read "You", never their own name. */
  viewer: Schema.String,
  rows: Schema.Array(QuestionRow),
  card: Schema.Array(QuestionRow),
  /** Every row but a visual review that still waits, which stands above the composer with its own number: the card's All tab. */
  listed: Schema.Array(QuestionRow),
  /** The card's other tabs: what nobody answered yet, and what is answered, each in the board's order. */
  unanswered: Schema.Array(QuestionRow),
  answered: Schema.Array(QuestionRow),
  counts: QuestionBoardCounts,
  /**
   * `answered` once every question on the board is answered, `''` otherwise: the card's summary reads "answered", with
   * the answered check its `settled` declares, instead of "1 answered of 1" (council round 5, codex-ask13).
   */
  settled: Schema.Literals(['answered', '']),
  /** Every row of the reads' filters (thread, direction, search), never cut to a page: the tabs' numbers. */
  groups: QuestionBoardGroups,
  /** The cursor of the next page of this read, or null when it holds the last rows. */
  next: Schema.NullOr(Schema.String),
  /** The row asked for by `row`, whatever its group or page; null when it is not on the list the reader may read. */
  opened: Schema.NullOr(QuestionRow),
  /** The newest answers by someone else (at most 100), for "1 answered since" on the open tab's first page. */
  othersAnswered: Schema.Array(Schema.Struct({ threadId: Schema.NullOr(Schema.String), at: Schema.Int })),
})
export type QuestionBoard = typeof QuestionBoard.Type

export const questionsBoard = defineOperation({
  id: 'questions.board',
  kind: 'query',
  description:
    'Every question and work item of one thread in one list, or the caller’s own across threads: each with its direction (“Asked you” / “You asked”), status, answer, proposed reply, links to the work that resolved it, where it was asked and whether it waits on the person. The workstream plugin appends the work items the person asked for when it is loaded; without it the list is the questions alone. Read-only.',
  input: Schema.Struct({
    threadId: Schema.optionalKey(Schema.String.annotate({ description: 'One thread’s list; without it, the caller’s questions across threads.' })),
    project: Schema.optionalKey(
      Schema.String.annotate({
        description: 'Only the rows of threads in this project, by its folder (as `threads.list` names it); with `threadId`, it changes nothing.',
      }),
    ),
    group: Schema.optionalKey(
      QuestionBoardGroup.annotate({
        description: 'One tab, a page at a time: `open` (what waits on the person first), `answered` or `history`. Without it, the thread card’s short list.',
      }),
    ),
    direction: Schema.optionalKey(
      Schema.Literals(['all', 'asked-me', 'me-asked', 'reviews']).annotate({
        description: '`asked-me` reads what the agent asked you; `me-asked` what you asked for; `reviews` the visual reviews.',
      }),
    ),
    search: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500)).annotate({ description: 'Words that must all match.' })),
    after: Schema.optionalKey(Schema.String.annotate({ description: 'The `next` of the page before.' })),
    row: Schema.optionalKey(Schema.String.annotate({ description: 'One row id (`q:…`, `a:…`), answered in `opened`.' })),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  output: QuestionBoard,
  error: QuestionError,
})

const reviewId = Schema.NonEmptyString.annotate({ description: 'The visual review: its question id, or any unique prefix of at least 8 characters.' })
const changeIndex = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxReviewChanges - 1 })).annotate({
  description: 'Which change, counted from 0.',
})

export const questionsMark = defineOperation({
  id: 'questions.mark',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Save a person’s answer about one change of an open visual review: `good`, or `change` with words that may be empty. It stays with the visual review until `questions.sendReview` sends all of them, and can be changed until then. `seen` is the time of the saved answer the person was looking at, null for none: when another window saved a different one meanwhile, this one is refused and nothing is overwritten. Only a person answers. Runs only when the person answers.',
  input: Schema.Struct({
    id: reviewId,
    change: changeIndex,
    verdict: ReviewVerdict.annotate({ description: '`good` when the change is fine as shown, `change` when something should change.' }),
    words: Schema.String.check(Schema.isMaxLength(4_000)).annotate({ description: 'What should change; may be empty.' }),
    after: Schema.String.annotate({ description: 'The picture the person looked at: an answer about a replaced one is refused.' }),
    before: Schema.NullOr(Schema.String).annotate({ description: 'The earlier picture shown next to it; null when the change has none.' }),
    seen: Schema.NullOr(Schema.Int).annotate({ description: 'Time of the saved answer the person was looking at; null when they saw none.' }),
  }),
  output: Question,
  error: QuestionError,
  invalidates: ['questions.*'],
})

export const questionsSendReview = defineOperation({
  id: 'questions.sendReview',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Send a visual review whose every change has an answer: the agent that asked gets them together. `seen` is the time of each answer the person was looking at, in the order of the changes; it is refused when one is missing or changed meanwhile. `comment` is what the person says about the whole visual review: it reaches the agent as a line of its own and changes no answer. `refuse: true` refuses the whole visual review instead, whatever is answered: `comment` is then required and says why, and the answers already given go with it. Only a person sends or refuses it. Runs only when the person sends it.',
  input: Schema.Struct({
    id: reviewId,
    seen: Schema.Array(Schema.NullOr(Schema.Int))
      .check(Schema.isMaxLength(maxReviewChanges))
      .annotate({ description: 'Time of each answer the person was looking at, in the order of the changes; null where they saw none.' }),
    comment: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_000))).annotate({
      description: 'A comment on the whole visual review; leave it out when there is none. With `refuse` it is the reason, and required.',
    }),
    refuse: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Refuse the visual review as a whole, with `comment` as the reason. Default false.' }),
  }),
  output: Question,
  error: QuestionError,
  invalidates: ['questions.*', 'inbox.*'],
})

export const questionsReplacePicture = defineOperation({
  id: 'questions.replacePicture',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Show newer pictures for one change of your open visual review. An answer the person already gave for that change was about the earlier pictures, so the change asks again and shows `why`; the earlier pictures and answer are kept. Refused once the visual review was sent: ask a new one. Runs only when the pictures you asked about are out of date.',
  input: Schema.Struct({
    id: reviewId,
    change: changeIndex,
    after: StoredPicture,
    before: Schema.optionalKey(StoredPicture).annotate({ description: 'Leave it out to keep the picture before as it is.' }),
    why: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(300)).annotate({ description: 'Why, in a few plain words the person reads.' }),
  }),
  output: Question,
  error: QuestionError,
  invalidates: ['questions.*'],
})

const mockupId = Schema.NonEmptyString.annotate({ description: 'The mockup set: its question id, or any unique prefix of at least 8 characters.' })

export const questionsMarkMockup = defineOperation({
  id: 'questions.markMockup',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Save a person’s answer about one decision of an open mockup set: the chosen option, or `change` with the closest one, plus their note, their files and their comments on the page. It stays with the set until `questions.sendMockup` sends all of them, and can be changed until then; no option, note, file or comment clears it. `seen` is the time of the saved answer the person was looking at, null for none: when another window saved a different one meanwhile, this one is refused and nothing is overwritten. Only a person answers. Runs only when the person answers.',
  input: Schema.Struct({
    id: mockupId,
    decision: Schema.NonEmptyString.annotate({ description: 'The id of the decision.' }),
    answer: MockupAnswer,
    seen: Schema.NullOr(Schema.Int).annotate({ description: 'Time of the saved answer the person was looking at; null when they saw none.' }),
  }),
  output: Question,
  error: QuestionError,
  invalidates: ['questions.*'],
})

export const questionsSendMockup = defineOperation({
  id: 'questions.sendMockup',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Send a mockup set: the agent that asked gets every pick, note, file and comment together. Decisions may still be open; the agent is told which. `seen` is the time of each answer the person was looking at, in the order of the decisions; it is refused when one changed meanwhile. Refused when there is no answer, no `comment` and no file, or when all its files together are more than one message takes. Only a person sends it. Runs only when the person sends it.',
  input: Schema.Struct({
    id: mockupId,
    seen: Schema.Array(Schema.NullOr(Schema.Int)).annotate({
      description: 'Time of each answer the person was looking at, in the order of the decisions; null where they saw none.',
    }),
    comment: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_000))).annotate({ description: 'A comment on the whole set.' }),
    /** Uploaded files about the whole set; those about one decision are saved with its answer. */
    attachments: AnswerFiles,
  }),
  output: Question,
  error: QuestionError,
  invalidates: ['questions.*', 'inbox.*'],
})

export const questionsReviewed = defineOperation({
  id: 'questions.reviewed',
  kind: 'query',
  description:
    'Which of these stored pictures a person has looked at: they answered "Good" or "Change this" about it in a visual review they sent. A picture in no visual review, replaced before anyone answered it, or in a visual review that is open, put off, withdrawn or unreadable, is not in the list. `at` is when they last sent such a visual review. Read-only.',
  input: Schema.Struct({
    ids: Schema.Array(Schema.String).annotate({ description: 'Full artifact ids (`sha256:<hex>`, the digest of the bytes).' }),
  }),
  output: Schema.Struct({ reviewed: Schema.Array(Schema.Struct({ id: Schema.String, at: Schema.Int })) }),
  error: QuestionStorageFailure,
})

/**
 * How much waits for the person's answer, as one count (owner 2026-12-29: "shouldnt the stuff to answer be there too?"):
 * the open questions and visual reviews this thread shows, its own and those its subagents passed up to it, and, apart,
 * how many wait in other threads and in how many of them. Counted in SQL, never cut to a page: the owner had nine
 * elsewhere and could not find them. The Status row of `ui/question-waiting.ts` reads it;
 * `question-waiting.ts` counts it.
 */

const WaitingCount = Schema.Struct({
  questions: Schema.Int,
  reviews: Schema.Int,
})

export const questionsWaiting = defineOperation({
  id: 'questions.waiting',
  kind: 'query',
  exposure: ['ui'],
  description:
    'How many questions and visual reviews wait for your answer: in this thread (its own and those its subagents passed up to it), and apart in every other thread you may read, with their sum (`total`) and how many threads that is. Counts only, never cut to a page. Read-only.',
  input: Schema.Struct({ threadId: Schema.NonEmptyString.annotate({ description: 'The thread whose own count is `here`.' }) }),
  output: Schema.Struct({
    here: WaitingCount,
    elsewhere: Schema.Struct({ ...WaitingCount.fields, total: Schema.Int, threads: Schema.Int }),
  }),
  error: Schema.Union([QuestionRefused, QuestionStorageFailure]),
})

export const questionOperations = [
  questionsAsk,
  questionsAnswer,
  questionsAnswerMany,
  questionsProposeAnswer,
  questionsWithdraw,
  questionsLink,
  questionsUnlink,
  questionsGet,
  questionsBatch,
  questionsPending,
  questionsAnswerSubagent,
  questionsEscalate,
  questionsWatch,
  questionsList,
  questionsBoard,
  questionsReviewed,
  questionsMark,
  questionsSendReview,
  questionsReplacePicture,
  questionsMarkMockup,
  questionsSendMockup,
  questionsWaiting,
] as const

/** `plugins.builtin.agent-loop.config.questions`. */
export const QuestionsOptions = Schema.Struct({
  /** Off: no question tools. Default on: asking is how an agent gets a decision instead of guessing. */
  enabled: Schema.optionalKey(Schema.Boolean),
  /** How long a waiting call waits when it names no timeout. Default 1800 s. */
  defaultTimeoutSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7 * 24 * 3_600 }))),
  /** How often the server looks, once for all waiting calls, for answers given in another process. Default 1000 ms. */
  pollMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 60_000 }))),
  /** Relay a subagent's question to the top thread of its delegation chain. Default on. */
  relayToParent: Schema.optionalKey(Schema.Boolean),
  /**
   * How long each agent up a delegation chain holds a subagent's question before it goes one level up, when that agent
   * neither answers nor passes it up. The whole climb ends by half the question's timeout. Default 300 s.
   */
  parentWindowSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24 * 3_600 }))),
  /** Let the person still answer a question that expired: the asking thread gets the answer as a message and its agent a turn. Default on. */
  lateAnswers: Schema.optionalKey(Schema.Boolean),
  /**
   * How often the server looks at open questions no call waits on: it withdraws one whose asking thread was archived
   * or is gone, times one out, and passes a hold whose window passed one level up. Default 15000 ms.
   */
  sweepMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 600_000 }))),
  /**
   * `decide`: ask the judge (`decide.ask`) whether an open question that its thread has moved past is still needed, and
   * withdraw it when the judge reads it as answered or moot. One call per question and thread state. Default `off`.
   */
  staleAdvice: Schema.optionalKey(Schema.Literals(['off', 'decide'])),
})
export type QuestionsOptions = typeof QuestionsOptions.Type
