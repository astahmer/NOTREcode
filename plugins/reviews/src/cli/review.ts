import { Caller, CliSettings, defineCliCommand, failure, Output, render } from '@notrecode/cli-plugin'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { Clock, Effect, Schema } from 'effect'
import { type Envelope, envelopesList, ReviewStatus, reviewsComment, reviewsList, type ReviewSummary } from '../contracts.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/** The `reviews.list` input with writable fields, so a filter is added only when its flag was passed. */
type ReviewsListInput = { -readonly [Key in keyof typeof reviewsList.input.Type]: (typeof reviewsList.input.Type)[Key] }

/** The `envelopes.list` input with writable fields, so a thread filter is added only when its flag was passed. */
type EnvelopesListInput = { -readonly [Key in keyof typeof envelopesList.input.Type]: (typeof envelopesList.input.Type)[Key] }

/** ISO time of epoch millis: a deadline is an absolute instant, not an age. */
const isoTime = (millis: number): string => new Date(millis).toISOString()

/**
 * The columns a human block may use: what the terminal reported, or `80` when nothing measured one (a pipe, a CI log, a
 * job that only reads `--json`). Presentation alone — the machine shape is the operation's output, untouched.
 */
const humanWidth = (width: number | undefined): number => (width === undefined || width < 20 ? 80 : width)

/**
 * A list of blocks, one subject each: a blank line between them so two reviews read as two, never as a row of a table
 * whose columns cannot fit (two 36-cell ids and their counts do not share 80 cells).
 */
const blocks = (each: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<string> => each.flatMap((lines, index) => (index === 0 ? lines : ['', ...lines]))

/**
 * One review as a person reads it: the id alone on its first line, whole (it is what `notre review show|accept` takes),
 * then the fields a decision needs, ages as ages.
 */
const reviewBlock = (review: ReviewSummary, now: number, width: number): ReadonlyArray<string> => [
  review.id,
  ...presentation.keyValues(
    [
      { key: 'status', value: `${review.status}, round ${review.round}, agent ${review.agent}` },
      { key: 'opened', value: TextKit.age({ now, at: review.createdAt, style: 'detail' }) },
      { key: 'changes', value: `${TextKit.plural({ count: review.files, one: 'file' })}, ${TextKit.plural({ count: review.comments, one: 'comment' })}` },
      { key: 'thread', value: review.threadId },
    ],
    { indent: '  ', width },
  ),
]

/**
 * What a person has to do about the reviews listed, said before the record: how many wait in the scope that was asked
 * for, and the commands that read one, integrate it or ask for more. Deciding stays with the reader; `--all` shows
 * decided reviews, which have no next step, so it carries no line.
 */
const pendingBlock = (reviews: ReadonlyArray<ReviewSummary>, scope: string, width: number): ReadonlyArray<string> => {
  const waiting = reviews.filter(review => review.status === 'pending')
  const first = waiting[0]
  if (first === undefined) return []
  return [
    `${waiting.length} pending ${scope}`,
    ...presentation.keyValues(
      [
        { key: 'show', value: `notre review show ${first.id}` },
        { key: 'accept', value: `notre review accept ${first.id}` },
        { key: 'changes', value: `notre review changes ${first.id} --text …` },
      ],
      { indent: '  ', width },
    ),
    '',
  ]
}

/**
 * One envelope as a person reads it: the id alone (whole, to revoke or inspect), then what it allows, for how long and
 * how much of it is spent. A cap it does not carry says so instead of printing a count that reads as a total.
 */
const envelopeBlock = (envelope: Envelope, width: number): ReadonlyArray<string> => [
  envelope.id,
  ...presentation.keyValues(
    [
      {
        key: 'state',
        value: envelope.revokedAt === null ? `active until ${isoTime(envelope.expiresAt)}` : `revoked at ${isoTime(envelope.revokedAt)}`,
      },
      { key: 'allows', value: envelope.scope.operations.join(', ') },
      { key: 'paths', value: envelope.scope.paths === undefined ? 'any path' : envelope.scope.paths.join(', ') },
      {
        key: 'uses',
        value:
          envelope.scope.maxCalls === undefined
            ? `${envelope.uses.length} uses (no call limit)`
            : `${envelope.uses.length} of ${envelope.scope.maxCalls} calls`,
      },
      { key: 'scope', value: envelope.runId === null ? `thread ${envelope.threadId}` : `run ${envelope.runId}` },
    ],
    { indent: '  ', width },
  ),
]

/**
 * `notre review list`: pending by default and `--all` for every status (the generated command would need an explicit
 * `--status` and default to all), so the defaults live in this module.
 */
export const list = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({
    status: Schema.optionalKey(ReviewStatus.annotate({ description: 'Only reviews in this status (default pending).' })),
    thread: Schema.optionalKey(Schema.String.annotate({ description: 'Only this thread.' })),
    all: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Every status, decided ones included.' })),
  }),
  run: ({ flags }) =>
    Effect.gen(function* () {
      const caller = yield* Caller
      const out = yield* Output
      const width = humanWidth((yield* CliSettings).width)
      const now = yield* Clock.currentTimeMillis
      const status = flags.status ?? (flags.all === true ? undefined : 'pending')
      const filter: ReviewsListInput = {}
      if (status !== undefined) filter.status = status
      if (flags.thread !== undefined) filter.threadId = flags.thread
      const reviews = yield* caller.invoke(reviewsList, filter)
      const scope = flags.thread === undefined ? 'in this project' : `in thread ${flags.thread}`
      yield* render(
        reviews,
        reviews.length === 0
          ? Effect.forEach(
              presentation.emptyState(
                status === 'pending'
                  ? { subject: 'no review waits for a decision', scope, next: { command: 'notre review list --all', why: 'shows decided ones' } }
                  : { subject: 'no reviews', scope, next: { command: 'notre -p "<task>"', why: 'a turn that changes files opens one' } },
              ),
              line => out.line(line),
              { discard: true },
            )
          : Effect.forEach(
              [...pendingBlock(reviews, scope, width), ...blocks(reviews.map(review => reviewBlock(review, now, width)))],
              line => out.line(line),
              { discard: true },
            ),
      )
    }),
})

