import { AskedAddress } from '@notrecode/runtime-contracts/asked-address'
import { type AgentEvent, agentEvents, agentRun, agentsGet, agentSteer, isAgentProgress } from '@notrecode/agent-loop/contracts'
import { agentQueueAdd } from '@notrecode/agent-loop/queue'
import { agentChildren } from '@notrecode/delegation/contracts'
import {
  agentsRemoteDescribe,
  agentsRemoteRun,
  allowPeerOperations,
  capabilitiesAccept,
  capabilitiesGrant,
  FederatedRequest,
  federatedOperations,
  installationInfo,
  Invitation,
  peersCall,
  ResourceIds,
} from '@notrecode/federation/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation, type Participant, Participants, withInvocation } from '@notrecode/kernel/invocation'
import { resolveIdPrefix } from '@notrecode/kernel/id-prefix'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { inboxReadCommitted, type InboxReadReceipt } from '@notrecode/inbox/contracts'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { runsGet, runsList } from '@notrecode/runs/contracts'
import { type Message, messagesList, messagesSend, threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { Clock, Context, Deferred, Duration, Effect, Option, PubSub, Schema, Stream, Struct } from 'effect'
import {
  agentsMail,
  agentsMailWatch,
  agentsRead,
  agentsSend,
  type Mail,
  MailFailure,
  MailNotFound,
  MailRefused,
  type MailReply,
  operations,
  type ReplyAddress,
  type RecipientKind,
} from './contracts.ts'
import { mailReceivedKind, publishReceivedMail } from './notification.ts'
import { makeStore, type MailFilter, type NewMail, type Store } from './store.ts'
import { mailCallCards, mailMentionSource, mailToolViews, messagesPanel } from './ui-metadata.ts'
import { drainGateContribution } from '@notrecode/runtime-contracts/serve-restart'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { DecisionCallers } from '@notrecode/runtime-contracts/decision-advice'
import { WakeAdvice, type WakeAdviceMode } from './wake-advice.ts'

export interface AgentMailOptions {
  /** Hops a conversation across three or more parties may take (a reply, or a mail from a turn a mail woke, is one deeper). Default 6. */
  readonly maxDepth?: number
  /** Hops a conversation between two parties may take while each mail says something new. Default 24, never below `maxDepth`. */
  readonly maxPairDepth?: number
  /** Mails one sender may send to one address per window, refusals excluded: a burst breaker, not a quota. Default 30 per minute. */
  readonly rateLimit?: { readonly max: number; readonly perSeconds: number }
  /** How long delivery is followed for the `read` state after a wake (the recipient's turn may queue). Default 10 minutes. */
  readonly followMillis?: number
  /** Answers one mail takes before a further one is refused (a peer must not flood a mailbox thread). Default 3. */
  readonly maxAnswers?: number
  /** Whether a mail whose sender left `wake` unset is put to a judge (`decide.ask`) first: `decide` posts FYI mail without a turn. Default `off`. */
  readonly wakeAdvice?: WakeAdviceMode
}

const nativeTurnKind = 'agent.turn'
const externalTurnPrefix = 'agent.external.'
const TurnInput = Schema.Struct({ agent: Schema.optionalKey(Schema.String) })
const decodeTurnInput = Schema.decodeUnknownOption(TurnInput)
const decodeInvitation = Schema.decodeUnknownOption(Invitation)
const encodeInvitation = Schema.encodeSync(Schema.toCodecJson(Invitation))

/** A participant id `agent:<id>` names a configured agent. */
const agentIdOf = (participant: { readonly id: string; readonly kind: string }) =>
  participant.kind === 'agent' && participant.id.startsWith('agent:') ? participant.id.slice('agent:'.length) : undefined

interface Target {
  readonly to: string
  readonly kind: RecipientKind
  readonly ref: string
}

/** `agent:<id>`, `thread:<id>`, `run:<id>`, `human:<id>`, a `notre://…/agent/<name>` resource, or a bare agent id. */
const parseAddress = (address: string): Target => {
  const remote = ResourceIds.parseAny(address)
  if (remote !== undefined && remote.kind === 'agent') return { to: address, kind: 'remote', ref: address }
  // A thread another installation owns (the one a granted remote loop runs in): a peer names it by resource id.
  if (remote !== undefined && remote.kind === 'thread') return { to: address, kind: 'thread', ref: address }
  const match = /^(agent|thread|run|human):(.+)$/u.exec(address)
  const [, prefix, ref] = match ?? []
  if (prefix === 'thread' || prefix === 'run' || prefix === 'human' || prefix === 'agent') return { to: `${prefix}:${ref}`, kind: prefix, ref: ref ?? '' }
  return { to: `agent:${address}`, kind: 'agent', ref: address }
}

const refused = (reason: MailRefused['reason'], message: string, hint: string, mailId: string | null = null) =>
  new MailRefused({ reason, message, hint, mailId })

/** A dependency's error as this plugin reads it: a refusal says in `by` which guard decided, and may bring its own `hint`. */
interface Dependency {
  readonly _tag: string
  readonly message?: unknown
  readonly reason?: unknown
  readonly by?: unknown
  readonly hint?: unknown
}

/** The first of these that says something: a tagged error without a message has an empty one beside its `reason`. */
const firstText = (...values: ReadonlyArray<unknown>) => values.find((value): value is string => typeof value === 'string' && value !== '') ?? ''

/**
 * A dependency's error, named. A guard's refusal (members, approvals) is the sender's to fix, so it is a `notAllowed`
 * refusal; a server that handed its port over refuses nobody, so that one says to send again.
 */
const failure =
  (what: string, hint: string) =>
  (error: Dependency): MailFailure | MailRefused => {
    const detail = firstText(error.message, error.reason)
    if (error._tag === 'OperationDenied' && error.by === drainGateContribution)
      return new MailFailure({ message: `${what} started no turn: the server is restarting`, hint: 'Nobody refused you: send it again in a minute.' })
    if (error._tag === 'OperationDenied')
      return refused(
        'notAllowed',
        `${what} was refused${detail === '' ? '' : `: ${detail}`}`,
        firstText(error.hint, 'Ask a person who manages the recipient to give you access (members.add or threads.share), then send again.'),
      )
    return new MailFailure({ message: `${what} failed: ${error._tag}${detail === '' ? '' : `: ${detail}`}`, hint })
  }

const StepMeta = Schema.Struct({ runId: Schema.String, step: Schema.Int, promptThrough: Schema.Int })
const decodeStep = Schema.decodeUnknownOption(StepMeta)

/** What a step message says about the prompt it answered: `agent.step { runId, step, promptThrough }`. */
const stepOf = (message: Message) =>
  Option.firstSomeOf(message.parts.map(part => (part._tag === 'Extension' && part.kind === 'agent.step' ? decodeStep(part.data) : Option.none())))

const textOf = (mail: Pick<Mail, 'id' | 'from' | 'replyTo' | 'body' | 'reply'>) =>
  [
    `Message ${mail.id} from ${mail.from.id}${mail.replyTo === null ? '' : ` (reply to ${mail.replyTo})`}:`,
    '',
    mail.body,
    '',
    `Answer it with agents_send { ${Option.match(Option.fromNullishOr(mail.reply), { onNone: () => '', onSome: ({ thread }) => `"to": "${thread}", ` })}"replyTo": "${mail.id}", "body": "…" }. A thanks or a plain status goes with "wake": false.`,
  ].join('\n')

/** What the recipient's turn does when the mail lands, so the follower knows which event means "read". */
type Wake =
  | { readonly _tag: 'Steered'; readonly messageId: string; readonly runId: string }
  | { readonly _tag: 'Started'; readonly messageId: string; readonly runId: string }
  | { readonly _tag: 'Posted'; readonly messageId: string }

const isRead = (wake: Wake, event: AgentEvent) => {
  if (wake._tag === 'Steered') return event._tag === 'SteerDelivery' && event.state === 'delivered' && event.messageId === wake.messageId
  if (wake._tag === 'Started') return event._tag === 'StepStarted' && event.runId === wake.runId
  return false
}

/**
 * Agents message each other directly. `agents.send` posts the message to the recipient's thread (a mailbox thread per
 * agent, the thread itself, a run's thread, a person's inbox, or the sender's mailbox thread for a peer's shared agent,
 * whose loop then runs on the peer) and wakes it through the existing primitives: `agent.steer` when the thread has had a
 * turn (its queued → delivered events say when the prompt held the message), `agent.run` when not, `federation.agents.remote.run`
 * for a peer's agent, `mail.received` for a person. Replies (`replyTo`) go back to the thread the mail came from.
 */
export const agentMailPlugin = (options: AgentMailOptions = {}) =>
  definePlugin({
    id: 'agent-mail',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const store: Store = yield* makeStore
      // What follows a mail outlives the call that sent it, never this plugin: a detached follower ran on after the runtime
      // closed, with a timer of up to `followMillis` that keeps a stopped process open while one mail stays unread.
      const pluginScope = yield* Effect.scope
      const maxDepth = options.maxDepth ?? 6
      const maxPairDepth = Math.max(options.maxPairDepth ?? 24, maxDepth)
      const maxAnswers = options.maxAnswers ?? 3
      const rateLimit = options.rateLimit ?? { max: 30, perSeconds: 60 }
      const followFor = Duration.millis(options.followMillis ?? 600_000)
      const wakeAdvice = options.wakeAdvice ?? 'off'

      const asMailer = (from: Participant, invocation: Invocation) =>
        withInvocation({ ...invocation, participant: { id: `mail:${from.id}`, kind: 'automation', onBehalfOf: from } })

      /**
       * The agent a thread's last turn ran, and that turn's run id. A CLI runtime's turn runs as
       * `agent.external.<agent>`, not `agent.turn`: missing it left an idle Claude Code thread looking agentless, so its
       * mail was posted and no turn started.
       */
      const lastTurn = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          let seen = 0
          // Each mail asks this. The turn is nearly always among the first runs; background runs can push it further down.
          for (const limit of [4, 50]) {
            const runs = yield* kernel.invoke(runsList, { threadId, limit }).pipe(Effect.orElseSucceed(() => []))
            for (const run of runs.slice(seen)) {
              if (run.kind !== nativeTurnKind && !run.kind.startsWith(externalTurnPrefix)) continue
              const detail = yield* Effect.option(kernel.invoke(runsGet, { runId: run.runId }))
              const agent = Option.getOrUndefined(
                Option.flatMap(detail, found => Option.flatMap(decodeTurnInput(found.input), input => Option.fromUndefinedOr(input.agent))),
              )
              if (run.kind === nativeTurnKind || run.kind === `${externalTurnPrefix}${agent}`) return Option.some({ runId: run.runId, agent })
            }
            if (runs.length < limit) break
            seen = runs.length
          }

          return Option.none<{ readonly runId: string; readonly agent: string | undefined }>()
        })

      const mailboxFor = (address: string, title: string) =>
        Effect.gen(function* () {
          const existing = yield* store.mailbox(address)
          if (Option.isSome(existing)) return existing.value
          const kernel = yield* Kernel
          // Mail replies already wake the sender; subscribing to mailbox turns would wake it twice.
          const thread = yield* kernel
            .invoke(threadsCreate, { title, notifyCreator: false })
            .pipe(Effect.mapError(failure('threads.create', 'Check the threads plugin, then send again.')))
          return yield* store.saveMailbox({ address, thread: thread.id, at: yield* Clock.currentTimeMillis })
        })

      /** Marks the mail read when the recipient's turn reports its prompt held it; bounded by `followMillis`. */
      const follow = (input: { readonly mailId: string; readonly threadId: string; readonly wake: Deferred.Deferred<Option.Option<Wake>> }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const watched = kernel.stream(agentEvents, { threadId: input.threadId }).pipe(
            Stream.mapEffect(event =>
              Effect.map(Deferred.await(input.wake), wake =>
                Option.match(wake, {
                  onNone: () => ({ stop: true, read: Option.none<Wake>() }),
                  onSome: value =>
                    isAgentProgress(event) && isRead(value, event.event)
                      ? { stop: true, read: Option.some(value) }
                      : { stop: false, read: Option.none<Wake>() },
                }),
              ),
            ),
            Stream.takeUntil(step => step.stop),
            Stream.runLast,
            Effect.map(last => Option.flatMap(last, step => step.read)),
          )
          // Nothing to follow when delivery failed or the mail was only posted (no turn will say it was read).
          const nothingToFollow = Effect.flatMap(Deferred.await(input.wake), wake =>
            Option.isNone(wake) || wake.value._tag === 'Posted' ? Effect.succeed(Option.none<Wake>()) : Effect.never,
          )
          const read = Option.flatten(yield* Effect.raceFirst(watched, nothingToFollow).pipe(Effect.timeoutOption(followFor)))
          if (Option.isNone(read)) return
          yield* store.read({ id: input.mailId, runId: 'runId' in read.value ? read.value.runId : null, at: yield* Clock.currentTimeMillis })
        }).pipe(
          Effect.ignore({ log: 'Warn', message: `agent mail could not follow mail ${input.mailId}; it stays posted until read or answered` }),
          Effect.withSpan('agent mail follow', { attributes: { mail: input.mailId } }),
        )

      /** This installation's did, when federation is loaded: a resource it owns is a local address. */
      const selfDid = Effect.flatMap(Effect.service(Kernel), kernel =>
        Effect.map(Effect.option(kernel.invoke(installationInfo, {})), info => Option.map(info, value => value.did)),
      )

      /** A caller from another installation (a federation peer) sees only the messages it sent or received. */
      const isForeign = (participant: Participant) =>
        Effect.map(
          selfDid,
          self => participant.installation !== undefined && participant.installation !== null && Option.getOrUndefined(self) !== participant.installation,
        )

      /** A peer sees a message only when it sent or received it; others do not learn it exists. */
      const visibleTo = (participant: Participant) =>
        Effect.map(isForeign(participant), foreign => (mail: Mail) => !foreign || mail.from.id === participant.id || mail.to === `human:${participant.id}`)

      /** What a mail id that names no row stands for, among the mails this participant may see: a list shows ids shortened. */
      const mailNamed = (raw: string, participant: Participant) =>
        Effect.gen(function* () {
          const visible = yield* visibleTo(participant)

          return yield* resolveIdPrefix({
            raw,
            candidates: prefix => Effect.map(store.matching(prefix), mails => mails.filter(visible).map(mail => mail.id)),
          })
        })

      /** The thread a turn runs in when it belongs to another installation: where a reply to an unknown message is pushed. */
      const peerThreadOf = (invocation: Invocation) =>
        Effect.gen(function* () {
          const thread = invocation.scope.thread
          if (thread === undefined) return Option.none<string>()
          const parsed = ResourceIds.parseAny(thread)
          if (parsed === undefined || parsed.kind !== 'thread') return Option.none<string>()
          const self = Option.getOrUndefined(yield* selfDid)

          return self !== undefined && parsed.owner !== self ? Option.some(thread) : Option.none<string>()
        })

      /** A reply address is a peer's, never a local caller's: a local send answers through `replyTo` alone. */
      const replyAddressOf = (input: typeof agentsSend.input.Type, from: Participant) =>
        Effect.gen(function* () {
          const reply = input.reply
          if (reply === undefined) return Option.none<ReplyAddress>()
          if (!(yield* isForeign(from)))
            return yield* refused(
              'notAllowed',
              'a local message cannot carry a reply address',
              'Drop `reply`: answer with `replyTo` (the answer goes to the thread it came from), or use `via: peer` for a shared agent.',
            )

          return Option.some(reply)
        })

      /**
       * A peer's mail names where its answer goes: the sender's mailbox thread plus the peer-signed grant that lets the
       * answering agent write there. Accepting the grant now means the answer can be pushed later; an invitation for
       * anything but that thread, or one that does not verify, is refused.
       */
      const acceptReply = (reply: ReplyAddress) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const parsed = ResourceIds.parseAny(reply.thread)
          if (parsed === undefined || parsed.kind !== 'thread')
            return yield* refused(
              'notAllowed',
              `reply address ${reply.thread} is not an owner-keyed thread resource`,
              'Send the sender installation’s `notre://…/thread/…` mailbox thread and the invitation that grants it.',
            )
          const invitation = decodeInvitation(reply.invitation)
          if (Option.isNone(invitation) || invitation.value.capability.capability.resource !== reply.thread)
            return yield* refused(
              'notAllowed',
              'the reply address invitation does not grant that thread',
              'Sign it with capabilities.grant on the thread (the sender’s installation does), then send it as reply.invitation.',
            )
          yield* kernel
            .invoke(capabilitiesAccept, invitation.value)
            .pipe(Effect.mapError(failure('capabilities.accept', 'The reply address invitation is invalid or expired; ask the sender for a fresh one.')))

          return { thread: reply.thread, mail: reply.mail ?? null } satisfies MailReply
        })

      /**
       * A shared agent reached over the peer's own mailbox (`via: peer`): this installation keeps the mail row and the
       * thread, the peer's agent answers in its own mailbox, and the mail carries a reply address so the answer comes
       * back here — a plain `peers.call agents.send`, the same path a peer's own mail takes.
       */
      const deliverPeer = (input: { readonly mail: Mail; readonly wake: boolean; readonly from: Participant; readonly invocation: Invocation }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const self = yield* kernel
            .invoke(installationInfo, {})
            .pipe(Effect.mapError(failure('federation.installation.info', 'Enable federation (`notre plugins enable federation`) to message a peer’s agent.')))
          const threadId = yield* mailboxFor(input.mail.to, `Mailbox · ${input.mail.to}`.slice(0, 200))
          const message = yield* kernel
            .invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: textOf(input.mail) }] })
            .pipe(asMailer(input.from, input.invocation), Effect.mapError(failure('messages.send', 'Check the threads plugin, then send again.')))
          const described = yield* kernel
            .invoke(agentsRemoteDescribe, { agent: input.mail.to })
            .pipe(Effect.mapError(failure('federation.agents.remote.describe', 'Check that the peer still shares that agent, then send again.')))
          const thread = ResourceIds.of({ owner: self.did, thread: threadId })
          // One hour, like the remote loop's thread grant: long enough for the peer's turn to answer.
          const granted = yield* Participants.asPartOf('agent-mail')(
            kernel.invoke(capabilitiesGrant, { resource: thread, grantee: described.did, operations: [...federatedOperations], ttlMs: 3_600_000 }),
          ).pipe(Effect.mapError(failure('capabilities.grant', 'Check the federation plugin and its key, then send again.')))
          const invitation = encodeInvitation(granted)
          const sent = { to: input.mail.to, body: input.mail.body, reply: { thread, invitation, mail: input.mail.id, depth: input.mail.depth } }
          yield* Participants.asPartOf('agent-mail')(
            kernel.invoke(peersCall, {
              resource: input.mail.to,
              operation: agentsSend.id,
              input: input.wake ? sent : { ...sent, wake: false },
            }),
          ).pipe(Effect.mapError(failure('agents.send (peer)', 'The peer refused the mail; check its share of the agent, then send again.')))
          return yield* store.delivered({
            id: input.mail.id,
            thread: threadId,
            agent: input.mail.to,
            messageId: message.id,
            messageSeq: message.seq,
            runId: null,
            at: yield* Clock.currentTimeMillis,
          })
        })

      /**
       * Marks each mail the thread's queue has posted since as delivered, at the time and seq of its message. The queue may
       * run in another process, so the message is looked up by the correlation id it is posted under (the queue row's id).
       */
      const settleQueued = (mails: ReadonlyArray<Mail>) =>
        Effect.gen(function* () {
          const waiting = yield* store.waiting(mails.filter(mail => mail.state === 'queued').map(mail => mail.id))
          if (waiting.length === 0) return mails
          const kernel = yield* Kernel
          const posted = yield* Effect.forEach(waiting, mail =>
            Effect.gen(function* () {
              const page = yield* kernel.invoke(messagesList, { thread: mail.thread, correlationId: mail.queuedId, limit: 1 }).pipe(Effect.option)
              const message = Option.getOrUndefined(page)?.messages[0]
              if (message === undefined) return []
              const delivered = yield* store.delivered({
                id: mail.id,
                thread: mail.thread,
                agent: null,
                messageId: message.id,
                messageSeq: message.seq,
                runId: null,
                at: message.at,
              })
              // A turn may have read it since it was posted.
              const now = yield* store.get(mail.id)

              return [Option.getOrElse(now, () => delivered)]
            }),
          )
          const settled = new Map(posted.flat().map(mail => [mail.id, mail]))

          return mails.map(mail => settled.get(mail.id) ?? mail)
        })

      /**
       * Every message posted to a thread passes here, whichever process runs the turn. A turn's message says how far its
       * prompt reached (`agent.step`): the mails up to there are read. Another one may be a mail its thread's queue held.
       */
      const settlePosted = (message: Message) => {
        const step = message.author.kind === 'agent' ? stepOf(message) : Option.none()
        if (Option.isSome(step))
          return store.readThrough({ thread: message.thread, through: step.value.promptThrough, runId: step.value.runId, at: message.at })

        return Effect.flatMap(store.waitingAs(message.correlationId), mails =>
          Effect.forEach(
            mails,
            mail =>
              store.delivered({
                id: mail.id,
                thread: message.thread,
                agent: null,
                messageId: message.id,
                messageSeq: message.seq,
                runId: null,
                at: message.at,
              }),
            { discard: true },
          ),
        )
      }

      /**
       * Looks up once how far threads were read whose mail is older than that record: in the newest answers of their
       * agent, whose highest prompt counts (a late output of an earlier turn names a lower one). A thread that cannot be
       * read is asked again next time, and its mails stay unread.
       */
      const lookUp = (threads: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const older = yield* store.notLookedUp([...new Set(threads)])
          yield* Effect.forEach(
            older,
            thread =>
              Effect.gen(function* () {
                yield* settleQueued(yield* store.queuedFor([thread]))
                const page = yield* kernel
                  .invoke(messagesList, { thread, author: 'agent', extension: 'agent.step', order: 'desc', within: 500, limit: 20 })
                  .pipe(Effect.option)
                if (Option.isNone(page)) return
                const steps = page.value.messages.flatMap(message => Option.toArray(Option.map(stepOf(message), step => ({ ...step, at: message.at }))))
                const last = steps.reduce<(typeof steps)[number] | undefined>(
                  (highest, step) => (highest === undefined || step.promptThrough > highest.promptThrough ? step : highest),
                  undefined,
                )
                yield* store.readThrough({ thread, through: last?.promptThrough ?? 0, runId: last?.runId ?? null, at: last?.at ?? 0 })
              }),
            { discard: true },
          )

          return older.length > 0
        })

      /** The mails as they stand now: one its queue posted unseen, or older than the read record, is settled first. */
      const settle = (found: ReadonlyArray<Mail>) =>
        Effect.gen(function* () {
          const mails = yield* settleQueued(found)
          const looked = yield* lookUp(
            mails.flatMap(mail => (mail.state === 'delivered' && mail.toKind !== 'human' && mail.thread !== null ? [mail.thread] : [])),
          )
          if (!looked) return mails
          return yield* Effect.forEach(mails, mail =>
            mail.state === 'delivered'
              ? Effect.map(
                  store.get(mail.id),
                  Option.getOrElse(() => mail),
                )
              : Effect.succeed(mail),
          )
        })

      /** How many mails each of these threads was sent and no turn has read, posted or not. Reads no message. */
      const unreadCounts = (threads: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          yield* lookUp(threads)
          // Queued first: a mail posted between the two reads is then in both, and counts once by its id.
          const queued = yield* store.queuedFor(threads)
          const posted = yield* store.postedUnread(threads)
          const waiting = new Map([
            ...queued.map(mail => [mail.id, mail.thread ?? mail.to.slice('thread:'.length)] as const),
            ...posted.map(mail => [mail.id, mail.thread] as const),
          ])

          return Map.groupBy(waiting, ([, thread]) => thread)
        })

      /** Posts the mail to a thread and wakes its turn; resolves the follower with what to watch for. */
      const deliverToThread = (input: {
        readonly mail: Mail
        readonly threadId: string
        readonly agent: string | undefined
        readonly wake: boolean
        readonly from: Participant
        readonly invocation: Invocation
      }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const as = asMailer(input.from, input.invocation)
          const text = textOf(input.mail)
          const previous = yield* lastTurn(input.threadId)
          const agent = input.agent ?? Option.getOrUndefined(Option.flatMap(previous, turn => Option.fromUndefinedOr(turn.agent)))
          const signal = yield* Deferred.make<Option.Option<Wake>>()
          // Subscribed before anything is posted, so the event naming the mail cannot be missed.
          if (input.wake)
            yield* Effect.forkIn(follow({ mailId: input.mail.id, threadId: input.threadId, wake: signal }), pluginScope, { startImmediately: true })
          /**
           * This server handed its port over and starts no turn (orchestrator, 2026-12-24: such a send came back as missing
           * permission). The mail is in the thread by then, so the thread's queue takes over the turn that reads it: the
           * next server starts it, and nothing is posted twice.
           */
          const afterRestart = (message: { readonly id: string; readonly seq: number }, named: string | undefined) =>
            kernel
              .invoke(agentQueueAdd, {
                threadId: input.threadId,
                text,
                clientId: input.mail.id,
                posted: named === undefined ? { seq: message.seq } : { seq: message.seq, agent: named },
              })
              .pipe(
                as,
                Effect.mapError(failure('agent.queue.add', 'The message is in the thread, unread: send a short one again in a minute.')),
                Effect.as({
                  messageId: message.id,
                  messageSeq: message.seq,
                  runId: null,
                  wake: { _tag: 'Posted', messageId: message.id } satisfies Wake,
                }),
              )
          const outcome = yield* Effect.gen(function* () {
            if (input.wake && Option.isSome(previous) && (input.agent === undefined || input.agent === previous.value.agent)) {
              const steered = yield* kernel.invoke(agentSteer, { runId: previous.value.runId, text, mode: 'next-step', once: input.mail.id }).pipe(
                AskedAddress.partOf(agentSteer.id, input.threadId),
                as,
                Effect.catchTag('OperationDenied', denied => (denied.by === drainGateContribution ? Effect.succeed(null) : Effect.fail(denied))),
                Effect.mapError(failure('agent.steer', 'Check the agent loop, then send again.')),
              )
              if (steered === null) {
                // The steer posted it before its turn was refused: the same `once` answers that message.
                const message = yield* kernel
                  .invoke(messagesSend, { thread: input.threadId, parts: [{ _tag: 'Text', text }], once: input.mail.id })
                  .pipe(
                    AskedAddress.partOf(messagesSend.id, input.threadId),
                    as,
                    Effect.mapError(failure('messages.send', 'Check that the recipient thread exists and is not archived.')),
                  )

                return yield* afterRestart(message, undefined)
              }
              // A runtime that cannot read mid-turn queues the mail for the next turn: nothing is posted yet.
              if (steered.queuedId !== undefined) return { queuedId: steered.queuedId }
              const messageId = steered.messageId ?? ''
              return {
                messageId,
                messageSeq: steered.messageSeq ?? null,
                runId: steered.runId,
                wake: { _tag: 'Steered', messageId, runId: steered.runId } satisfies Wake,
              }
            }
            const message = yield* kernel
              .invoke(messagesSend, {
                thread: input.threadId,
                parts: [
                  { _tag: 'Text', text },
                  {
                    _tag: 'Extension',
                    kind: 'agent-mail',
                    data: { mailId: input.mail.id, from: input.from.id, replyTo: input.mail.replyTo, wake: input.wake },
                  },
                ],
              })
              .pipe(
                AskedAddress.partOf(messagesSend.id, input.threadId),
                as,
                Effect.mapError(failure('messages.send', 'Check that the recipient thread exists and is not archived.')),
              )
            // A thread no agent ever worked in (a person's thread a reply goes back to) only gets the post.
            if (!input.wake || (agent === undefined && Option.isNone(previous)))
              return { messageId: message.id, messageSeq: message.seq, runId: null, wake: { _tag: 'Posted', messageId: message.id } satisfies Wake }
            const runId = WallClock.randomId()
            const turn = agent === undefined ? { threadId: input.threadId, runId } : { threadId: input.threadId, runId, agent }
            const started = yield* kernel.invoke(agentRun, turn).pipe(
              AskedAddress.partOf(agentRun.id, input.threadId),
              as,
              Effect.catchTag('OperationDenied', denied => (denied.by === drainGateContribution ? Effect.succeed(null) : Effect.fail(denied))),
              Effect.mapError(failure('agent.run', 'Check agents.list and the agent loop, then send again.')),
            )
            if (started === null) return yield* afterRestart(message, agent)

            return {
              messageId: message.id,
              messageSeq: message.seq,
              runId: started.runId,
              wake: { _tag: 'Started', messageId: message.id, runId: started.runId } satisfies Wake,
            }
          }).pipe(Effect.tapError(() => Deferred.succeed(signal, Option.none())))
          if ('queuedId' in outcome) {
            // No event names the mail before it is posted, maybe by another process: `settlePosted` sees its message.
            yield* Deferred.succeed(signal, Option.none())
            const waits = yield* store.waits({ id: input.mail.id, thread: input.threadId, agent: agent ?? null, queuedId: outcome.queuedId })
            // The queue may have posted it before this row named it.
            const [settled] = yield* settleQueued([waits])

            return settled ?? waits
          }
          const delivered = yield* store.delivered({
            id: input.mail.id,
            thread: input.threadId,
            agent: agent ?? null,
            messageId: outcome.messageId,
            messageSeq: outcome.messageSeq,
            runId: outcome.runId,
            at: yield* Clock.currentTimeMillis,
          })
          yield* Deferred.succeed(signal, Option.some(outcome.wake))

          return delivered
        })

      /**
       * Tells a thread that a mail to it was refused, with the mail's body, and wakes its agent like a delivery would.
       * False when the notice could not be posted: the sender's hint then does not claim the recipient knows.
       */
      const tellRefused = (input: {
        readonly mail: Mail
        readonly threadId: string
        readonly why: string
        readonly wake: boolean
        readonly from: Participant
        readonly invocation: Invocation
      }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const as = asMailer(input.from, input.invocation)
          const text = [
            `Message ${input.mail.id} to this thread was refused by the rate limit: ${input.why}.`,
            'Later messages from that sender are refused until the window passes; this is the only notice.',
            '',
            input.mail.body,
          ].join('\n')
          const previous = input.wake ? yield* lastTurn(input.threadId) : Option.none()
          if (Option.isSome(previous))
            yield* kernel
              .invoke(agentSteer, { runId: previous.value.runId, text, mode: 'next-step' })
              .pipe(AskedAddress.partOf(agentSteer.id, input.threadId), as)
          else
            yield* kernel
              .invoke(messagesSend, { thread: input.threadId, parts: [{ _tag: 'Text', text }] })
              .pipe(AskedAddress.partOf(messagesSend.id, input.threadId), as)

          return true
        }).pipe(Effect.orElseSucceed(() => false))

      /** A peer's shared agent: the mail lands in this installation's mailbox thread and the agent's loop runs on the peer. */
      const deliverRemote = (input: { readonly mail: Mail; readonly wake: boolean; readonly from: Participant; readonly invocation: Invocation }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* mailboxFor(input.mail.to, `Mailbox · ${input.mail.to}`.slice(0, 200))
          const message = yield* kernel
            .invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: textOf(input.mail) }] })
            .pipe(asMailer(input.from, input.invocation), Effect.mapError(failure('messages.send', 'Check the threads plugin, then send again.')))
          const delivered = yield* store.delivered({
            id: input.mail.id,
            thread: threadId,
            agent: input.mail.to,
            messageId: message.id,
            messageSeq: message.seq,
            runId: null,
            at: yield* Clock.currentTimeMillis,
          })
          if (!input.wake) return delivered
          const self = yield* kernel
            .invoke(installationInfo, {})
            .pipe(Effect.mapError(failure('federation.installation.info', 'Enable federation (`notre plugins enable federation`) to message a peer’s agent.')))
          const thread = ResourceIds.of({ owner: self.did, thread: threadId })
          // The remote loop answers in the mailbox thread; its reply is forwarded to the sender as an answer.
          yield* Effect.forkIn(
            Effect.gen(function* () {
              const run = yield* Participants.asPartOf('agent-mail')(kernel.invoke(agentsRemoteRun, { agent: input.mail.to, thread, wait: true }))
              const at = yield* Clock.currentTimeMillis
              if (run.state !== 'completed') return yield* store.failed({ id: input.mail.id, reason: `the remote run ended ${run.state}` })
              yield* store.read({ id: input.mail.id, runId: run.runId, at })
              // The agent may have answered with `agents.send { replyTo }` from inside the remote loop, which pushed the
              // answer here (state `answered`); only synthesize an answer from the run's last text when nothing did.
              const pushed = yield* store.get(input.mail.id)
              const alreadyAnswered = Option.isSome(pushed) && pushed.value.state === 'answered'
              if (run.reply !== null && input.mail.replyTo === null && !alreadyAnswered)
                yield* send(
                  { replyTo: input.mail.id, body: run.reply, wake: true },
                  { id: input.mail.to, kind: 'agent' },
                  { ...input.invocation, scope: { thread: threadId } },
                )
            }).pipe(
              Effect.ignore({ log: 'Warn', message: `agent mail could not record the remote run for ${input.mail.id}; its state stays posted` }),
              Effect.withSpan('agent mail remote run', { attributes: { mail: input.mail.id } }),
            ),
            pluginScope,
          )

          return delivered
        })

      const deliveredToPerson = (mail: Mail) =>
        Effect.gen(function* () {
          return yield* store.delivered({
            id: mail.id,
            thread: null,
            agent: null,
            messageId: null,
            messageSeq: null,
            runId: null,
            at: yield* Clock.currentTimeMillis,
          })
        })

      const deliverHuman = (input: { readonly mail: Mail }) =>
        Effect.gen(function* () {
          // The owner's rule: only a person's mail rings a person. An agent's mail stays readable in agent mail.
          if (input.mail.from.kind !== 'human') return yield* deliveredToPerson(input.mail)
          const kernel = yield* Kernel
          const id = input.mail.to.slice('human:'.length)
          // One neutral event: a center stores the row if one is loaded, and the mail row is the record either way.
          const notice = yield* publishReceivedMail({
            participant: id,
            mailId: input.mail.id,
            from: input.mail.from.id,
            replyTo: input.mail.replyTo,
            thread: input.mail.fromThread,
            title: `Message from ${input.mail.from.id}`,
            body: input.mail.body,
          }).pipe(Effect.provideService(Kernel, kernel))
          // A receiver that refused the notice leaves the person nothing to read, so the mail failed with the receipt's
          // reason instead of claiming a delivery. `NoAdapter` (no center loaded) still delivers: messaging a person never
          // depends on an inbox.
          if (notice._tag === 'Failed')
            return yield* store.failed({
              id: input.mail.id,
              reason: `the notification receiver refused the notice: ${notice.message}`,
            })
          // The notice is the message: a person reading that row (inbox.markRead / markAllRead) reads the mail through the
          // committed-read signal's provenance, so neither side stores the other's id.
          return yield* deliveredToPerson(input.mail)
        })

      /**
       * A person read the notice for one message: the message is read. Only this plugin's own kind naming a `mail` subject
       * settles it — the same subject text from another producer is a different fact — and the receipt's recipient must be
       * the message's, so one person's read never settles another person's mail.
       */
      const settleReceipt = (receipt: InboxReadReceipt) =>
        receipt.notice === null ||
        receipt.notice.producer !== mailReceivedKind.producer ||
        receipt.notice.kind !== mailReceivedKind.id ||
        receipt.notice.kindVersion !== mailReceivedKind.version ||
        receipt.notice.subject.kind !== 'mail'
          ? Effect.void
          : store.receipt({ id: receipt.notice.subject.id, recipient: `human:${receipt.participant.id}`, at: receipt.readAt }).pipe(
              Effect.asVoid,
              Effect.catch(error => Effect.logWarning('agent-mail: settling a read failed; the notice keeps its inbox state', { error: String(error) })),
            )

      /** Where a reply goes: the thread the original came from, else the person's inbox. */
      const replyTarget = (original: Mail): Effect.Effect<Target, MailRefused> => {
        if (original.fromThread !== null) return Effect.succeed({ to: `thread:${original.fromThread}`, kind: 'thread', ref: original.fromThread })
        if (original.from.kind === 'human') return Effect.succeed({ to: `human:${original.from.id}`, kind: 'human', ref: original.from.id })
        return Effect.fail(
          refused(
            'noReplyAddress',
            `message ${original.id} came from ${original.from.id} outside any thread`,
            'Send a new message with `to` instead of replying.',
          ),
        )
      }

      /**
       * Pushes an answer back to the installation that sent the message: `peers.call` runs that installation's own
       * `agents.send` on its mailbox thread with `replyTo` = the peer's mail id, so the peer records the answer and marks
       * that mail answered. Both cases use it — a reply to a mail this installation never had (a remote agent loop, where
       * the turn runs in the peer's thread) and a reply to a peer's mail that named a reply address (a plain
       * `peers.call agents.send`). The local row always records what was pushed, even when the push fails.
       */
      const partyOf = (mail: Mail) => mail.fromThread ?? mail.from.id
      const wordsOf = (body: string) => body.trim().replaceAll(/\s+/gu, ' ').toLowerCase()
      // A loop is a sender repeating itself in one conversation, or a conversation past its hop limit: two parties (an
      // orchestrator and its child settling one decision) may go on far longer than a cycle across three or more.
      const loopOf = (input: { readonly parent: Option.Option<Mail>; readonly depth: number; readonly party: string; readonly body: string }) =>
        Effect.gen(function* () {
          const chain = Option.isNone(input.parent) ? [] : yield* store.chain({ id: input.parent.value.id, limit: maxPairDepth })
          const words = wordsOf(input.body)
          const repeated = chain.find(mail => partyOf(mail) === input.party && wordsOf(mail.body) === words)
          if (repeated !== undefined)
            return Option.some({
              reason: `loop: repeats mail ${repeated.id} with nothing new`,
              message: `this message repeats mail ${repeated.id} you already sent in this mail exchange: a message loop between agents is likely`,
              hint: 'Stop messaging and end your turn with an answer for the person, or send something the other agent does not know yet.',
            })
          const parties = new Set([input.party, ...chain.map(partyOf)]).size
          // A depth a peer carried has hops this installation never saw: who took part is unknown, so the strict limit holds.
          const twoParties = parties <= 2 && chain.length + 1 >= input.depth
          const limit = twoParties ? maxPairDepth : maxDepth
          if (input.depth <= limit) return Option.none()
          const across = twoParties ? 'between two parties' : chain.length + 1 >= input.depth ? `across ${parties} parties` : 'across parties a peer saw'

          return Option.some({
            reason: `loop: ${input.depth} hops ${across} exceed ${limit}`,
            message: `this mail exchange reached ${input.depth} hops ${across} (limit ${limit}): a message loop between agents is likely`,
            hint: `Stop messaging and end your turn with an answer for the person; raise plugins.builtin.agent-mail.config.${twoParties ? 'maxPairDepth' : 'maxDepth'} if the exchange is meant to go on.`,
          })
        })

      /**
       * An agent whose message leaves this installation names the address in `to`: the approval rules read what a call
       * says, so the person is asked about the very address it goes to. A person and a peer's own call pass without it, and
       * so does an answer that names no recipient in a turn that runs in that thread: all that turn says goes there.
       */
      const saysWhere = (input: { readonly to: string | undefined; readonly thread: string; readonly from: Participant; readonly invocation: Invocation }) =>
        Effect.gen(function* () {
          const said =
            input.to === undefined
              ? input.invocation.scope.thread === input.thread
              : [input.thread, `thread:${input.thread}`].includes(input.to) || input.to.startsWith(`run:${input.thread}/run/`)
          if (said || Participants.actsAsPerson(input.from) || (yield* isForeign(input.from))) return

          return yield* refused('notAllowed', `this message leaves the installation: it goes to ${input.thread}`, `Send it again with "to": "${input.thread}".`)
        })

      const pushAnswer = (input: {
        readonly input: typeof agentsSend.input.Type
        readonly from: Participant
        readonly invocation: Invocation
        /** The peer's mailbox thread, as the resource id its grant covers. */
        readonly thread: string
        /** The peer's mail id to answer; omitted when the peer did not name one. */
        readonly replyTo: string | undefined
        readonly depth: number
        /** The mail this one follows: the one it answers, or the one that woke this turn. */
        readonly parent: Option.Option<Mail>
        /** The mail this answers here, marked `answered` once the push lands. */
        readonly answers: Mail | undefined
      }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const at = yield* Clock.currentTimeMillis
          // The thread resource the peer owns: the address and the capability's resource are the same id.
          const to = input.thread
          const record = () =>
            store.insert({
              id: WallClock.randomId(),
              from: input.from,
              fromThread: input.invocation.scope.thread ?? input.thread,
              to,
              toKind: 'thread',
              agent: null,
              body: input.input.body,
              replyTo: input.replyTo ?? null,
              parent: Option.getOrNull(Option.map(input.parent, mail => mail.id)),
              depth: input.depth,
              state: 'queued',
              reason: null,
              at,
            })
          const recordRefusal = (reason: string) =>
            store.insert({
              id: WallClock.randomId(),
              from: input.from,
              fromThread: input.invocation.scope.thread ?? input.thread,
              to,
              toKind: 'thread',
              agent: null,
              body: input.input.body,
              replyTo: input.replyTo ?? null,
              parent: Option.getOrNull(Option.map(input.parent, mail => mail.id)),
              depth: input.depth,
              state: 'refused',
              reason,
              at,
            })
          const loop = yield* loopOf({
            parent: input.parent,
            depth: input.depth,
            party: input.invocation.scope.thread ?? input.thread,
            body: input.input.body,
          })
          if (Option.isSome(loop)) {
            const row = yield* recordRefusal(loop.value.reason)
            return yield* refused('loop', loop.value.message, loop.value.hint, row.id)
          }
          const sender = { id: input.from.id, thread: input.invocation.scope.thread ?? input.thread }
          const sent = yield* store.sentSince({ sender, to, since: at - rateLimit.perSeconds * 1_000 })
          if (sent >= rateLimit.max) {
            const row = yield* recordRefusal(`rate limit: ${sent} messages to ${to} in ${rateLimit.perSeconds}s`)
            return yield* refused(
              'rateLimited',
              `thread ${sender.thread} (${input.from.id}) sent ${sent} messages to ${to} in the last ${rateLimit.perSeconds} seconds (limit ${rateLimit.max})`,
              'Wait for an answer before sending more, or raise plugins.builtin.agent-mail.config.rateLimit.',
              row.id,
            )
          }
          const pushed = input.replyTo === undefined ? { to, body: input.input.body } : { to, replyTo: input.replyTo, body: input.input.body }
          const pushError = yield* Effect.option(
            Effect.flip(Participants.asPartOf('agent-mail')(kernel.invoke(peersCall, { resource: input.thread, operation: agentsSend.id, input: pushed }))),
          )
          if (Option.isSome(pushError)) {
            const detail = 'message' in pushError.value && typeof pushError.value.message === 'string' ? `: ${pushError.value.message}` : ''
            const failed = yield* record().pipe(Effect.orElseSucceed(() => undefined))
            if (failed !== undefined)
              yield* store.failed({ id: failed.id, reason: `${pushError.value._tag}${detail}` }).pipe(Effect.orElseSucceed(() => undefined))
            return yield* new MailFailure({
              message: `pushing the answer to ${input.thread} failed: ${pushError.value._tag}${detail}`,
              hint: 'the peer installation refused the answer; ask its owner to grant the thread again (peers.discover --accept), or answer in this installation instead',
            })
          }
          const queued = yield* record()
          const delivered = yield* store.delivered({
            id: queued.id,
            thread: input.thread,
            agent: null,
            messageId: null,
            messageSeq: null,
            runId: null,
            at: yield* Clock.currentTimeMillis,
          })
          if (input.answers !== undefined) yield* store.answered({ id: input.answers.id, answerId: queued.id, at: yield* Clock.currentTimeMillis })

          return delivered
        })

      /**
       * The same send with whole ids for the short ones it names, among the mails and threads this caller may read. A short
       * id that names none or several stays as it is, and the send refuses it. A peer names whole ids: its grant is for one.
       */
      const withWholeIds = (input: typeof agentsSend.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          if ((yield* isForeign(invocation.participant)) || Option.isSome(yield* peerThreadOf(invocation))) return {}
          const address = input.to === undefined ? undefined : parseAddress(input.to)
          const thread =
            address?.kind === 'thread' && ResourceIds.parseAny(address.ref) === undefined
              ? yield* kernel.invoke(threadsGet, { thread: address.ref }).pipe(
                  Effect.map(found => found.id),
                  Effect.orElseSucceed(() => address.ref),
                )
              : undefined
          const answered = input.replyTo === undefined ? undefined : yield* mailNamed(input.replyTo, invocation.participant)
          const to = thread === undefined || thread === address?.ref ? undefined : `thread:${thread}`
          const replyTo = answered?._tag === 'Found' && answered.id !== input.replyTo ? answered.id : undefined

          return { ...(to === undefined ? {} : { to }), ...(replyTo === undefined ? {} : { replyTo }) }
        }).pipe(Effect.map(whole => ({ ...input, ...whole })))

      /** The title of the thread a mail went to, when the sender may read that thread. */
      const titleFor = (mail: Mail, from: Participant) =>
        Effect.gen(function* () {
          if (mail.toKind !== 'thread' || mail.thread === null || (yield* isForeign(from))) return {}
          const kernel = yield* Kernel

          return yield* kernel.invoke(threadsGet, { thread: mail.thread }).pipe(
            Effect.map(thread => ({ title: thread.title })),
            Effect.orElseSucceed(() => ({})),
          )
        })

      const send = (
        input: typeof agentsSend.input.Type,
        from: Participant,
        invocation: Invocation,
      ): Effect.Effect<Mail, MailRefused | MailNotFound | MailFailure, Kernel> =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const at = yield* Clock.currentTimeMillis
          // A reply address is the sender's: refused for a local caller whatever the message answers, and its claimed depth
          // is bounded here too.
          const replyAddress = yield* replyAddressOf(input, from)
          const original = input.replyTo === undefined ? Option.none<Mail>() : yield* store.get(input.replyTo)
          if (input.replyTo !== undefined && Option.isNone(original)) {
            const peer = yield* peerThreadOf(invocation)
            if (Option.isSome(peer)) {
              yield* saysWhere({ to: input.to, thread: peer.value, from, invocation })
              const woke = yield* store.ofRun(invocation.correlationId)
              return yield* pushAnswer({
                input,
                from,
                invocation,
                thread: peer.value,
                replyTo: input.replyTo,
                depth: Option.match(woke, { onNone: () => 0, onSome: mail => mail.depth }) + 1,
                parent: woke,
                answers: undefined,
              })
            }
            const named = yield* mailNamed(input.replyTo, from)
            return yield* new MailNotFound({
              id: input.replyTo,
              hint:
                named._tag === 'Found'
                  ? `A reply needs the whole id: pass replyTo ${named.id}.`
                  : named._tag === 'Ambiguous'
                    ? `Several messages start with it: ${named.candidates.join(', ')}. Pass one whole id as replyTo.`
                    : 'List your messages with agents.read to find the id to answer.',
            })
          }
          // A peer's mail named where its answer goes: push the answer there instead of treating it as local.
          const addressedToPeer = Option.flatMap(original, mail => Option.fromNullishOr(mail.reply ?? null))
          if (Option.isSome(original) && Option.isSome(addressedToPeer)) {
            yield* saysWhere({ to: input.to, thread: addressedToPeer.value.thread, from, invocation })

            return yield* pushAnswer({
              input,
              from,
              invocation,
              thread: addressedToPeer.value.thread,
              replyTo: addressedToPeer.value.mail ?? undefined,
              depth: original.value.depth + 1,
              parent: original,
              answers: original.value,
            })
          }
          const addressed = input.to !== undefined ? parseAddress(input.to) : Option.isSome(original) ? yield* replyTarget(original.value) : undefined
          const self = Option.getOrUndefined(yield* selfDid)
          // A peer messaging one of this installation's shared agents names it by resource id: here it is a local agent.
          const owned = addressed?.kind === 'remote' ? ResourceIds.parseAny(addressed.ref) : undefined
          // A reply pushed back into a thread this installation owns arrives as that thread's resource id: use its id.
          const ownedThread = addressed?.kind === 'thread' ? ResourceIds.parse(addressed.ref) : undefined
          const target =
            owned !== undefined && self === owned.owner
              ? { to: `agent:${owned.id}`, kind: 'agent' as const, ref: owned.id }
              : ownedThread !== undefined && self === ownedThread.owner
                ? { to: `thread:${ownedThread.thread}`, kind: 'thread' as const, ref: ownedThread.thread }
                : addressed
          if (target === undefined)
            return yield* refused('unknownRecipient', 'a message needs `to` or `replyTo`', 'Pass `to` (agent:<id>, thread:<id>, run:<id>, human:<id>).')

          if (input.to === undefined && ownedThread !== undefined && ownedThread.owner !== self)
            yield* saysWhere({ to: undefined, thread: target.ref, from, invocation })

          // Loop guard: a reply is one hop deeper than what it answers; a mail sent from a turn a mail woke, one deeper than that mail.
          // A peer's mail also carries the depth of the mail it answers, and the deeper of the two is the one counted.
          const parent = Option.isSome(original) ? original : yield* store.ofRun(invocation.correlationId)
          const parentDepth = Option.match(parent, { onNone: () => 0, onSome: mail => mail.depth })
          const carried = Option.map(replyAddress, reply => reply.depth)
          const depth = Option.isSome(carried) ? Math.max(parentDepth + 1, carried.value) : parentDepth + 1
          const recordRefusal = (reason: string) =>
            store.insert({
              id: WallClock.randomId(),
              from,
              fromThread: invocation.scope.thread ?? null,
              to: target.to,
              toKind: target.kind,
              agent: null,
              body: input.body,
              replyTo: input.replyTo ?? null,
              parent: Option.getOrNull(Option.map(parent, mail => mail.id)),
              depth,
              state: 'refused',
              reason,
              at,
            })
          const loop = yield* loopOf({ parent, depth, party: invocation.scope.thread ?? from.id, body: input.body })
          if (Option.isSome(loop)) {
            const row = yield* recordRefusal(loop.value.reason)
            return yield* refused('loop', loop.value.message, loop.value.hint, row.id)
          }
          const sender = { id: from.id, thread: invocation.scope.thread ?? null }
          const since = at - rateLimit.perSeconds * 1_000
          const sent = yield* store.sentSince({ sender, to: target.to, since })
          if (sent >= rateLimit.max) {
            const announced = yield* store.rateRefusedSince({ sender, to: target.to, since })
            const why = `${sender.thread === null ? from.id : `thread ${sender.thread} (${from.id})`} sent ${sent} messages to ${target.to} in the last ${rateLimit.perSeconds} seconds (limit ${rateLimit.max})`
            const row = yield* recordRefusal(`rate limit: ${sent} messages to ${target.to} in ${rateLimit.perSeconds}s`)
            // A refused report must not vanish: the recipient thread hears of the first refusal in the window, with its body.
            const told =
              target.kind === 'thread' && announced === 0
                ? yield* tellRefused({ mail: row, threadId: target.ref, why, wake: input.wake ?? true, from, invocation })
                : false
            return yield* refused(
              'rateLimited',
              why,
              told
                ? `Thread ${target.ref} was told this message was refused and given its body; wait for an answer before sending more, or raise plugins.builtin.agent-mail.config.rateLimit.`
                : 'Wait for an answer before sending more, or raise plugins.builtin.agent-mail.config.rateLimit.',
              row.id,
            )
          }
          // One mail takes a bounded number of answers: a peer must not flood the mailbox thread it answers into.
          if (Option.isSome(original)) {
            const answers = yield* store.answersTo(original.value.id)
            if (answers >= maxAnswers) {
              const row = yield* recordRefusal(`answers: ${answers} answers to ${original.value.id} already`)
              return yield* refused(
                'notAllowed',
                `message ${original.value.id} already has ${answers} answers (limit ${maxAnswers})`,
                'Send a new message instead of answering that one, or raise plugins.builtin.agent-mail.config.maxAnswers.',
                row.id,
              )
            }
          }

          // The recipient: its thread and agent.
          const resolved = yield* Effect.gen(function* () {
            if (target.kind === 'agent') {
              const known = yield* Effect.option(kernel.invoke(agentsGet, { id: target.ref }))
              if (Option.isNone(known))
                return yield* refused(
                  'unknownRecipient',
                  `no agent ${target.ref} here`,
                  'List agents with agents.list (notre agents list), or address a thread with thread:<id>.',
                )
              return { thread: Option.some(yield* mailboxFor(target.to, `Mailbox · ${target.ref}`.slice(0, 200))), agent: target.ref }
            }
            if (target.kind === 'run') {
              const run = yield* kernel
                .invoke(runsGet, { runId: target.ref })
                .pipe(
                  Effect.mapError(() =>
                    refused('unknownRecipient', `no run ${target.ref}`, 'List runs with runs.list, or address the thread with thread:<id>.'),
                  ),
                )
              if (run.threadId === null) return yield* refused('unknownRecipient', `run ${target.ref} has no thread`, 'Address an agent or a thread instead.')
              // A turn that runs here in a thread of another installation: the message goes to that thread.
              const elsewhere = ResourceIds.parse(run.threadId)
              if (elsewhere !== undefined && elsewhere.owner !== self) yield* saysWhere({ to: target.to, thread: run.threadId, from, invocation })

              return {
                thread: Option.some(run.threadId),
                agent: Option.getOrUndefined(Option.flatMap(decodeTurnInput(run.input), turn => Option.fromUndefinedOr(turn.agent))),
              }
            }

            if (target.kind === 'thread') {
              // A thread of another installation is not in this store: its delivery decides.
              if (ResourceIds.parseAny(target.ref) === undefined) {
                // Only an answer that the thread is not here refuses; a read this sender may not make leaves it to the delivery.
                const named = yield* kernel.invoke(threadsGet, { thread: target.ref }).pipe(
                  Effect.map(thread => thread.id),
                  Effect.catchTag('ThreadNotFound', () => Effect.succeed(null)),
                  Effect.orElseSucceed(() => target.ref),
                )
                if (named !== target.ref)
                  return yield* refused(
                    'unknownRecipient',
                    `no thread ${target.ref} here`,
                    named === null
                      ? 'Find its whole id with threads.search or threads.list, then address thread:<id>.'
                      : `A message needs the whole id: send it to thread:${named}.`,
                  )
              }
              return { thread: Option.some(target.ref), agent: undefined }
            }

            return { thread: Option.none<string>(), agent: undefined }
          })

          const reply = Option.isSome(replyAddress) ? Option.some(yield* acceptReply(replyAddress.value)) : Option.none<MailReply>()
          const record: NewMail = {
            id: WallClock.randomId(),
            from,
            fromThread: invocation.scope.thread ?? null,
            to: target.to,
            toKind: target.kind,
            agent: resolved.agent ?? null,
            body: input.body,
            replyTo: input.replyTo ?? null,
            parent: Option.getOrNull(Option.map(parent, mail => mail.id)),
            depth,
            state: 'queued',
            reason: null,
            at,
          }
          const queued = yield* store.insert(Option.isSome(reply) ? { ...record, reply: reply.value } : record)
          const local = target.kind === 'agent' || target.kind === 'thread' || target.kind === 'run'
          const wake =
            local && WakeAdvice.due({ advice: wakeAdvice, wake: input.wake, replyTo: input.replyTo })
              ? yield* WakeAdvice.wake(kernel, { from: from.id, body: input.body })
              : (input.wake ?? true)
          const delivered = yield* (
            target.kind === 'remote'
              ? input.via === 'peer'
                ? deliverPeer({ mail: queued, wake, from, invocation })
                : deliverRemote({ mail: queued, wake, from, invocation })
              : target.kind === 'human'
                ? deliverHuman({ mail: queued })
                : deliverToThread({ mail: queued, threadId: Option.getOrElse(resolved.thread, () => ''), agent: resolved.agent, wake, from, invocation })
          ).pipe(Effect.tapError(error => store.failed({ id: queued.id, reason: `${error._tag}: ${error.message} — ${error.hint}` })))
          if (Option.isSome(original)) yield* store.answered({ id: original.value.id, answerId: queued.id, at: yield* Clock.currentTimeMillis })

          return delivered
        }).pipe(Effect.withSpan('agent mail send', { attributes: { reply: input.replyTo !== undefined } }))

      /** The mails these ids name, each checked as `agents.mail` checks one: an id that names none takes no other with it. */
      const readNamed = (ids: ReadonlyArray<string>, participant: Participant) =>
        Effect.gen(function* () {
          const found = yield* Effect.forEach([...new Set(ids)], ref =>
            Effect.gen(function* () {
              const named = yield* mailNamed(ref, participant)
              if (named._tag !== 'Found') return []

              return Option.toArray(Option.map(yield* store.get(named.id), mail => ({ ref, mail })))
            }),
          )
          const settled = new Map((yield* settle(found.flat().map(({ mail }) => mail))).map(mail => [mail.id, mail]))

          return found.flat().map(({ ref, mail }) => ({ ...(settled.get(mail.id) ?? mail), ref }))
        }).pipe(Effect.withSpan('mails read by id', { attributes: { asked: ids.length } }))

      const readBox = (input: typeof agentsRead.input.Type) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const participant = invocation.participant
          if (input.ids !== undefined) return yield* readNamed(input.ids, participant)
          const agent = agentIdOf(participant)
          const box = input.box ?? 'in'
          const incoming: MailFilter['any'] = [
            ...(agent === undefined ? [] : [{ column: 'agent' as const, value: agent }]),
            ...(invocation.scope.thread === undefined ? [] : [{ column: 'thread' as const, value: invocation.scope.thread }]),
            { column: 'to_address', value: participant.kind === 'human' ? `human:${participant.id}` : `agent:${agent ?? participant.id}` },
          ]
          const outgoing: MailFilter['any'] = [{ column: 'from_id', value: participant.id }]
          // A person sees every message of the installation with `all`; an agent only its own.
          const everything = Participants.actsAsPerson(participant) && !(yield* isForeign(participant)) ? [] : [...incoming, ...outgoing]
          const any = { in: incoming, out: outgoing, all: everything }[box]
          return yield* settle(yield* store.list({ any, thread: input.thread, state: input.state, limit: input.limit ?? 50 }))
        })

      const exposures = exposeTools({
        name: 'agent-mail',
        entries: [
          {
            _tag: 'Tool',
            operation: agentsSend.id,
            cli: { positional: ['to'] },
            render: { _tag: 'Text', lines: ['message {id} to {to}: {state}[[ ({reason})]]', '[[thread {thread}]][[ ({title})]]'] },
          },
          {
            _tag: 'Tool',
            operation: agentsRead.id,
            cli: { capabilities: [] },
            render: {
              _tag: 'Text',
              lines: [{ each: '', lines: ['{id}\t{state}\t{from.id} → {to}\t{body}'], empty: 'no messages.' }],
            },
          },
          {
            _tag: 'Tool',
            operation: agentsMail.id,
            cli: { capabilities: [], positional: ['id'] },
            render: {
              _tag: 'Text',
              lines: [
                'message {id} from {from.id} to {to}: {state}[[ ({reason})]]',
                'queued {createdAt|time}[[, delivered {deliveredAt|time}]][[, read {readAt|time}]][[, answered {answeredAt|time} by {answerId}]]',
                '{body}',
              ],
            },
          },
          {
            _tag: 'Internal',
            operation: agentsMailWatch.id,
            reason: 'A live subscription for UIs and tests (served through server.expose); agents and scripts read agents.mail.',
          },
        ],
      })

      return [
        DecisionCallers.declare({
          plugin: 'agent-mail',
          callers: [
            {
              id: 'wake',
              question: 'Does this mail need its recipient now, or is it FYI for their next turn?',
              setting: 'plugins.builtin.agent-mail.config.wakeAdvice',
              active: wakeAdvice === 'decide',
            },
          ],
        }),
        // Before the guards decide: they read the whole id, never the short one.
        contribute(agentsSend).prepare({ name: 'whole-ids', map: withWholeIds }),
        contribute(agentsSend).impl({
          name: 'agent-mail',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              // A peer reaches this only through an agent shared with it (the federation allowlist checks the grant on `to`):
              // delivery is then this installation's own work, still as the peer, so members' guards decide for it.
              return yield* send(input, invocation.participant, invocation).pipe(
                Effect.flatMap(mail => Effect.map(titleFor(mail, invocation.participant), title => ({ ...Struct.omit(mail, ['body']), ...title }))),
                Effect.updateContext((context: Context.Context<Kernel>) => Context.omit(FederatedRequest)(context)),
              )
            }),
        }),
        contribute(agentsRead).impl({ name: 'agent-mail', run: readBox }),
        contribute(agentsMail).impl({
          name: 'agent-mail',
          run: input =>
            Effect.gen(function* () {
              const participant = (yield* CurrentInvocation).participant
              const named = yield* mailNamed(input.id, participant)
              const missing = new MailNotFound({
                id: input.id,
                hint:
                  named._tag === 'Ambiguous'
                    ? `Several messages start with it: ${named.candidates.join(', ')}. Pass one whole id.`
                    : 'List messages with agents.read.',
              })
              if (named._tag !== 'Found') return yield* missing
              const found = yield* store.get(named.id)
              if (Option.isNone(found)) return yield* missing
              const mail = found.value
              const [settled] = yield* settle([mail])

              return settled ?? mail
            }),
        }),
        contribute(agentsMailWatch).impl({
          name: 'agent-mail',
          run: input =>
            Stream.unwrap(
              Effect.gen(function* () {
                // Subscribed before the snapshot is read, so a change between the two is not lost (it may repeat).
                const subscription = yield* PubSub.subscribe(store.changes)
                const current = input.id === undefined ? Option.none<Mail>() : yield* store.get(input.id)
                const snapshot = yield* settle(Option.toArray(current))

                const wanted = (mail: Mail) =>
                  (input.id === undefined || mail.id === input.id) &&
                  (input.thread === undefined || mail.thread === input.thread || mail.fromThread === input.thread)
                return Stream.concat(Stream.fromIterable(snapshot), Stream.fromSubscription(subscription)).pipe(Stream.filter(wanted))
              }),
            ),
        }),
        whenLoaded(exposures),
        // The message is stored: a mail whose state could not be written stays unread, and the next turn's message settles it.
        whenLoaded(
          contribute(messagesSend).finalize({
            name: 'agent-mail-read-through',
            map: output =>
              settlePosted(output).pipe(
                Effect.catch(error => Effect.logWarning('agent mail: how far a thread was read could not be recorded', error)),
                Effect.as(output),
              ),
          }),
        ),
        // The inbox committed a read: settle the message its notice names, for the recipient the notice was addressed to.
        // A finalize tap, so the mark that produced it returns after the message is settled and a repeated receipt is a
        // no-op; a receipt the guard refuses is not a read at all.
        whenLoaded(
          contribute(inboxReadCommitted).finalize({
            name: 'agent-mail-read',
            map: (output, input) => Effect.forEach(input.receipts, settleReceipt, { discard: true }).pipe(Effect.as(output)),
          }),
        ),
        // A coordinator sees which of its subagents has not read what it was sent. Mail that cannot be read leaves the
        // count out: a child is listed without it, never with a zero nobody checked.
        whenLoaded(
          contribute(agentChildren).finalize({
            name: 'agent-mail-unread',
            map: output =>
              unreadCounts(output.map(child => child.threadId)).pipe(
                Effect.map(unread => output.map(child => ({ ...child, unreadMail: unread.get(child.threadId)?.length ?? 0 }))),
                Effect.catch(error => Effect.as(Effect.logWarning('agent mail: the unread count of subagents could not be read', error), output)),
              ),
          }),
        ),
        // Peers may message an agent shared with them (the federation.agents.remote.run grant covers it) and read their own messages.
        // Delivery then runs as the peer: members' guards on messages.send / agent.run decide like for any caller.
        whenLoaded(
          allowPeerOperations({
            name: 'agent-mail',
            entries: [
              { operation: agentsSend.id, resourceKind: 'agent', resourceField: 'to', requires: 'federation.agents.remote.run' },
              // A peer a thread was granted to answers a message in it: `agents.send { to: thread:<resource>, replyTo }`.
              { operation: agentsSend.id, resourceKind: 'thread', resourceField: 'to', requires: 'messages.send' },
              { operation: agentsRead.id },
              { operation: agentsMail.id },
            ],
          }),
        ),
        contributeUi({ plugin: 'agent-mail', entries: [messagesPanel, mailMentionSource, ...mailToolViews, ...mailCallCards] }),
      ]
    }),
  })
