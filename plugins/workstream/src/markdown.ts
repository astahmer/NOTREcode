import { Array, Result, Schema } from 'effect'
import { AskLanguage } from './ask-language.ts'

/**
 * A work file in the repository (plans/work/work-hierarchy.md §3): front matter with `work: workstream | phase | plan`,
 * an `id`, the one `workstream` every phase and plan belongs to, a plan's optional `phases` (zero, one or many) and an
 * optional `audience`, then a body whose checklist lines are its items, each ending with ` ^<id>` (Obsidian's block-id
 * syntax). Any file may hold items: a checklist needs no plan. A file without `work:` in its front matter is not a work
 * file; one with `work:` decodes through `FrontMatter` and `ChecklistLine` or is reported malformed, never guessed.
 */

/** 8 characters of lower-case Crockford base32 (no i, l, o, u): short enough to type, long enough not to collide. */
export const WorkId = Schema.String.check(Schema.isPattern(/^[0-9a-hjkmnp-tv-z]{8}$/u, { message: 'a work id is 8 characters of Crockford base32' }))
export type WorkId = typeof WorkId.Type

export const WorkKind = Schema.Literals(['workstream', 'phase', 'plan'])
type WorkKind = typeof WorkKind.Type

export const Audience = Schema.Literals(['user', 'internal'])
export type Audience = typeof Audience.Type

/**
 * A link to the object a work node owns in a tracker (owner, 2026-12-12): a phase's milestone, a plan's issue, written
 * in the front matter as an indented `links:` block. `id` is the tracker's immutable id, null while nobody wrote one: a
 * number or a title is renamed, an id is not, so only the id follows the work through both. A task is a task-list item
 * in its plan's issue and carries no link of its own.
 */
const GithubLink = Schema.Struct({
  repo: Schema.String.check(Schema.isMinLength(1, { message: 'a GitHub link names its repo, like astahmer/NOTREcode' })),
  number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1, { message: 'a GitHub link names its issue or milestone number' })),
  id: Schema.NullOr(Schema.String),
})
const LinearLink = Schema.Struct({
  team: Schema.String.check(Schema.isMinLength(1)),
  issue: Schema.String.check(Schema.isMinLength(1)),
  id: Schema.NullOr(Schema.String),
})
const TrackerLinks = Schema.Struct({ github: Schema.optionalKey(GithubLink), linear: Schema.optionalKey(LinearLink) })
type TrackerLinks = typeof TrackerLinks.Type

/** The tracker sections of a `links:` block and the fields each one carries; nothing else is read there. */
const trackerFields = {
  github: { required: ['repo', 'number'], optional: ['id'] },
  linear: { required: ['team', 'issue'], optional: ['id'] },
} satisfies Record<string, { readonly required: ReadonlyArray<string>; readonly optional: ReadonlyArray<string> }>

/** The fields one tracker section takes, or undefined when the key names no tracker the block reader knows. */
const trackerShape = (key: string) => (key === 'github' || key === 'linear' ? trackerFields[key] : undefined)

const Phases = Schema.Array(WorkId).check(Schema.isMaxLength(20))

/** A plan's short label (`short: Ledger`): one word a row or a card prints where the full title does not fit. */
const ShortLabel = Schema.String.check(
  Schema.isPattern(/^[\p{L}\p{N}][\p{L}\p{N}-]{0,15}$/u, { message: 'a short label is one word of at most 16 letters or digits' }),
)

