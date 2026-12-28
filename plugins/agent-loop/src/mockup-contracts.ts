import { type AnswerFile, AnswerFileList, AnswerFiles } from '@notrecode/threads/contracts/answer-files'
import { Schema } from 'effect'

/**
 * Mockup sets: several design decisions asked together, each with drawn options, on one page that shows the picks combined.
 * The shape (decisions with options and a recommendation, comments on a spot of the drawing, an updated decision that
 * shows the earlier answer) is adapted from `@nkzw/design` 1.6.0 (MIT, nkzw-tech/design, its `/mockup` skill);
 * research/mockup-sets-2026-12-28.md says what was taken and what was not.
 */

const maxPageChars = 200_000
const maxDecisions = 12
const maxOptions = 6
const maxComments = 40
const maxWords = 4_000

/** Used as an attribute name and value inside the page (`data-pick-<decision>="<option>"`), so it stays plain and lower case. */
const MockupId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,39}$/u)).annotate({
  description: 'Lower-case letters, digits and dashes, 40 at most.',
})
const Page = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(maxPageChars))

const MockupOption = Schema.Struct({
  id: MockupId,
  label: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(80)),
  description: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(300))),
  page: Schema.optionalKey(Page).annotate({ description: 'This option drawn on its own; only for a set of one decision without a shared `page`.' }),
})

const Recommended = Schema.Struct({
  option: MockupId,
  reason: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(300)),
})

const AskedDecision = Schema.Struct({
  id: MockupId,
  title: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(80)),
  task: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(300))).annotate({ description: 'What to judge, as one short question.' }),
  options: Schema.Array(MockupOption).check(Schema.isMinLength(2), Schema.isMaxLength(maxOptions)),
  recommended: Schema.optionalKey(Recommended),
  again: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'With `follows`: ask this decision again although its options read the same, because its drawing changed.',
  }),
})
type AskedDecision = typeof AskedDecision.Type

const repeated = (ids: ReadonlyArray<string>) => ids.find((id, index) => ids.indexOf(id) !== index)

/** Why a mockup set cannot be shown, in words the asking agent can act on; undefined when it can. */
const problemOf = (asked: { readonly page?: string; readonly decisions: ReadonlyArray<AskedDecision> }): string | undefined => {
  const twice = repeated(asked.decisions.map(decision => decision.id))
  if (twice !== undefined) return `two decisions share the id ${twice}`
  for (const decision of asked.decisions) {
    const option = repeated(decision.options.map(each => each.id))
    if (option !== undefined) return `two options of ${decision.id} share the id ${option}`
    if (decision.recommended !== undefined && !decision.options.some(each => each.id === decision.recommended?.option))
      return `${decision.id} recommends ${decision.recommended.option}, which is none of its options`
  }
  const pages = asked.decisions.flatMap(decision => decision.options.map(option => option.page))
  if (asked.page !== undefined)
    return pages.some(page => page !== undefined) ? 'the shared `page` draws every option, so leave the `page` of each option out' : undefined
  if (asked.decisions.length > 1) return 'several decisions need one shared `page` that draws the picks combined'

  return pages.some(page => page === undefined) ? 'give the set one shared `page`, or every option its own' : undefined
}

export const MockupAsk = Schema.Struct({
  page: Schema.optionalKey(Page).annotate({
    description:
      'One self-contained HTML page that draws every decision with the current picks. `<html>` carries `data-pick-<decision>="<option>"` for CSS and `data-decision`, the one being looked at; scripts read `window.mockup` ({ picks, decision, thumbnail }) and hear a `mockup` event on `window` after each change.',
  }),
  decisions: Schema.Array(AskedDecision).check(Schema.isNonEmpty(), Schema.isMaxLength(maxDecisions)),
  follows: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description:
      'The question id of the earlier set this one updates. A decision the person chose and you did not change keeps its pick; every other one asks again and shows the earlier answer. An earlier set still open is withdrawn.',
  }),
}).check(Schema.makeFilter(problemOf))
export type MockupAsk = typeof MockupAsk.Type

const Share = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))

/** Where a comment points: an element of the page, and the point inside it. Reported by the page, so it is data, never trusted. */
const MockupSpot = Schema.Struct({
  /** Child positions from `<body>` down (`0.2.1`), or `#<name>` for an element with `data-anchor`. */
  path: Schema.String.check(Schema.isPattern(/^(?:#[\w-]{1,80}|\d{1,4}(?:\.\d{1,4}){0,40}|)$/u)),
  /** What the element says of itself. */
  label: Schema.String.check(Schema.isMaxLength(80)),
  /** The point inside the element, then on the visible page, as shares of their size. */
  u: Share,
  v: Share,
  x: Share,
  y: Share,
})

export const MockupPicks = Schema.Record(Schema.String, Schema.String)
export type MockupPicks = typeof MockupPicks.Type

export const MockupComment = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  words: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(maxWords)),
  spot: MockupSpot,
  /** What was drawn when it was written: the options shown, and how wide the page was. */
  picks: MockupPicks,
  width: Schema.Int,
})
export type MockupComment = typeof MockupComment.Type