/** `file:line` (new side) or `file:line --old`: one argument the operation splits into `file` and `line`. */
export const comment = defineCliCommand({
  args: Schema.Struct({
    reviewId: Schema.String.annotate({ description: 'Review id from `notre review list`.' }),
    at: Schema.String.annotate({ description: 'The line, as path:line of the reviewed changes.' }),
    body: Schema.String.annotate({ description: 'The comment.' }),
  }),
  flags: Schema.Struct({ old: Schema.optionalKey(Schema.Boolean.annotate({ description: 'The line number is on the old side (a deleted line).' })) }),
  run: ({ args, flags }) =>
    Effect.gen(function* () {
      const caller = yield* Caller
      const out = yield* Output
      const match = /^(.+):(\d+)$/u.exec(args.at)
      if (match?.[1] === undefined || match[2] === undefined)
        return yield* failure(`${args.at} is not file:line`, 'Name the line as path:line, e.g. `src/a.ts:12` (see `notre review show`).', 'invalid_value')
      const added = yield* caller.invoke(reviewsComment, {
        reviewId: args.reviewId,
        file: match[1],
        line: Number(match[2]),
        body: args.body,
        side: flags.old === true ? 'old' : 'new',
      })
      yield* render(
        added,
        Effect.forEach(
          [added.id, `${added.file}:${added.line}${flags.old === true ? ' (old)' : ''}`, 'queued: it goes with your next message or request for changes'],
          line => out.line(line),
          { discard: true },
        ),
      )
    }),
})

/** `notre envelopes list`: active by default and `--all` for ended ones (the generated `active` flag defaults to all). */
export const listEnvelopes = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({
    thread: Schema.optionalKey(Schema.String.annotate({ description: 'Only this thread.' })),
    all: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Ended envelopes too.' })),
  }),
  run: ({ flags }) =>
    Effect.gen(function* () {
      const caller = yield* Caller
      const out = yield* Output
      const width = humanWidth((yield* CliSettings).width)
      const all = flags.all === true
      const filter: EnvelopesListInput = { active: !all }
      if (flags.thread !== undefined) filter.threadId = flags.thread
      const envelopes = yield* caller.invoke(envelopesList, filter)
      const scope = flags.thread === undefined ? 'in this project' : `in thread ${flags.thread}`
      yield* render(
        envelopes,
        envelopes.length === 0
          ? Effect.forEach(
              all
                ? presentation.emptyState({
                    subject: 'no envelopes',
                    scope,
                    next: { command: 'notre envelopes create --thread <thread> --op <operation>', why: 'approves one operation for a while' },
                  })
                : presentation.emptyState({ subject: 'no active envelopes', scope, next: { command: 'notre envelopes list --all', why: 'shows ended ones' } }),
              line => out.line(line),
              { discard: true },
            )
          : Effect.forEach(blocks(envelopes.map(envelope => envelopeBlock(envelope, width))), line => out.line(line), { discard: true }),
      )
    }),
})