/** Each kind's own keys: only a plan names phases, and only a workstream names no workstream. Unknown keys are refused. */
const FrontMatter = Schema.Union([
  Schema.Struct({
    work: Schema.Literal('workstream'),
    id: WorkId,
    audience: Schema.optionalKey(Audience),
    links: Schema.optionalKey(TrackerLinks),
    proposals: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  Schema.Struct({
    work: Schema.Literal('phase'),
    id: WorkId,
    workstream: WorkId,
    audience: Schema.optionalKey(Audience),
    links: Schema.optionalKey(TrackerLinks),
    proposals: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  Schema.Struct({
    work: Schema.Literal('plan'),
    id: WorkId,
    workstream: WorkId,
    phases: Schema.optionalKey(Phases),
    short: Schema.optionalKey(ShortLabel),
    audience: Schema.optionalKey(Audience),
    links: Schema.optionalKey(TrackerLinks),
    proposals: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
])

/** The seven ask states (WH30): a machine writes up to `landed`; only a person writes the last two. */
export const AskState = Schema.Literals(['open', 'answered', 'decided', 'built', 'landed', 'closed-by-owner', 'declined'])
export type AskState = typeof AskState.Type

/** Who acts next: `stakeholder` means the clock is the person's, not the fleet's. */
export const AskOwner = Schema.Literals(['agent', 'person', 'stakeholder'])
export type AskOwner = typeof AskOwner.Type

/** A short commit id; `rev:` takes one or more, comma-separated and space-free. */
const RevId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{7,40}$/u, { message: 'a revision is a short commit id' }))
const Seen = Schema.String.check(Schema.isPattern(/^#\d+$/u, { message: 'seen: is `#<message or annotation sequence>`' }))
const Answer = Schema.String.check(Schema.isPattern(/^(#\d+|a:[0-9a-z]+)$/u, { message: 'answer: is `#<message>` or `a:<annotation>`' }))

/** One option of an ask's question: a capital-letter label and the one line as it was presented. */
const AskOption = Schema.Struct({
  label: Schema.String.check(Schema.isPattern(/^[A-Z]$/u, { message: 'an option label is one capital letter, like A' })),
  text: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(300)),
})
type AskOption = typeof AskOption.Type

/** The person's choice: the option's label, the day and who decided (the person, or a delegate they named). */
const AskDecision = Schema.Struct({
  option: Schema.String.check(Schema.isPattern(/^[A-Z]$/u, { message: 'a decided option is one capital letter, like A' })),
  date: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u, { message: 'a decision date is YYYY-MM-DD' })),
  by: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(120)),
})
type AskDecision = typeof AskDecision.Type

/**
 * One open question under an ask line: the question, the 2–4 options as presented, the option recommended and, once the
 * person decided, the choice with its date and who made it. An ask bundles up to four questions (WH30).
 */
export const AskQuestion = Schema.Struct({
  question: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(300)),
  options: Schema.Array(AskOption).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
  recommended: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[A-Z]$/u))),
  decision: Schema.NullOr(AskDecision),
})
export type AskQuestion = typeof AskQuestion.Type

/** The roadmap states an item's author writes in bold at the front of a line; the board derives its own stage. */
const statusMark = /^\*\*(?:NOT STARTED|IN FLIGHT|PARTIAL|LANDED|DROPPED)\*\*\s+/u

/** A line's title without the roadmap's own status mark: what a row shows, while `text` keeps the line as written. */
const titleOf = (text: string): string => text.replace(statusMark, '')

/**
 * One ask (WH30), beside the checklist item: the same line, carrying `state:` plus `seen:`, `answer:`, `rev:`,
 * `owner:`, `dupe:`, `reason:` and `subject:`, then an indented sub-list with its questions, options and decision. `claimed` is
 * derived, not written: the state's evidence is missing, exactly like a ticked box with no `Work-Done`.
 */
const AskLine = Schema.Struct({
  id: WorkId,
  /** A person's own words, kept whole: a length limit here would make one long ask hide every other ask of its file. */
  text: Schema.Trimmed.check(Schema.isNonEmpty()),
  checked: Schema.Boolean,
  state: AskState,
  seen: Schema.NullOr(Seen),
  answer: Schema.NullOr(Answer),
  revs: Schema.Array(RevId),
  owner: Schema.NullOr(AskOwner),
  dupe: Schema.NullOr(WorkId),
  reason: Schema.NullOr(Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(300))),
  /** What the ask is about, added later by someone else: never the person's words, and always shown apart from them. */
  subject: Schema.NullOr(Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(80))),
  /** The line's title, its roadmap status mark stripped: what a row prints. */
  title: Schema.String,
  /** The questions under the line, with their options and, once decided, the choice: never only in a database. */
  questions: Schema.Array(AskQuestion).check(Schema.isMaxLength(4)),
  /** 1-based line in the file. */
  line: Schema.Int,
  /** 1-based line of the block's last sub-line (the ask's own line when it has none). */
  lineEnd: Schema.Int,
  claimed: Schema.Boolean,
})
export type AskLine = typeof AskLine.Type

/** A state whose evidence is missing reads claimed, never as done (WH8's rule applied to asks). */
export const claimedOf = (ask: {
  readonly state: AskState
  readonly answer: string | null
  readonly revs: ReadonlyArray<string>
  readonly reason: string | null
  readonly questions: ReadonlyArray<AskQuestion>
}) => {
  if (ask.state === 'closed-by-owner') return ask.answer === null && ask.reason === null
  if (ask.state === 'answered') return ask.answer === null
  if (ask.state === 'decided') return ask.answer === null && ask.reason === null && ask.questions.every(question => question.decision === null)
  if (ask.state === 'built' || ask.state === 'landed') return ask.revs.length === 0
  if (ask.state === 'declined') return ask.reason === null
  return false
}

