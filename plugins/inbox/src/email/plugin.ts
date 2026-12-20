import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { invoke, Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { NotificationRoutes, notifyPublish, type RouteOutcome } from '@notrecode/runtime-contracts/notifications'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { migrate } from '@notrecode/storage'
import { threadsGet } from '@notrecode/threads/contracts'
import { Clock, Effect, type Redacted, Semaphore } from 'effect'
import { SqlClient } from 'effect/sql'
import { makeEmailOutbox, migrations, type OutboxEntry } from './store.ts'
import { Smtp, type SmtpConnect, type SmtpMessage, type SmtpSecurity } from './smtp.ts'

/** The channel id the router decides and Settings › Notification rules draws a column for. */
export const emailChannel = 'email'

export interface EmailOptions {
  readonly smtp: {
    readonly host: string
    readonly port: number
    readonly security: SmtpSecurity
    readonly username?: string | undefined
  }
  /** The SMTP password, read per send so a rotated secret takes effect without a restart; absent without AUTH. */
  readonly password?: Effect.Effect<Redacted.Redacted<string>, unknown> | undefined
  /** The `From:` header, e.g. `notrecode <bot@example.com>`. */
  readonly from: string
  /** Who gets mail at which address: a person without an entry gets none, whatever their rules say. */
  readonly recipients: Readonly<Record<string, string>>
  /** `each`: one mail per notification; `digest`: one mail per person gathering what arrived in `digestMillis`. */
  readonly mode: 'each' | 'digest'
  readonly digestMillis: number
  /** The page a mail links to (the installation's web address); without it the mail names no link. */
  readonly link?: string | undefined
  readonly connect: SmtpConnect
  /** How often held and queued mail is looked at again. Default one minute. */
  readonly tickMillis?: number | undefined
}

/** The router's answer for one person on the email channel, or `undefined` when it named nobody by that id. */
const emailDecisionOf = (outcome: RouteOutcome, participant: string) => {
  if (outcome._tag !== 'Routed') return undefined
  return outcome.recipients.find(recipient => recipient.participant.id === participant)?.channels.find(decision => decision.channel === emailChannel)
}

/**
 * The mail text: the title and the subject's label, the same two things the desktop notifier and a phone push show,
 * and never the event's body, payload, subject id or a token. The row itself is one click away in the inbox.
 */
export class EmailText {
  static readonly one = (entry: Pick<OutboxEntry, 'title' | 'label'>, link: string | undefined): Pick<SmtpMessage, 'subject' | 'text'> => ({
    subject: entry.title,
    text: [entry.title, ...(entry.label === null ? [] : [entry.label]), '', ...EmailText.footer(link)].join('\n'),
  })

  static readonly digest = (entries: ReadonlyArray<Pick<OutboxEntry, 'title' | 'label'>>, link: string | undefined): Pick<SmtpMessage, 'subject' | 'text'> => ({
    subject: entries.length === 1 ? (entries[0]?.title ?? 'A notification') : `${String(entries.length)} notifications from notrecode`,
    text: [...entries.map(entry => `- ${entry.title}${entry.label === null ? '' : ` (${entry.label})`}`), '', ...EmailText.footer(link)].join('\n'),
  })

  private static readonly footer = (link: string | undefined) => [
    ...(link === undefined ? ['Open notrecode to see the details.'] : [`Open notrecode to see the details: ${link}`]),
    'You get this mail because your Notification rules send these notifications to email; change that in Settings › Notification rules.',
  ]
}

/** The background reader's identity when it asks the router again: an in-process service, never a caller's grant. */
const outboxInvocation: Invocation = { participant: { id: 'email', kind: 'service' }, scope: {}, correlationId: 'email-outbox' }

/**
 * Whether one person may read the thread an event is about, asked as that person, the same check the inbox makes before
 * it records a row for them. The router resolves who an audience names but not who may read the thread, so without it
 * a mail could carry the title of a thread its recipient cannot open. Any failure answers no: a mail is never the
 * fallback for a check that could not run.
 */
const readable = (input: { readonly participant: string; readonly thread: string | null; readonly invocation: Invocation }) =>
  input.thread === null
    ? Effect.succeed(true)
    : invoke(threadsGet, { thread: input.thread }).pipe(
        Effect.as(true),
        withInvocation({ ...input.invocation, participant: { id: input.participant, kind: 'human' } }),
        Effect.catchCause(() => Effect.succeed(false)),
      )

/**
 * Email delivery (VISION §6.5): an opt-in channel. A center event the inbox accepted is asked about once more for the
 * email channel, per recipient; the router answers from the person's rules, where email stays off until they turn it on
 * for a kind, and from their quiet hours. A delivered answer queues the mail (sent at once, or gathered into a digest);
 * a quiet-hours answer holds it until the router lets it through; any other answer sends nothing. Each mail is one
 * SMTP submission to the relay configured in `inbox.config.email`.
 */
export const emailPlugin = (options: EmailOptions) =>
  definePlugin({
    id: 'email',
    version: '0.1.0',
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'email', migrations })
      const outbox = makeEmailOutbox({ sql })
      const handle = yield* KernelHandle
      const lock = yield* Semaphore.make(1)
      const tickMillis = options.tickMillis ?? 60_000

      const send = (to: string, content: Pick<SmtpMessage, 'subject' | 'text'>) =>
        Effect.gen(function* () {
          const password = options.password === undefined ? undefined : yield* options.password
          const now = yield* Clock.currentTimeMillis
          yield* Smtp.send({
            connect: options.connect,
            server: { ...options.smtp, password },
            message: { from: options.from, to, ...content },
            now: new Date(now),
            messageId: `${WallClock.randomId()}@notrecode`,
          })
        })

      /** The router's answer for one held row, asked as an in-process call so a person's own rules decide it. */
      const reask = (entry: OutboxEntry) =>
        NotificationRoutes.route({
          audience: { _tag: 'Participant', participant: entry.participant },
          kind: entry.kind,
          severity: entry.severity,
          subject: entry.subject,
          channels: [emailChannel],
        }).pipe(
          Effect.map(outcome => emailDecisionOf(outcome, entry.participant)),
          Effect.provideService(CallerGrant, undefined),
          withInvocation(outboxInvocation),
        )

      /** One pass: release or drop what quiet hours held, then send what is due. Never two passes at once. */
      const flush = lock.withPermits(1)(
        Effect.gen(function* () {
          const kernel = yield* handle.ready
          const now = yield* Clock.currentTimeMillis
          for (const entry of yield* outbox.inState('held')) {
            const decision = yield* reask(entry).pipe(Effect.provideService(Kernel, kernel))
            if (decision?.decision === 'suppress' && decision.reason === 'quiet-hours') continue
            yield* outbox.settle({
              participant: entry.participant,
              eventKeys: [entry.eventKey],
              state: decision?.decision === 'deliver' ? 'queued' : 'dropped',
              at: now,
            })
          }
          // Read access is checked again as the mail goes out: a thread unshared while its mail was held mails nobody.
          const queued: Array<OutboxEntry> = []
          for (const entry of yield* outbox.inState('queued')) {
            const allowed = yield* readable({ participant: entry.participant, thread: entry.thread, invocation: outboxInvocation }).pipe(
              Effect.provideService(Kernel, kernel),
            )
            if (allowed) queued.push(entry)
            else yield* outbox.settle({ participant: entry.participant, eventKeys: [entry.eventKey], state: 'dropped', at: now })
          }
          const byPerson = Map.groupBy(queued, entry => entry.participant)
          for (const [participant, entries] of byPerson) {
            const to = options.recipients[participant]
            const keys = entries.map(entry => entry.eventKey)
            if (to === undefined) {
              yield* outbox.settle({ participant, eventKeys: keys, state: 'dropped', at: now })
              continue
            }
            if (options.mode === 'digest') {
              const oldest = Math.min(...entries.map(entry => entry.createdAt))
              if (oldest + options.digestMillis > now) continue
              const sent = yield* Effect.exit(send(to, EmailText.digest(entries, options.link)))
              if (sent._tag === 'Success') yield* outbox.settle({ participant, eventKeys: keys, state: 'sent', at: now })
              else yield* Effect.logWarning('email: a digest was not sent; the next pass retries', { participant, cause: String(sent.cause) })
              continue
            }
            for (const entry of entries) {
              const sent = yield* Effect.exit(send(to, EmailText.one(entry, options.link)))
              if (sent._tag === 'Success') yield* outbox.settle({ participant, eventKeys: [entry.eventKey], state: 'sent', at: now })
              else yield* Effect.logWarning('email: a mail was not sent; the next pass retries', { participant, cause: String(sent.cause) })
            }
          }
          yield* outbox.prune(now)
        }),
      )

      const pass = flush.pipe(Effect.catchCause(cause => Effect.logWarning('email: an outbox pass failed; the next one retries', { cause: String(cause) })))
      yield* Effect.forkScoped(Effect.forever(Effect.delay(pass, tickMillis)))

      return [
        contribute(notifyPublish).observe({
          name: 'email',
          tap: observed => {
            if (observed._tag !== 'Succeeded' || observed.output._tag !== 'Accepted') return Effect.void
            const event = observed.input
            return Effect.gen(function* () {
              // One question for the event's whole audience: the router resolves who it reaches and answers per person.
              const outcome = yield* NotificationRoutes.route({
                audience: event.audience,
                kind: event.kind,
                severity: event.severity,
                subject: { kind: event.subject.kind, id: event.subject.id },
                channels: [emailChannel],
              }).pipe(Effect.provideService(CallerGrant, undefined))
              if (outcome._tag !== 'Routed') return
              const invocation = yield* CurrentInvocation
              const thread = event.subject.thread ?? null
              const at = yield* Clock.currentTimeMillis
              let added = false
              for (const recipient of outcome.recipients) {
                if (options.recipients[recipient.participant.id] === undefined) continue
                const decision = emailDecisionOf(outcome, recipient.participant.id)
                const state =
                  decision?.decision === 'deliver' ? 'queued' : decision?.decision === 'suppress' && decision.reason === 'quiet-hours' ? 'held' : undefined
                if (state === undefined) continue
                if (!(yield* readable({ participant: recipient.participant.id, thread, invocation }))) continue
                added =
                  (yield* outbox.add({
                    participant: recipient.participant.id,
                    eventKey: JSON.stringify([event.producer, event.kind, event.eventId]),
                    kind: event.kind,
                    severity: event.severity,
                    subject: { kind: event.subject.kind, id: event.subject.id },
                    thread,
                    label: event.subject.label ?? null,
                    title: event.title,
                    state,
                    at,
                  })) || added
              }
              // A per-item mail goes now rather than on the next tick; a digest waits for its window.
              if (added && options.mode === 'each') yield* flush
            }).pipe(Effect.catchCause(cause => Effect.logWarning('email: a notification was not queued for mail', { cause: String(cause) })))
          },
        }),
      ]
    }),
  })
