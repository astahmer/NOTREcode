import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, callerRootedAtOwner, CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { invoke, Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { NotificationRoutes, notifyPublish, type RouteOutcome } from '@notrecode/runtime-contracts/notifications'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { migrate } from '@notrecode/storage'
import { threadsGet } from '@notrecode/threads/contracts'
import { Cause, Clock, Effect, Exit, Option, Ref, Result, type Redacted, Semaphore } from 'effect'
import { SqlClient } from 'effect/sql'
import { makeEmailOutbox, migrations, type OutboxEntry } from './store.ts'
import { Smtp, type SmtpConnect, SmtpFailure, type SmtpMessage, type SmtpSecurity, type SmtpVerdict } from './smtp.ts'
import {
  EmailAddressMissing,
  EmailAddressRefused,
  emailOperations,
  emailSetAddress,
  emailStatus,
  EmailStorageFailure,
  emailTest,
  EmailTestTooSoon,
} from './contracts.ts'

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
  /** How long one caller waits between two test mails. Default thirty seconds. */
  readonly testEveryMillis?: number | undefined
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

  /** The test a person sends themselves: labelled as one, so nobody reads it as a notification that happened. */
  static readonly test = (link: string | undefined): Pick<SmtpMessage, 'subject' | 'text'> => ({
    subject: 'Test notification from notrecode',
    text: ['This is a test mail from Settings › Notifications › Email. Nothing else happened.', '', ...(link === undefined ? [] : [`notrecode: ${link}`])].join(
      '\n',
    ),
  })

  private static readonly footer = (link: string | undefined) => [
    ...(link === undefined ? ['Open notrecode to see the details.'] : [`Open notrecode to see the details: ${link}`]),
    'You get this mail because your Notification rules send these notifications to email; change that in Settings › Notification rules.',
  ]
}

/** The background reader's identity when it asks the router again: an in-process service, never a caller's grant. */
const outboxInvocation: Invocation = { participant: { id: 'email', kind: 'service' }, scope: {}, correlationId: 'email-outbox' }

/**
 * The same reader, under the installation the router named the person with when the event arrived (M51): the router
 * reads a Participant audience's installation from the invocation, so asking without it would weigh another set of
 * rules and quiet hours than the ones that held the mail. A row from before M51 has none and is asked as before.
 */
const reaskInvocation = (installation: string | null): Invocation =>
  installation === null ? outboxInvocation : { ...outboxInvocation, participant: { ...outboxInvocation.participant, installation } }

/** How many refused mails Settings lists: enough to see a pattern, never a scroll of the same answer. */
const failedShown = 20

/** The relay's answer as Settings shows it, bounded so a chatty relay cannot fill the row. */
const refusalOf = (failure: unknown): string =>
  (failure instanceof SmtpFailure ? failure.message : failure instanceof Error ? failure.message : String(failure)).slice(0, 300)

/** What a send's failure means; anything but the relay's own answer (a defect, a password lookup) is worth another pass. */
const verdictOf = (failure: unknown): SmtpVerdict => (failure instanceof SmtpFailure ? Smtp.verdict(failure) : 'later')

/**
 * The longest the outbox waits before asking a relay that refused the server settings again. It doubles from one tick,
 * so a relay that is down for a moment is asked again soon and a wrong password is not knocked on every minute, and
 * stops at an hour; saving new settings reloads the plugin and asks at once.
 */
const relayBackoffCap = 60 * 60_000

/** What a member reads about a relay problem: the relay's answer is the owner's to read and act on. */
const relayProblemForMembers = 'the mail server refuses this installation’s settings; the owner has to fix them in Settings › Notifications › Email'