/** One checklist line once its marks are split off: the text, the box, at most one ` ^id` and one ` #user`/` #internal`. */
const ChecklistLine = Schema.Struct({
  text: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(500)),
  checked: Schema.Boolean,
  ids: Schema.Array(WorkId).check(Schema.isMaxLength(1, { message: 'a checklist line carries at most one ^id' })),
  audiences: Schema.Array(Audience).check(Schema.isMaxLength(1, { message: 'a checklist line carries at most one #user or #internal' })),
})

const WorkItem = Schema.Struct({
  /** Null until `workstream.ids` assigns one; an item without an id cannot be linked. */
  id: Schema.NullOr(WorkId),
  text: Schema.String,
  /** The line's title, its roadmap status mark stripped: what a row prints. */
  title: Schema.String,
  checked: Schema.Boolean,
  /** ` #user` / ` #internal` on the line; null inherits the file's audience. */
  audience: Schema.NullOr(Audience),
  /** 1-based line in the file. */
  line: Schema.Int,
  /** The indented prose lines under the checklist line, joined: the item's description. Absent when it has none. */
  body: Schema.optionalKey(Schema.String),
})
type WorkItem = typeof WorkItem.Type

export const WorkFile = Schema.Struct({
  path: Schema.String,
  kind: WorkKind,
  id: WorkId,
  /** The workstream it belongs to: its own id for a workstream file. */
  workstream: WorkId,
  /** The phases a plan sits in, sorted; empty for a plan in none and for other kinds. */
  phases: Schema.Array(WorkId),
  audience: Schema.NullOr(Audience),
  title: Schema.String,
  /** A plan's declared short label (`short:` in its front matter); absent when it declares none. */
  short: Schema.optionalKey(Schema.String),
  /** The tracker objects this node owns (a phase's milestone, a plan's issue); null when it links none. */
  links: Schema.NullOr(TrackerLinks),
  items: Schema.Array(WorkItem),
  /** The ask lines of the file; an ask is never counted as a checklist item. */
  asks: Schema.Array(AskLine),
})
export type WorkFile = typeof WorkFile.Type

interface MarkdownIssue {
  readonly line: number
  readonly message: string
}

type MarkdownRead =
  | { readonly _tag: 'NotWork' }
  | { readonly _tag: 'Work'; readonly file: WorkFile }
  | { readonly _tag: 'Malformed'; readonly path: string; readonly issues: ReadonlyArray<MarkdownIssue> }

const decodeOptions = { onExcessProperty: 'error', errors: 'all' } as const
const decodeFrontMatter = Schema.decodeUnknownResult(FrontMatter)
const decodeLine = Schema.decodeUnknownResult(ChecklistLine)
const decodeAsk = Schema.decodeUnknownResult(AskLine)
const decodeQuestion = Schema.decodeUnknownResult(AskQuestion)

/** `phases: [a, b]`, `phases: a, b` or `phases: a`. */
const listOf = (value: string): ReadonlyArray<string> =>
  value
    .replace(/^\[|\]$/gu, '')
    .split(/[\s,]+/u)
    .filter(each => each.length > 0)

/**
 * The front matter block opening `text`, as the plain `key: value` fields a reader can see, and the index of the first
 * body line. Nested keys are skipped: only top-level scalars are decoded, so an indented `metadata:` block keeps its key
 * and contributes no fields. Shared with `tooling/agents-md` so a `SKILL.md` and a work file read one way.
 */