const answerFields = {
  option: Schema.NullOr(Schema.String).annotate({ description: 'The id of the chosen option; with `change`, of the closest one. Null: none.' }),
  change: Schema.Boolean.annotate({ description: 'The person asks for something else: `option`, when there is one, is only the closest.' }),
  note: Schema.String.check(Schema.isMaxLength(maxWords)).annotate({ description: 'What the person wrote about this decision; empty for nothing.' }),
  comments: Schema.Array(MockupComment).check(Schema.isMaxLength(maxComments)),
  attachments: AnswerFileList.annotate({ description: 'Uploaded files that show what the person means for this decision.' }),
}
export const MockupAnswer = Schema.Struct(answerFields)
export type MockupAnswer = typeof MockupAnswer.Type

const MockupMark = Schema.Struct({
  ...answerFields,
  by: Schema.String,
  /** Grows with every new answer of the decision, so a window tells the answer it shows from a newer one. */
  at: Schema.Int,
})

export const MockupDecision = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  task: Schema.String,
  options: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String, description: Schema.String, page: Schema.NullOr(Schema.String) })),
  recommended: Schema.NullOr(Schema.Struct({ option: Schema.String, reason: Schema.String })),
  mark: Schema.NullOr(MockupMark),
  /** What the person answered about the version before this one, in words: the decision was updated and asks again. */
  earlier: Schema.NullOr(Schema.String),
})
export type MockupDecision = typeof MockupDecision.Type

export const Mockup = Schema.Struct({
  page: Schema.NullOr(Schema.String),
  decisions: Schema.Array(MockupDecision),
  /** What the person said about the whole set when they sent it. */
  comment: Schema.optionalKey(Schema.String),
  /** The files they sent about the whole set; those about one decision are in its answer. */
  attachments: AnswerFiles,
})
export type Mockup = typeof Mockup.Type

type DecisionState = 'open' | 'chosen' | 'change'

const letters = 'ABCDEF'

export class Mockups {
  /** The answers a sent set reads as, for every place that shows a question's answer in a word. */
  static readonly answers = { chosen: 'Chosen', feedback: 'Feedback' } as const

  static readonly state = (decision: { readonly mark: Pick<MockupAnswer, 'option' | 'change'> | null }): DecisionState => {
    if (decision.mark?.change === true) return 'change'

    return decision.mark?.option == null ? 'open' : 'chosen'
  }

  static readonly letter = (index: number) => letters[index] ?? String(index + 1)

  /** "A · Compact": how an option is named everywhere. */
  static readonly optionName = (decision: Pick<MockupDecision, 'options'>, id: string): string => {
    const index = decision.options.findIndex(option => option.id === id)

    return index < 0 ? id : `${Mockups.letter(index)} · ${decision.options[index]?.label ?? id}`
  }

  /** The option each decision draws: the pick, else the recommended one, else the first. The view says which ones nobody picked. */
  static readonly picks = (decisions: ReadonlyArray<MockupDecision>): MockupPicks =>
    Object.fromEntries(decisions.map(each => [each.id, each.mark?.option ?? each.recommended?.option ?? each.options[0]?.id ?? '']))

  static readonly counts = (decisions: ReadonlyArray<{ readonly mark: Pick<MockupAnswer, 'option' | 'change'> | null }>) => {
    const states = decisions.map(Mockups.state)

    return {
      chosen: states.filter(state => state === 'chosen').length,
      change: states.filter(state => state === 'change').length,
      open: states.filter(state => state === 'open').length,
    }
  }

  /** "3 chosen, 1 to change, 2 open": zero parts are left out. */
  static readonly progress = (decisions: Parameters<typeof Mockups.counts>[0]): string => {
    const { chosen, change, open } = Mockups.counts(decisions)

    return [...(chosen > 0 ? [`${chosen} chosen`] : []), ...(change > 0 ? [`${change} to change`] : []), ...(open > 0 ? [`${open} open`] : [])].join(', ')
  }

  private static readonly headline = (decision: MockupDecision): string => {
    const option = decision.mark?.option ?? null
    const name = option === null ? null : Mockups.optionName(decision, option)
    const said = {
      open: 'open, not chosen',
      chosen: `chosen ${name ?? ''}`,
      change: name === null ? 'none fits, change it' : `change it, closest is ${name}`,
    } satisfies Record<DecisionState, string>

    return said[Mockups.state(decision)]
  }

  /** Every file of a set once, in the order the agent gets them: those of each decision, then those of the whole set. */
  static readonly files = (decisions: ReadonlyArray<MockupDecision>, whole: ReadonlyArray<AnswerFile>): ReadonlyArray<AnswerFile> => {
    const all = [...decisions.flatMap(decision => decision.mark?.attachments ?? []), ...whole]

    return all.filter((file, index) => all.findIndex(each => each.uri === file.uri) === index)
  }