/** The relay problem as the outbox keeps it: the status answer, and how many tries in a row it refused. */
interface RelayState {
  readonly reason: string
  readonly at: number
  readonly retryAt: number
  readonly failures: number
}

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
    operations: emailOperations,
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'email', migrations })
      const outbox = makeEmailOutbox({ sql })
      const handle = yield* KernelHandle
      const lock = yield* Semaphore.make(1)
      const tickMillis = options.tickMillis ?? 60_000
      // Kept in memory: a restart or a settings change (which reloads this plugin) asks the relay again at once.
      const relay = yield* Ref.make<RelayState | null>(null)
      const testEveryMillis = options.testEveryMillis ?? 30_000
      /** When each caller last sent a test mail: in memory, as a restart is no flood. */
      const lastTest = yield* Ref.make<ReadonlyMap<string, number>>(new Map())

      /** The relay refused the server settings: hold everyone's mail and wait twice as long as last time. */
      const relayRefused = (reason: string, at: number) =>
        Effect.flatMap(
          Ref.updateAndGet(relay, previous => {
            const failures = (previous?.failures ?? 0) + 1
            return { reason, at, failures, retryAt: at + Math.min(tickMillis * 2 ** failures, relayBackoffCap) }
          }),
          state =>
            Effect.logWarning('email: the relay refuses the server settings; mail stays queued until they change or the next try', {
              reason,
              retryAt: state?.retryAt,
            }),
        )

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
          withInvocation(reaskInvocation(entry.installation)),
        )

      /**
       * One submission's outcome on its rows, and whether the pass goes on. `sent`; `failed` with the relay's answer when
       * it refused this mail for good (M51: a 5xx at RCPT or DATA is retried forever otherwise, the same refusal every
       * minute and nothing in Settings to say why); left queued for the next pass when the refusal is for now (a 4xx, a
       * dropped connection); left queued and the pass stopped when the relay refuses the server settings (a 5xx at AUTH
       * or MAIL FROM): every other mail would get the same answer, and marking them failed would lose them to a typo in
       * a password. Taken as an `Exit`, so a send that dies (a connector bug, a password lookup that throws) is this one
       * mail's problem, retried like a refusal for now, and the pass goes on to everyone else's mail.
       */
      const settleSent = (input: {
        readonly participant: string
        readonly eventKeys: ReadonlyArray<string>
        readonly sent: Exit.Exit<void, unknown>
        readonly at: number
      }): Effect.Effect<'go' | 'stop', unknown> =>
        Effect.gen(function* () {
          if (Exit.isSuccess(input.sent)) {
            yield* Ref.set(relay, null)
            yield* outbox.settle({ participant: input.participant, eventKeys: input.eventKeys, state: 'sent', at: input.at })
            return 'go'
          }
          const failure = Cause.findErrorOption(input.sent.cause)
          const reason = refusalOf(Option.isSome(failure) ? failure.value : Cause.squash(input.sent.cause))
          const verdict = Option.isSome(failure) ? verdictOf(failure.value) : 'later'
          if (verdict === 'relay') {
            yield* relayRefused(reason, input.at)
            return 'stop'
          }
          if (verdict === 'mail') {
            yield* outbox.settle({ participant: input.participant, eventKeys: input.eventKeys, state: 'failed', reason, at: input.at })
            yield* Effect.logWarning('email: the relay refused a mail for good; it is marked failed and not retried', {
              participant: input.participant,
              reason,
            })
            return 'go'
          }
          yield* Effect.logWarning('email: a mail was not sent; the next pass retries', { participant: input.participant, reason })
          return 'go'
        })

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
          // A relay that refused the server settings is not asked again before its backoff ends; the mail waits queued.
          const problem = yield* Ref.get(relay)
          let stopped = problem !== null && now < problem.retryAt
          for (const [participant, entries] of byPerson) {
            if (stopped) break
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
              stopped = (yield* settleSent({ participant, eventKeys: keys, sent, at: now })) === 'stop'
              continue
            }
            for (const entry of entries) {
              if (stopped) break
              const sent = yield* Effect.exit(send(to, EmailText.one(entry, options.link)))
              stopped = (yield* settleSent({ participant, eventKeys: [entry.eventKey], sent, at: now })) === 'stop'
            }
          }
          yield* outbox.prune(now)
        }),
      )

      const pass = flush.pipe(Effect.catchCause(cause => Effect.logWarning('email: an outbox pass failed; the next one retries', { cause: String(cause) })))
      yield* Effect.forkScoped(Effect.forever(Effect.delay(pass, tickMillis)))

      const storageFailure = (error: unknown) =>
        new EmailStorageFailure({
          message: `the email outbox could not be read or written: ${refusalOf(error)}`,
          hint: 'Check that the installation database is writable (`notre doctor`), then try again.',
        })

      return [
        /**
         * The test a person sends themselves (M51), from Settings › Notifications › Email or `notre inbox email test`:
         * the router is asked what it would do with email for that kind now, the mail goes through the same relay and
         * password a notification uses, and the answer names both. It mails whatever the router says: a person tests
         * the relay before turning email on. A refusal of the address for good is kept with the others so Settings
         * shows it; a refused login or sender is the relay problem every mail shares; a refusal for now is only said.
         */
        contribute(emailTest).impl({
          name: 'smtp',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const participant = invocation.participant.id
              const to = options.recipients[participant]
              if (to === undefined)
                return yield* new EmailAddressMissing({
                  participant,
                  hint: `Add your address for "${participant}" under Settings › Notifications › Email (inbox.email.recipients), then send the test again.`,
                })
              const now = yield* Clock.currentTimeMillis
              // Stamped before the send, so two clicks at once are one test, not two mails.
              const previous = yield* Ref.modify(lastTest, sent => {
                const last = sent.get(participant)
                return last !== undefined && now - last < testEveryMillis ? [last, sent] : [undefined, new Map(sent).set(participant, now)]
              })
              if (previous !== undefined) {
                const retryInSeconds = Math.ceil((previous + testEveryMillis - now) / 1_000)
                return yield* new EmailTestTooSoon({
                  retryInSeconds,
                  hint: `You sent a test mail moments ago; send another in ${String(retryInSeconds)} s.`,
                })
              }
              const testId = `${String(now)}-${WallClock.randomId()}`
              const outcome = yield* NotificationRoutes.route({
                audience: { _tag: 'Caller' },
                kind: input.kind ?? '*',
                severity: 'info',
                subject: { kind: 'test', id: testId },
                channels: [emailChannel],
              }).pipe(Effect.provideService(CallerGrant, undefined))
              const decision = emailDecisionOf(outcome, participant)
              const content = EmailText.test(options.link)
              const sent = yield* Effect.result(send(to, content))
              const reason = Result.isSuccess(sent) ? null : refusalOf(sent.failure)
              const failure = Result.isSuccess(sent) ? undefined : verdictOf(sent.failure)
              // Only a refusal of this address for good joins the refused mail Settings lists; a refusal of the server
              // settings is the relay problem the outbox reports too, and a refusal for now is just the answer's.
              if (failure === 'relay') yield* relayRefused(reason ?? '', now)
              if (failure === undefined) yield* Ref.set(relay, null)
              if (failure === undefined || failure === 'mail')
                yield* outbox
                  .add({
                    participant,
                    eventKey: JSON.stringify(['email', 'test', testId]),
                    kind: input.kind ?? 'email.test',
                    severity: 'info',
                    subject: { kind: 'test', id: testId },
                    thread: null,
                    installation: invocation.participant.installation ?? null,
                    label: null,
                    title: content.subject,
                    state: failure === undefined ? 'sent' : 'failed',
                    reason,
                    at: now,
                  })
                  .pipe(Effect.mapError(storageFailure))
              return {
                to,
                state: failure === undefined ? ('sent' as const) : ('failed' as const),
                reason,
                ...(failure === undefined ? {} : { failure }),
                routed: decision === undefined ? null : { decision: decision.decision, reason: decision.reason },
              }
            }),
        }),
        /**
         * The caller's own address (M51), the one piece of `inbox.email` a member writes: `config.set` is the owner's,
         * so this writes one row of `recipients`, keyed by the caller's participant id, through the config plugin by id
         * (the inbox imports no config package). The write runs as the caller, so the history names who made it, without
         * the caller's grant: the grant decided this operation, and the row cannot be anyone else's.
         */
        contribute(emailSetAddress).impl({
          name: 'config',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const participant = (yield* CurrentInvocation).participant.id
              if (participant.includes('.') || participant.length === 0)
                return yield* new EmailAddressRefused({
                  message: `"${participant}" cannot be named as one row of inbox.email.recipients`,
                  hint: 'Ask the owner to add your address under Settings › Notifications › Email.',
                })
              const kernel = yield* Kernel
              const key = `inbox.email.recipients.${participant}`
              const write =
                input.address === null ? kernel.invokeEncoded('config.unset', { key }) : kernel.invokeEncoded('config.set', { key, value: input.address })
              yield* write.pipe(
                Effect.provideService(CallerGrant, undefined),
                Effect.catchCause(cause =>
                  Effect.fail(
                    new EmailAddressRefused({
                      message: `your address was not saved: ${Option.getOrElse(Option.fromNullishOr(Cause.pretty(cause).split('\n')[0]), () => 'the settings store refused it').slice(0, 300)}`,
                      hint: 'Try again; if it keeps failing, ask the owner to check `notre config get inbox.email`.',
                    }),
                  ),
                ),
              )
              return { address: input.address }
            }),
        }),
        /** The caller's own mail state: their address, the mode, and what the relay refused for good and why. */
        contribute(emailStatus).impl({
          name: 'sqlite',
          strength: 'default',
          run: () =>
            Effect.gen(function* () {
              const participant = (yield* CurrentInvocation).participant.id
              const failed = yield* outbox.failedFor(participant, failedShown).pipe(Effect.mapError(storageFailure))
              const problem = yield* Ref.get(relay)
              const owner = yield* callerRootedAtOwner
              return {
                address: options.recipients[participant] ?? null,
                mode: options.mode,
                relay: problem === null ? null : { reason: owner ? problem.reason : relayProblemForMembers, at: problem.at, retryAt: problem.retryAt },
                failed: failed.map(entry => ({
                  title: entry.title,
                  kind: entry.kind,
                  reason: entry.reason ?? 'the relay refused it',
                  at: entry.settledAt ?? entry.createdAt,
                })),
              }
            }),
        }),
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
                    installation: recipient.participant.installation,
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