export const frontMatterOf = (
  lines: ReadonlyArray<string>,
): { readonly fields: Record<string, string | ReadonlyArray<string>>; readonly bodyStart: number } | undefined => {
  if (lines[0]?.trim() !== '---') return undefined
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
  if (end === -1) return undefined
  const fields: Record<string, string | ReadonlyArray<string>> = {}
  for (const line of lines.slice(1, end)) {
    const match = /^([A-Za-z][\w-]*):\s*(.*?)\s*(?:#.*)?$/u.exec(line)
    const key = match?.[1]
    const value = match?.[2] ?? ''
    if (key !== undefined) fields[key] = key === 'phases' ? listOf(value) : value
  }
  return { fields, bodyStart: end + 1 }
}

const proposalsLine = /^proposals:\s*$/u

/** The `proposals:` block the intake writes: free-form lines, kept as written so a person reads them in the file. */
const proposalLinesOf = (lines: ReadonlyArray<string>, front: { readonly bodyStart: number }): ReadonlyArray<string> => {
  const at = lines.findIndex((line, index) => index > 0 && index < front.bodyStart - 1 && proposalsLine.test(line))
  if (at === -1) return []
  const found: Array<string> = []
  for (let index = at + 1; index < front.bodyStart - 1; index += 1) {
    const raw = lines[index] ?? ''
    if (raw.trim() === '') break
    if (!/^\s{2,}\S/u.test(raw)) break
    found.push(raw.trim())
  }
  return found
}

const decodeLinks = Schema.decodeUnknownResult(TrackerLinks)
const linksLine = /^links:\s*(.*)$/u
const blockLine = /^(\s+)([A-Za-z][\w-]*):\s*(.*?)\s*$/u

/**
 * The `links:` block of the front matter, two levels deep: the tracker, then its fields. A block that does not fit that
 * shape is reported at its own line instead of guessed, so a malformed link never reads as a file that links nothing.
 */
const linkBlockOf = (lines: ReadonlyArray<string>, front: { readonly bodyStart: number }): Result.Result<TrackerLinks | undefined, MarkdownIssue> => {
  const at = lines.findIndex((line, index) => index > 0 && index < front.bodyStart - 1 && linksLine.test(line))
  if (at === -1) return Result.succeed(undefined)
  const opening = at + 1
  if ((linksLine.exec(lines[at] ?? '')?.[1] ?? '') !== '')
    return failure(opening, 'links: opens an indented block of tracker sections, like `  github:` then its fields')
  const sections = new Map<string, Map<string, { readonly value: string; readonly line: number }>>()
  let section: Map<string, { readonly value: string; readonly line: number }> | undefined
  let sectionName: string | undefined
  let last = at
  for (let index = at + 1; index < front.bodyStart - 1; index += 1) {
    const raw = lines[index] ?? ''
    if (raw.trim().length === 0) break
    const match = blockLine.exec(raw)
    if (match === null) return failure(index + 1, 'a links line is `  <tracker>:` then `    <field>: <value>`')
    const indent = (match[1] ?? '').length
    const key = match[2] ?? ''
    const value = match[3] ?? ''
    if (indent === 2) {
      if (value !== '') return failure(index + 1, `${key}: opens an indented block of fields`)
      if (trackerShape(key) === undefined) return failure(index + 1, `${key} is not a tracker: use ${Object.keys(trackerFields).join(' or ')}`)
      section = new Map()
      sections.set(key, section)
      sectionName = key
      last = index
      continue
    }
    if (section === undefined || sectionName === undefined) return failure(index + 1, `${key}: belongs under a tracker section, like \`  github:\``)
    if (section.has(key)) return failure(index + 1, `${sectionName}: gives ${key}: twice`)
    section.set(key, { value, line: index + 1 })
    last = index
  }
  if (sections.size === 0) return failure(last + 1, 'links: is empty: add a github: or a linear: section')
  const built: Record<string, Record<string, string | number | null>> = {}
  for (const [tracker, fields] of sections) {
    const shape = trackerShape(tracker)
    if (shape === undefined) continue
    const missing = shape.required.filter(name => !fields.has(name))
    if (missing.length > 0) return failure(opening, `${tracker}: is missing ${missing.join(', ')}`)
    const unknown = [...fields.keys()].filter(name => !shape.required.includes(name) && !shape.optional.includes(name))
    const first = unknown[0]
    if (first !== undefined)
      return failure(fields.get(first)?.line ?? opening, `${tracker}: has no field ${first}: it takes ${[...shape.required, ...shape.optional].join(', ')}`)
    const values: Record<string, string | number | null> = {}
    for (const name of shape.optional) if (!fields.has(name)) values[name] = null
    for (const [name, field] of fields) {
      if (name !== 'number') {
        values[name] = field.value === '' ? null : field.value
        continue
      }
      const number = Number(field.value)
      if (!Number.isInteger(number) || number < 1)
        return failure(field.line, `${tracker}: number ${JSON.stringify(field.value)} is not an issue or milestone number`)
      values[name] = number
    }
    built[tracker] = values
  }
  const decoded = decodeLinks(built, decodeOptions)
  if (Result.isFailure(decoded)) return failure(opening, decoded.failure.message)
  return Result.succeed(decoded.success)
}

const checklistMark = /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/u
/** A token that is a known mark: `^id`, `#user`/`#internal`, or `key:value`. Only trailing ones are split off. */
const idMark = /^\^([0-9a-hjkmnp-tv-z]{8})$/u
const audienceMark = /^#(user|internal)$/u
const markToken = /^(state|seen|answer|rev|owner|dupe|reason|subject):(.*)$/u

/** The line's trailing marks, from the end, in any order; `reason:"…"` and `subject:"…"` keep their spaces as one token. */
const splitTrailing = (
  raw: string,
  checked: boolean,
): Result.Result<{ readonly text: string; readonly popped: ReadonlyArray<string> }, MarkdownIssue> | undefined => {
  const words = (raw.match(/(?:(?:reason|subject):"[^"]*"|\S+)/gu) ?? []).filter(word => word.length > 0)
  const kept = [...words]
  const popped: Array<string> = []
  while (kept.length > 1) {
    const token = kept.at(-1) ?? ''
    if (token.startsWith('^') || audienceMark.test(token) || markToken.test(token)) {
      popped.unshift(token)
      kept.pop()
      continue
    }
    break
  }
  void checked
  return Result.succeed({ text: kept.join(' '), popped })
}

const failure = (line: number, message: string) => Result.fail({ line, message })

/** An ask line: the same checklist row carrying `state:`, decoded field by field so a bad value names its mark. */
const askOf = (input: {
  readonly line: number
  readonly text: string
  readonly checked: boolean
  readonly popped: ReadonlyArray<string>
}): Result.Result<AskLine, MarkdownIssue> => {
  const marks = new Map<string, Array<string>>()
  const ids: Array<string> = []
  for (const token of input.popped) {
    const match = markToken.exec(token)
    if (match === null) continue
    const key = match[1] ?? ''
    marks.set(key, [...(marks.get(key) ?? []), match[2] ?? ''])
  }
  for (const token of input.popped) {
    const id = idMark.exec(token)
    if (id !== null) ids.push(id[1] ?? '')
  }
  if (ids.length !== 1) return failure(input.line, `an ask carries exactly one ^id, found ${String(ids.length)}`)
  for (const [key, values] of marks) if (values.length > 1) return failure(input.line, `an ask carries one ${key}: mark, found ${String(values.length)}`)
  const state = marks.get('state')?.[0]
  if (state === undefined) return failure(input.line, 'an ask carries a state:')
  const reason = marks.get('reason')?.[0]
  if (reason !== undefined && !(reason.startsWith('"') && reason.endsWith('"') && reason.length >= 2))
    return failure(input.line, 'reason: is a quoted line, like reason:"folds into the Review redesign"')
  const subject = marks.get('subject')?.[0]
  if (subject !== undefined && !/^"[^"]+"$/u.test(subject)) return failure(input.line, 'subject: is a quoted line, like subject:"the save button"')
  const marked = { subject: subject === undefined ? null : subject.slice(1, -1), reason: reason === undefined ? null : reason.slice(1, -1) }
  const dupe = marks.get('dupe')?.[0]
  const decoded = decodeAsk(
    {
      id: ids[0],
      text: input.text,
      title: AskLanguage.title({ text: titleOf(input.text), ...marked }),
      checked: input.checked,
      state,
      seen: marks.get('seen')?.[0] ?? null,
      answer: marks.get('answer')?.[0] ?? null,
      revs: (marks.get('rev')?.[0] ?? '').split(',').filter(each => each.length > 0),
      owner: marks.get('owner')?.[0] ?? null,
      dupe: dupe === undefined || dupe.length === 0 ? null : dupe.replace(/^\^/u, '') === '' ? null : dupe.replace(/^\^/u, ''),
      ...marked,
      questions: [],
      line: input.line,
      lineEnd: input.line,
      claimed: false,
    },
    decodeOptions,
  )
  if (Result.isFailure(decoded)) return Result.fail({ line: input.line, message: decoded.failure.message })
  const ask = decoded.success
  return Result.succeed({ ...ask, claimed: claimedOf(ask) })
}

/**
 * The indented sub-list under an ask line: `question:`, then `option A:` …, `recommended: A` and, once the person
 * decided, `decision: A by owner on 2026-12-08`. A question block opens at its `question:` line; up to four per ask.
 * Anything else indented under the ask is prose: a mark-looking line that does not parse is reported, never guessed.
 */
const questionMark = /^question:\s*(.+)$/u
const optionMark = /^option ([A-Z]):\s*(.+)$/u
const recommendedMark = /^recommended:\s*([A-Z])$/u
const decisionMark = /^decision:\s*([A-Z]) by (.+?) on (\d{4}-\d{2}-\d{2})$/u
const markWord = /^(question|option|recommended|decision)\b/u
const subMark = /^\s{2,}[-*+]\s+(.*)$/u

const isDay = (date: string) => {
  const parsed = new Date(`${date}T00:00:00.000Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date
}

interface RawOption {
  readonly line: number
  readonly label: string
  readonly text: string
}

interface RawQuestion {
  readonly line: number
  readonly question: string
  readonly options: Array<RawOption>
  recommended: RawOption | null
  decision: { readonly line: number; readonly option: string; readonly date: string; readonly by: string } | null
}

const questionsOf = (input: {
  readonly subLines: ReadonlyArray<{ readonly line: number; readonly text: string }>
}): Result.Result<ReadonlyArray<AskQuestion>, MarkdownIssue> => {
  const raw: Array<RawQuestion> = []
  let current: RawQuestion | undefined
  for (const sub of input.subLines) {
    const question = questionMark.exec(sub.text)
    if (question !== null) {
      current = { line: sub.line, question: (question[1] ?? '').trim(), options: [], recommended: null, decision: null }
      raw.push(current)
      continue
    }
    const option = optionMark.exec(sub.text)
    if (option !== null) {
      if (current === undefined) return failure(sub.line, 'an option line belongs under a question: line')
      current.options.push({ line: sub.line, label: option[1] ?? '', text: (option[2] ?? '').trim() })
      continue
    }
    const recommended = recommendedMark.exec(sub.text)
    if (recommended !== null) {
      if (current === undefined) return failure(sub.line, 'a recommended: line belongs under a question: line')
      current.recommended = { line: sub.line, label: recommended[1] ?? '', text: '' }
      continue
    }
    const decision = decisionMark.exec(sub.text)
    if (decision !== null) {
      if (current === undefined) return failure(sub.line, 'a decision: line belongs under a question: line')
      const date = decision[3] ?? ''
      if (!isDay(date)) return failure(sub.line, `decision: names ${date}, which is not a day (YYYY-MM-DD)`)
      current.decision = { line: sub.line, option: decision[1] ?? '', date, by: (decision[2] ?? '').trim() }
      continue
    }
    if (markWord.test(sub.text))
      return failure(sub.line, 'a question sub-line is `question: …`, `option A: …`, `recommended: A` or `decision: A by owner on 2026-12-08`')
  }
  if (raw.length > 4) return failure(raw[4]?.line ?? 0, 'an ask carries at most 4 questions')
  const questions: Array<AskQuestion> = []
  for (const block of raw) {
    const lastLine = Math.max(block.line, ...block.options.map(option => option.line), block.recommended?.line ?? 0, block.decision?.line ?? 0)
    if (block.options.length < 2) return failure(lastLine, `a question carries at least 2 options, found ${String(block.options.length)}`)
    if (block.options.length > 4)
      return failure(block.options[4]?.line ?? lastLine, `a question carries at most 4 options, found ${String(block.options.length)}`)
    const labels = block.options.map(option => option.label)
    const duplicate = labels.find((label, index) => labels.indexOf(label) !== index)
    if (duplicate !== undefined)
      return failure(block.options.filter(option => option.label === duplicate).at(-1)?.line ?? block.line, `option ${duplicate} is given twice`)
    if (block.recommended !== null && !labels.includes(block.recommended.label))
      return failure(block.recommended.line, `recommended: names option ${block.recommended.label}, which the question does not carry`)
    if (block.decision !== null && !labels.includes(block.decision.option))
      return failure(block.decision.line, `decision: names option ${block.decision.option}, which the question does not carry`)
    const decoded = decodeQuestion(
      {
        question: block.question,
        options: block.options.map(option => ({ label: option.label, text: option.text })),
        recommended: block.recommended?.label ?? null,
        decision: block.decision === null ? null : { option: block.decision.option, date: block.decision.date, by: block.decision.by },
      },
      decodeOptions,
    )
    if (Result.isFailure(decoded)) return failure(block.line, decoded.failure.message)
    questions.push(decoded.success)
  }
  return Result.succeed(questions)
}

/** An item line once its marks are split off, or an ask line when one of them is `state:`. */
const lineOf = (
  raw: string,
  line: number,
): Result.Result<{ readonly _tag: 'Item'; readonly item: WorkItem } | { readonly _tag: 'Ask'; readonly ask: AskLine }, MarkdownIssue> | undefined => {
  const match = checklistMark.exec(raw)
  if (match === null) return undefined
  const body = match[2] ?? ''
  if (body.trim().length === 0 || body.split(/\s+/u).length === 1) {
    const single = decodeLine({ text: body.trim(), checked: match[1] !== ' ', ids: [], audiences: [] }, decodeOptions)
    if (Result.isFailure(single)) return Result.fail({ line, message: single.failure.message })
    return Result.succeed({
      _tag: 'Item',
      item: { id: null, text: single.success.text, title: titleOf(single.success.text), checked: single.success.checked, audience: null, line },
    })
  }
  const split = splitTrailing(body, match[1] !== ' ')
  if (split === undefined) return undefined
  if (Result.isFailure(split)) return Result.fail(split.failure)
  const { text, popped } = split.success
  const state = popped.some(token => markToken.exec(token)?.[1] === 'state')
  if (state) {
    const ask = askOf({ line, text, checked: match[1] !== ' ', popped })
    return Result.isFailure(ask) ? Result.fail(ask.failure) : Result.succeed({ _tag: 'Ask' as const, ask: ask.success })
  }
  const words = [...text.split(/\s+/u).filter(word => word.length > 0), ...popped.filter(token => token.startsWith('^') || audienceMark.test(token))]
  const ids = words.flatMap(word => (word.startsWith('^') ? [word.slice(1)] : []))
  const audiences = words.flatMap(word => {
    const audience = audienceMark.exec(word)
    return audience === null ? [] : [audience[1] ?? '']
  })
  const itemText = words.filter(word => !word.startsWith('^') && !audienceMark.test(word)).join(' ')
  const decoded = decodeLine({ text: itemText, checked: match[1] !== ' ', ids, audiences }, decodeOptions)
  if (Result.isFailure(decoded)) return Result.fail({ line, message: decoded.failure.message })
  return Result.succeed({
    _tag: 'Item',
    item: {
      id: decoded.success.ids[0] ?? null,
      text: decoded.success.text,
      title: titleOf(decoded.success.text),
      checked: decoded.success.checked,
      audience: decoded.success.audiences[0] ?? null,
      line,
    },
  })
}

const read = (input: { readonly path: string; readonly text: string }): MarkdownRead => {
  const lines = input.text.split(/\r?\n/u)
  const front = frontMatterOf(lines)
  if (front === undefined || !('work' in front.fields)) return { _tag: 'NotWork' }
  const links = linkBlockOf(lines, front)
  if (Result.isFailure(links)) return { _tag: 'Malformed', path: input.path, issues: [links.failure] }
  const proposals = proposalLinesOf(lines, front)
  const withLinks = links.success === undefined ? front.fields : { ...front.fields, links: links.success }
  const decoded = decodeFrontMatter(Array.isReadonlyArrayEmpty(proposals) ? withLinks : { ...withLinks, proposals }, decodeOptions)
  if (Result.isFailure(decoded)) return { _tag: 'Malformed', path: input.path, issues: [{ line: 1, message: decoded.failure.message }] }
  const meta = decoded.success
  const body = lines.slice(front.bodyStart)
  const issues: Array<MarkdownIssue> = []
  const items: Array<WorkItem> = []
  const asks: Array<AskLine> = []
  let index = 0
  while (index < body.length) {
    const read = lineOf(body[index] ?? '', front.bodyStart + index + 1)
    if (read === undefined) {
      index += 1
      continue
    }
    if (Result.isFailure(read)) {
      issues.push(read.failure)
      index += 1
      continue
    }
    if (read.success._tag === 'Item') {
      const bodyLines: Array<string> = []
      let cursor = index + 1
      while (cursor < body.length) {
        const raw = body[cursor] ?? ''
        if (checklistMark.test(raw) || !/^\s{2,}\S/u.test(raw)) break
        bodyLines.push(raw.trim().replace(/^[-*+]\s+/u, ''))
        cursor += 1
      }
      items.push(bodyLines.length === 0 ? read.success.item : { ...read.success.item, body: bodyLines.join('\n') })
      index = cursor
      continue
    }
    const ask = read.success.ask
    const subLines: Array<{ readonly line: number; readonly text: string }> = []
    let cursor = index + 1
    while (cursor < body.length) {
      const raw = body[cursor] ?? ''
      if (checklistMark.test(raw)) break
      const sub = subMark.exec(raw)
      if (sub === null) break
      const text = (sub[1] ?? '').trim()
      if (!questionMark.test(text) && !optionMark.test(text) && !recommendedMark.test(text) && !decisionMark.test(text) && !markWord.test(text)) break
      subLines.push({ line: front.bodyStart + cursor + 1, text })
      cursor += 1
    }
    const questions = questionsOf({ subLines })
    if (Result.isFailure(questions)) issues.push(questions.failure)
    else {
      const next: AskLine = { ...ask, questions: questions.success, lineEnd: subLines.at(-1)?.line ?? ask.line }
      asks.push({ ...next, claimed: claimedOf(next) })
    }
    index = cursor
  }
  if (issues.length > 0) return { _tag: 'Malformed', path: input.path, issues }
  const heading = body.find(line => /^#\s+/u.test(line))
  const file: WorkFile = {
    path: input.path,
    kind: meta.work,
    id: meta.id,
    workstream: meta.work === 'workstream' ? meta.id : meta.workstream,
    phases: meta.work === 'plan' ? [...new Set(meta.phases ?? [])].sort() : [],
    audience: meta.audience ?? null,
    title: heading === undefined ? input.path : heading.replace(/^#\s+/u, '').trim(),
    links: meta.links ?? null,
    items,
    asks,
  }
  return { _tag: 'Work', file: meta.work === 'plan' && meta.short !== undefined ? { ...file, short: meta.short } : file }
}

/** The work file in `text`, or undefined when it is not one or is malformed (`read` says which). */
const parse = (input: { readonly path: string; readonly text: string }): WorkFile | undefined => {
  const result = read(input)
  return result._tag === 'Work' ? result.file : undefined
}

/** Why `text` does not read back as a work file, as `<path>:<line>: <reason>`; null when it does. */
const unreadable = (input: { readonly path: string; readonly text: string }): string | null => {
  const result = read(input)
  if (result._tag === 'Work') return null
  if (result._tag === 'NotWork') return `${input.path}:1: its front matter with \`work:\` is missing, so none of its lines is read`
  return result.issues.map(issue => `${result.path}:${String(issue.line)}: ${issue.message}`).join('; ')
}

/**
 * The ask's markdown block, in the grammar's order: its one line, then the indented question sub-list; capture, close,
 * decide and merge write through it, so an option set or decision is never lost by a later edit.
 */
const renderAsk = (
  ask: Pick<AskLine, 'id' | 'text' | 'checked' | 'state' | 'seen' | 'answer' | 'revs' | 'owner' | 'dupe' | 'reason' | 'subject' | 'questions'>,
): string => {
  // Before the id, beside the words it explains: a reader that does not know the mark still finds the id and the state.
  const marks = [...(ask.subject === null ? [] : [`subject:"${ask.subject}"`]), `^${ask.id}`, `state:${ask.state}`]
  if (ask.seen !== null) marks.push(`seen:${ask.seen}`)
  if (ask.answer !== null) marks.push(`answer:${ask.answer}`)
  if (ask.revs.length > 0) marks.push(`rev:${ask.revs.join(',')}`)
  if (ask.owner !== null) marks.push(`owner:${ask.owner}`)
  if (ask.dupe !== null) marks.push(`dupe:^${ask.dupe}`)
  if (ask.reason !== null) marks.push(`reason:"${ask.reason}"`)
  const line = `- [${ask.checked ? 'x' : ' '}] ${ask.text} ${marks.join(' ')}`
  const sub = ask.questions.flatMap(question => [
    `  - question: ${question.question}`,
    ...question.options.map(option => `  - option ${option.label}: ${option.text}`),
    ...(question.recommended === null ? [] : [`  - recommended: ${question.recommended}`]),
    ...(question.decision === null ? [] : [`  - decision: ${question.decision.option} by ${question.decision.by} on ${question.decision.date}`]),
  ])
  return sub.length === 0 ? line : [line, ...sub].join('\n')
}

const trailingMarks = /(?:\s+(?:\^[0-9a-hjkmnp-tv-z]{8}|#(?:user|internal)|(?:reason|subject):"[^"]*"|(?:state|seen|answer|rev|owner|dupe):\S*))+\s*$/u

/** An ask's own line with only its `subject:` mark written, replaced or, for null, taken off: every other character stays. */
const withSubject = (line: string, subject: string | null): string => {
  const at = trailingMarks.exec(line)?.index ?? line.length
  const marks = line.slice(at).replace(/\s+subject:"[^"]*"/u, '')
  return `${line.slice(0, at)}${subject === null ? '' : ` subject:"${subject}"`}${marks}`
}

/** An item's lines, 1-based and inclusive: its checklist line, then its indented description. */
const blockOf = (item: WorkItem) => ({ start: item.line, end: item.line + (item.body === undefined ? 0 : item.body.split('\n').length) })

/**
 * `text` with item `id` and its description moved right before or after item `target`, and the 1-based line it now
 * starts on. Both must be items of `file`, the parse of `text`; every other line keeps its order.
 */
const moveItem = (input: {
  readonly text: string
  readonly file: WorkFile
  readonly id: WorkId
  readonly target: WorkId
  readonly edge: 'before' | 'after'
}): Result.Result<{ readonly text: string; readonly line: number }, string> => {
  const moved = input.file.items.find(item => item.id === input.id)
  const target = input.file.items.find(item => item.id === input.target)
  if (moved === undefined || target === undefined) return Result.fail(`^${moved === undefined ? input.id : input.target} is not an item of ${input.file.path}`)
  const lines = input.text.split('\n')
  if (moved.id === target.id) return Result.succeed({ text: input.text, line: moved.line })
  const from = blockOf(moved)
  const block = lines.slice(from.start - 1, from.end)
  const rest = [...lines.slice(0, from.start - 1), ...lines.slice(from.end)]
  const to = blockOf(target)
  const shift = to.start > from.end ? block.length : 0
  const at = (input.edge === 'before' ? to.start : to.end + 1) - 1 - shift

  return Result.succeed({ text: [...rest.slice(0, at), ...block, ...rest.slice(at)].join('\n'), line: at + 1 })
}

export const WorkstreamMarkdown = { read, parse, unreadable, renderAsk, withSubject, moveItem }