  /** Files by name, and by their place among those sent: pasted pictures often share one name. */
  private static readonly fileNames = (files: ReadonlyArray<AnswerFile>, sent: ReadonlyArray<AnswerFile>): string =>
    files
      .map(file => {
        const place = sent.findIndex(each => each.uri === file.uri)

        return `${file.name ?? 'unnamed file'}${place < 0 ? '' : ` (file ${place + 1})`}`
      })
      .join(', ')

  /** One decision's answer as the agent reads it: the pick, the note, its files among those `sent`, then each comment with where it points. */
  static readonly answerText = (decision: MockupDecision, sent: ReadonlyArray<AnswerFile> = []): string => {
    const files = decision.mark?.attachments ?? []
    const note = decision.mark?.note.trim() ?? ''
    const comments = (decision.mark?.comments ?? []).map(comment => {
      const shown = comment.picks[decision.id]
      const place = [
        ...(shown === undefined ? [] : [`on ${Mockups.optionName(decision, shown)}`]),
        `at “${comment.spot.label === '' ? 'the page' : comment.spot.label}”`,
        // The page's own `data-anchor`: the name its author finds the element by.
        ...(comment.spot.path.startsWith('#') ? [comment.spot.path] : []),
        `(${Math.round(comment.spot.x * 100)}% across, ${Math.round(comment.spot.y * 100)}% down, ${comment.width} px wide)`,
      ].join(' ')

      return `   - ${place}: ${comment.words}`
    })

    return [
      Mockups.headline(decision),
      ...(note === '' ? [] : [`   Note: ${note}`]),
      ...(files.length === 0 ? [] : [`   Files: ${Mockups.fileNames(files, sent)}`]),
      ...comments,
    ].join('\n')
  }

  /** What a sent set says. Open decisions are named, so the agent does not build on one nobody made. */
  static readonly summary = (decisions: ReadonlyArray<MockupDecision>, comment: string, whole: ReadonlyArray<AnswerFile>) => {
    const { chosen, open } = Mockups.counts(decisions)
    const files = Mockups.files(decisions, whole)
    const lines = [
      ...decisions.map((decision, index) => `${index + 1}. ${decision.title} (${decision.id}): ${Mockups.answerText(decision, files)}`),
      ...(comment.trim() === '' ? [] : [`Comment on the whole set: ${comment.trim()}`]),
      ...(whole.length === 0 ? [] : [`Files for the whole set: ${Mockups.fileNames(whole, files)}`]),
      ...(open === 0 ? [] : ['Do not build what depends on an open decision; ask it again when you need it.']),
    ]

    return { selected: chosen === decisions.length ? Mockups.answers.chosen : Mockups.answers.feedback, custom: lines.join('\n'), files }
  }

  /** What stays of a decision's pick when a newer set asks it: the mark when nothing changed, else the earlier answer in words. */
  private static readonly carried = (asked: AskedDecision, before: MockupDecision | undefined): Pick<MockupDecision, 'mark' | 'earlier'> => {
    if (before === undefined) return { mark: null, earlier: null }
    const shape = (options: MockupDecision['options']) => JSON.stringify(options.map(each => [each.id, each.label, each.description, each.page]))
    const same = asked.again !== true && shape(Mockups.optionsOf(asked)) === shape(before.options)
    if (same && Mockups.state(before) === 'chosen') return { mark: before.mark, earlier: null }

    return { mark: null, earlier: before.mark === null ? before.earlier : Mockups.answerText(before) }
  }

  private static readonly optionsOf = (asked: AskedDecision): MockupDecision['options'] =>
    asked.options.map(option => ({ id: option.id, label: option.label, description: option.description ?? '', page: option.page ?? null }))

  /** The stored set of an ask, with what the person already answered in the set it follows. */
  static readonly stored = (asked: MockupAsk, before: Mockup | undefined): Mockup => ({
    page: asked.page ?? null,
    decisions: asked.decisions.map(decision => ({
      id: decision.id,
      title: decision.title,
      task: decision.task ?? '',
      options: Mockups.optionsOf(decision),
      recommended: decision.recommended ?? null,
      ...Mockups.carried(
        decision,
        before?.decisions.find(each => each.id === decision.id),
      ),
    })),
  })

  /** Why an answer does not fit its decision; undefined when it does. */
  static readonly answerProblem = (decision: MockupDecision, answer: MockupAnswer): string | undefined =>
    answer.option !== null && !decision.options.some(option => option.id === answer.option) ? `${decision.title} has no option ${answer.option}` : undefined

  static readonly sameAnswer = (left: MockupAnswer | null, right: MockupAnswer | null): boolean => {
    const key = (answer: MockupAnswer | null) =>
      answer === null || (answer.option === null && !answer.change && answer.note.trim() === '' && answer.comments.length + answer.attachments.length === 0)
        ? ''
        : JSON.stringify([
            answer.option,
            answer.change,
            answer.note.trim(),
            answer.comments.map(each => [each.id, each.words]),
            answer.attachments.map(each => each.uri),
          ])

    return key(left) === key(right)
  }
}
