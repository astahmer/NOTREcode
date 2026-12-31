import { type ReasoningEffort, reasoningEfforts } from '@notrecode/runtime-contracts/reasoning-effort'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { callerIsPerson, CurrentInvocation, type Invocation, type Participant, Participants, withInvocation } from '@notrecode/kernel/invocation'
import { KernelHandle } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { AgentLoopFailure, agentRun, agentsList } from '@notrecode/agent-loop/contracts'
import { discordReplyProfile } from '@notrecode/agent-loop/settings'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { isGuestSubject } from '@notrecode/runtime-contracts/guests'
import { agentTurnAdmits } from '@notrecode/runtime-contracts/turn-admission'
import { modelsList } from '@notrecode/models/contracts'
import { RunStates, runsApprove, runsGet, runsReject, runsWatch } from '@notrecode/runs/contracts'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { migrate } from '@notrecode/storage'
import { type Message, messagesList, messagesSend, ModelChanges, threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { Cause, Clock, Duration, Effect, FileSystem, Path, Queue, Ref, Semaphore, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  type ChatAdapter,
  ChatBridgeRefused,
  ChatBridgeStorageFailed,
  type ChatBinding,
  chatBridgeBind,
  chatBridgeBindings,
  chatBridgeCatchUp,
  type ChatChannel,
  chatBridgeChannelsAdd,
  chatBridgeChannelsAvailable,
  chatBridgeChannelsList,
  chatBridgeChannelsRemove,
  chatBridgeChannelsSet,
  type ChatLink,
  chatBridgeLinksList,
  chatBridgeLinksPlan,
  chatBridgeLinksVerdict,
  chatBridgeEvents,
  chatBridgeRelay,
  chatBridgeGuests,
  type ChatGuestRights,
  chatBridgeThread,
  chatBridgeMove,
  chatBridgePause,
  chatBridgeResume,
  chatBridgeRoute,
  type ChatPause,
  type ChatCommand,
  type ChatChannelCommand,
  chatBridgeServe,
  type ChatInbound,
  chatInboundExtension,
  type ChatButton,
  type ChatPress,
  type ChatPressAnswer,
  chatBridgeStatus,
  chatBridgeTakeover,
  chatBridgeUnbind,
  operations,
} from './contracts.ts'
import { ChatGuests, GuestPictures } from './guests.ts'
import { ChatLinks } from './links.ts'
import { ChatPauses } from './pause.ts'
import { makeBridgeStore, migrations, type OutboxEntry, type StoredChannel } from './store.ts'
import { chatBridgeBand, chatBridgeSettingsSection } from './ui-metadata.ts'

export interface ChatBridgeOptions {
  /** The platform mirrors open on; `unconfiguredAdapter` when the installation named none. */
  readonly adapter: ChatAdapter
  /**
   * Further platforms bridged at the same time (multiplayer M59, D145 PROPOSED): `chat-bridge.platforms` lists Discord
   * and Slack together. Each binding and listed channel says its platform, so each listener reads and answers only its
   * own; `adapter` stays the default a bind opens on. Empty, the bridge is exactly the one-platform bridge it was.
   */
  readonly alongside?: ReadonlyArray<ChatAdapter>
  /**
   * Who may start a turn from a mirrored thread and set its route (`chat-bridge.prompters`): `owner` (default, the
   * accounts that own the bot), `all`, or a list of chat user ids. Anyone else's message stays a plain message.
   */
  readonly prompters?: 'owner' | 'all' | ReadonlyArray<string>
  /** Which channels' mirrors may start turns (`chat-bridge.promptChannels`): `all` bound ones (default), or a list. */
  readonly promptChannels?: 'all' | ReadonlyArray<string>
  readonly profile?: string | undefined
  readonly catchUp?: 'offer' | 'off'
  /** How long a failed post waits before its first retry; each retry doubles it, up to 5 attempts. Default 1 second. */
  readonly retryDelay?: Duration.Input
  /**
   * How long a refused Discord guest waits before the bridge says so again (M50). Default 1 hour: a revoked guest who
   * keeps posting reads one line, not one per post, so the channel is not flooded with the bot's refusals.
   */
  readonly refusalEvery?: Duration.Input
  /**
   * How long a guest's picture that could not be read or was refused waits before it is fetched again (M57); each failure
   * doubles it, up to six hours. Default 1 minute, so a guest posting often does not cost a fetch per post.
   */
  readonly pictureRetry?: Duration.Input
}

/** Attempts one mirrored message makes before the bridge gives up on it. */
const maxMirrorAttempts = 5

/** What a top-level post in a links channel tracked before its mirror opened. */
type Tracking = { readonly _tag: 'None' } | { readonly _tag: 'NoProject' } | { readonly _tag: 'Tracked'; readonly links: ReadonlyArray<ChatLink> }

/** The `agent.run` input an owner's chat message starts: only the route parts the thread set, the rest its default. */
interface OwnerTurn {
  threadId: string
  wait?: boolean
  model?: string
  agent: string
  reasoningEffort?: ReasoningEffort
}

/** The ids a person types for a model: `provider/name`, as `agent.run` and `notre models list` take them. */
const modelIdOf = (model: { readonly id: string; readonly provider: string }) => (model.id.includes('/') ? model.id : `${model.provider}/${model.id}`)

/** At most this many choices while typing: Discord shows 25. */
const maxChoices = 25

/**
 * How much of a moved conversation's past the new server reads (M60): the last 50 messages, each clipped, 12,000
 * characters in all, enough for the agent to pick the conversation up without one long thread filling its context.
 */
const earlierLimit = 50
const earlierLineChars = 1_500
const earlierTotalChars = 12_000

const clipText = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`)

/** Who wrote what the bridge adds from chat: one bot participant, so nothing a chat participant writes passes for a person here. */
const bridgeParticipant = { id: 'chat-bridge', kind: 'bot' } as const

/** The bridge speaking for itself: on nobody's behalf, and not another installation's. */
const isBridge = (participant: Participant) =>
  participant.id === bridgeParticipant.id &&
  participant.kind === bridgeParticipant.kind &&
  participant.onBehalfOf === undefined &&
  participant.installation === undefined

/** What a chat-started turn that failed says in the mirror, with the command that shows why. */
const failedNote = (runId: string) => `The turn failed. \`notre runs show ${runId.slice(0, 8)}\` says why; reply here to try again.`

/** The line a parked turn posts above its Approve and Deny buttons: the other two ways to answer, and what it asks. */
const approvalNote = (runId: string, reason: string | null) =>
  [`The turn waits for a person's permission in notrecode: \`notre runs approve ${runId.slice(0, 8)}\`, or approve it in the web app.`, ...quoted(reason)].join(
    '\n',
  )

const quoted = (reason: string | null) => (reason === null || reason === '' ? [] : [`> ${reason.replaceAll('\n', ' ')}`])

/**
 * The buttons under that line. Each id names the run, the answer and the approval wait it was posted for, so a click
 * answers that wait only and never a later one; it is a reference, never a grant (the press is checked when it comes).
 */
const approvalButtons = (runId: string, approval: string | null): ReadonlyArray<ChatButton> => {
  const wait = approval === null ? '' : `:${approval}`
  return [
    { id: `notre:run:${runId}:approve${wait}`, label: 'Approve', style: 'success' },
    { id: `notre:run:${runId}:deny${wait}`, label: 'Deny', style: 'danger' },
  ]
}

const approvalPress = /^notre:run:([^:]+):(approve|deny)(?::(.+))?$/u

const platformName = (platform: string) => `${platform.slice(0, 1).toUpperCase()}${platform.slice(1)}`

const textOf = (message: Message) =>
  message.parts
    .flatMap(part => (part._tag === 'Text' ? [part.text] : []))
    .join('\n')
    .trim()

const labelOf = (message: Message) => {
  if (message.author.kind !== 'agent') return message.author.id
  const profile = message.author.id.replace(/^agent:/u, '')
  const model = ModelChanges.currentOf([message])
  return model === null ? `🤖 ${profile}` : `🤖 ${profile} · ${model.model}`
}

/**
 * The chat bridge, first slice (plans/work/chat-bots.md): mirror one notrecode thread into one thread of a configured chat
 * channel. Every text message posted in the NOTREcode thread — the owner's, the agent's — is posted there; what people
 * write there is added to the NOTREcode thread as a `chat-bridge` bot message with its author's chat name. Only the people
 * `chat-bridge.prompters` lists start a turn from chat, and answer its approval from the buttons it posts.
 * Both directions are claimed per message, so a Gateway replay or a second observer relays once.
 */
export const chatBridgePlugin = (options: ChatBridgeOptions) =>
  definePlugin({
    id: 'chat-bridge',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      yield* migrate({ plugin: 'chat-bridge', migrations })
      const sql = yield* SqlClient.SqlClient
      const adapter = options.adapter
      // One adapter per platform: a second one for a platform already bridged would answer everything twice.
      const adapters = [adapter, ...(options.alongside ?? [])].filter((each, index, all) => all.findIndex(other => other.platform === each.platform) === index)
      const together = adapters.length > 1
      const store = makeBridgeStore(
        sql,
        adapters.map(each => each.platform),
      )
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const intake = yield* Semaphore.make(1)
      const historyGaps = new Set<string>()
      /**
       * When each refused guest (thread, platform, user) was last told each reason: one line per reason per
       * `refusalEvery`, in memory. A new reason is news (the owner revoked them since), so it is told at once; entries past
       * the period are dropped as refusals come, so strangers posting once cannot grow it for the life of the process.
       */
      const refusedAt = new Map<string, number>()
      const refusalEveryMs = Duration.toMillis(Duration.fromInputUnsafe(options.refusalEvery ?? '1 hour'))
      const pictures = new GuestPictures(Duration.toMillis(Duration.fromInputUnsafe(options.pictureRetry ?? '1 minute')))
      const handle = yield* KernelHandle
      const where = platformName(adapter.platform)
      /** The platforms bridged, in words: one platform's name, or both joined, for what speaks of all of them. */
      const everywhere = adapters.map(each => platformName(each.platform)).join(' and ')
      /** The adapter a mirror or channel on `platform` posts through; the first one for anything else. */
      const adapterOf = (platform: string | undefined) => adapters.find(each => each.platform === platform) ?? adapter
      const whereOf = (platform: string) => platformName(adapterOf(platform).platform)
      /** Whether a binding is this listener's to read and answer: with one platform, every binding the store reads is. */
      const mine = (on: ChatAdapter) => (binding: { readonly platform: string }) => !together || binding.platform === on.platform
      /**
       * The platform a listed channel is on: the one recorded when it was added. A row written while one platform ran
       * alone may carry none (before M59, or the configured channel's first settings change), and listing the other
       * platform first must not hand it to the wrong listener: its id says whose it is, Discord's being numeric
       * snowflakes and Slack's starting with a letter (C…, G…). Anything else is the first configured platform's.
       */
      const platformOfChannel = (channel: { readonly channel: string; readonly platform?: string | undefined }) => {
        if (channel.platform !== undefined) return channel.platform
        const byId = /^\d+$/u.test(channel.channel) ? 'discord' : /^[CGD][A-Z0-9]+$/u.test(channel.channel) ? 'slack' : undefined
        return adapters.some(each => each.platform === byId) ? (byId ?? adapter.platform) : adapter.platform
      }
      const onPlatform = (on: ChatAdapter) => (channel: { readonly channel: string; readonly platform?: string | undefined }) =>
        !together || platformOfChannel(channel) === on.platform
      const prompters = options.prompters ?? 'owner'
      const promptChannels = options.promptChannels ?? 'all'
      const offersEnabled = options.catchUp !== 'off'
      const defaultProfile = options.profile ?? discordReplyProfile.id
      /** Whether this author, on `on`'s platform, may start a turn, or set the route, in this channel. */
      const mayPrompt = (authorId: string, channel: string, on: ChatAdapter = adapter) =>
        Effect.gen(function* () {
          if (promptChannels !== 'all' && !promptChannels.includes(channel)) return false
          if (prompters === 'all') return true
          if (prompters === 'owner') return (yield* on.owners).includes(authorId)

          return prompters.includes(authorId)
        })

      /** Whose messages start a turn, in words, and the repair when `owner` resolves to nobody. */
      const prompting = Effect.gen(function* () {
        if (prompters === 'all') return { who: `everyone in the bridged ${everywhere} channels`, hint: null }
        if (prompters !== 'owner')
          return { who: `${prompters.length} listed ${everywhere} account${prompters.length === 1 ? '' : 's'} (chat-bridge.prompters)`, hint: null }
        const owners = (yield* Effect.forEach(adapters, each => each.owners)).flat()

        if (owners.length > 0) return { who: `the ${where} bot’s owner${owners.length > 1 ? ` (${owners.length} team members)` : ''}`, hint: null }
        // Slack never tells a bot token who installed the app (M57), so `owner` there always needs the person's own id.
        if (adapters.every(each => each.platform === 'slack'))
          return {
            who: 'nobody yet',
            hint: 'chat-bridge.prompters is `owner`, but Slack does not tell a bot who owns it, so no message starts a turn. Name yourself: open your Slack profile, choose ⋯ then Copy member ID, and run `notre config set chat-bridge.prompters \'["<your member id>"]\'`.',
          }
        return {
          who: 'nobody yet',
          hint: `chat-bridge.prompters is \`owner\`, but this server could not read who owns the ${where} bot, so no message starts a turn. Check the bot token (\`notre secrets set DISCORD_BOT_TOKEN\`, then \`notre serve --restart\`), or name yourself: copy your ${where} user id (Developer Mode, right-click your name, Copy User ID) and run \`notre config set chat-bridge.prompters '["<your id>"]'\`.`,
        }
      })

      /** The pauses that still hold now. */
      const pausesNow = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis

        return (yield* store.pauses).filter(pause => ChatPauses.holds(pause, now))
      })
      /** Whether a pause holds this mirror's answers. */
      const isPaused = (binding: Pick<ChatBinding, 'thread' | 'channel'>) =>
        Effect.map(pausesNow, pauses => pauses.some(pause => ChatPauses.covers(pause, binding)))
      /** Wakes the timer that ends pauses on their own when one is added or ended. */
      const pausesChanged = yield* Queue.sliding<void>(1)
      /**
       * Pauses this process ended in the last minute, with when: a message notrecode wrote while one held still stays in
       * notrecode when the detached observer reaches it after the resume.
       */
      const recentlyEnded = yield* Ref.make<ReadonlyArray<{ readonly pause: ChatPause; readonly endedAt: number }>>([])
      /** Whether a pause held this mirror's answers at `at`, the time a notrecode message was written. */
      const wasPaused = (binding: ChatBinding, at: number) =>
        Effect.gen(function* () {
          const during = (pause: ChatPause, end: number | null) => ChatPauses.covers(pause, binding) && pause.pausedAt <= at && (end === null || at < end)
          if ((yield* store.pauses).some(pause => during(pause, pause.until))) return true

          return (yield* Ref.get(recentlyEnded)).some(ended => during(ended.pause, Math.min(ended.endedAt, ended.pause.until ?? ended.endedAt)))
        })
      /** One line in each of these mirrors; a mirror chat refuses is logged, the others are still told. */
      const tell = (bindings: ReadonlyArray<ChatBinding>, text: string) =>
        Effect.forEach(
          bindings,
          binding =>
            adapterOf(binding.platform)
              .post({ place: binding.place, text })
              .pipe(Effect.catchTag('ChatAdapterFailed', error => Effect.logWarning(`a pause line was not posted: ${error.message}`))),
          { discard: true },
        )

      /**
       * End one pause, once: the mirrors it covered and no other pause still holds are told who resumed them (or that its
       * time ran out). The answer is the mirrors told.
       */
      const endPause = (pause: ChatPause, resumedBy: string | null) =>
        Effect.gen(function* () {
          if (!(yield* store.resume(pause))) return []
          const endedAt = yield* Clock.currentTimeMillis
          yield* Ref.update(recentlyEnded, ended => [...ended.filter(each => each.endedAt > endedAt - 60_000), { pause, endedAt }])
          yield* Queue.offer(pausesChanged, undefined)
          const remaining = yield* pausesNow
          const freed = (yield* store.all).filter(binding => ChatPauses.covers(pause, binding) && !remaining.some(other => ChatPauses.covers(other, binding)))
          yield* Effect.forEach(freed, recover, { discard: true })
          yield* tell(freed, ChatPauses.resumedLine(pause, resumedBy))

          return freed
        }).pipe(intake.withPermit)

      /** Ends every pause whose time ran out, then waits for the next end time or a change; run by `chatBridge.serve` only. */
      const pauseTimer = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const pauses = yield* store.pauses
        yield* Effect.forEach(
          pauses.filter(pause => !ChatPauses.holds(pause, now)),
          pause => endPause(pause, null),
          { discard: true },
        )
        const next = Math.min(...pauses.flatMap(pause => (pause.until !== null && pause.until > now ? [pause.until] : [])))
        yield* Number.isFinite(next) ? Effect.raceFirst(Queue.take(pausesChanged), Effect.sleep(Duration.millis(next - now))) : Queue.take(pausesChanged)
      }).pipe(
        Effect.catchCause(cause => Effect.logWarning(`the chat pause timer failed: ${Cause.pretty(cause)}`)),
        Effect.forever,
      )

      /**
       * Posts leave in the order notrecode wrote them, one at a time, outside the `messages.send` that caused them. Each
       * one is queued durably first, so a failed post is retried with backoff without rerunning the turn that wrote it.
       */
      const outbound = yield* Queue.sliding<void>(1)
      const retryBase = Duration.toMillis(Duration.fromInputUnsafe(options.retryDelay ?? '1 second'))
      const retryDelay = (attempts: number) => Math.min(300_000, retryBase * 2 ** Math.max(0, attempts - 1))
      /** One queued message: true when it settled (posted or dropped), false when it waits for its retry. */
      const deliverOutbox = (entry: OutboxEntry) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          // A binding ended while the message waited: nothing more is posted.
          const current = yield* store.byThread(entry.thread)
          if (current === undefined) {
            yield* store.settleOutbox({ messageId: entry.messageId, at: now })
            return true
          }
          // A paused mirror posts nothing: what notrecode writes meanwhile stays in notrecode.
          if ((yield* isPaused(current)) || (yield* wasPaused(current, entry.at))) {
            yield* store.settleOutbox({ messageId: entry.messageId, at: now })
            return true
          }
          const on = adapterOf(current.platform)
          const posted = yield* on.post({ place: entry.place, text: entry.text }).pipe(Effect.result)
          if (posted._tag === 'Success') {
            yield* store.settleOutbox({ messageId: entry.messageId, at: now })
            return true
          }
          const attempts = entry.attempts + 1
          if (attempts >= maxMirrorAttempts) {
            yield* store.settleOutbox({ messageId: entry.messageId, at: now })
            yield* Effect.logWarning(
              `a message was not mirrored to ${whereOf(on.platform)} after ${attempts} attempts; it stays in notrecode only: ${posted.failure.message}`,
            )
            return true
          }
          const wait = retryDelay(attempts)
          yield* store.retryOutbox({ messageId: entry.messageId, attempts, nextAt: now + wait })
          yield* Effect.logWarning(
            `a message was not mirrored to ${whereOf(on.platform)} (attempt ${attempts}); it is retried in ${wait}ms: ${posted.failure.message}`,
          )

          return false
        }).pipe(Effect.catchCause(cause => Effect.as(Effect.logWarning(`a queued message was not mirrored to ${everywhere}: ${Cause.pretty(cause)}`), true)))
      const relayOutgoing = Effect.gen(function* () {
        while (true) {
          const pending = yield* store.pendingOutbox(25)
          const now = yield* Clock.currentTimeMillis
          const due = pending.findIndex(entry => entry.nextAt > now)
          const ready = due === -1 ? pending : pending.slice(0, due)
          if (ready.length > 0) {
            // One at a time, in the order notrecode wrote them: a retried message holds back the ones written after it.
            // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
            for (const entry of ready) {
              if (!(yield* deliverOutbox(entry))) break
            }
            continue
          }
          const head = pending[0]
          if (head === undefined) yield* Queue.take(outbound)
          else yield* Effect.raceFirst(Queue.take(outbound), Effect.sleep(Duration.millis(Math.max(0, head.nextAt - now))))
        }
      }).pipe(Effect.forkScoped)
      yield* relayOutgoing
      const pluginScope = yield* Effect.scope

      const mirrorOut = whenLoaded(
        contribute(messagesSend).observe({
          name: 'chat-mirror-out',
          tap: event => {
            if (event._tag !== 'Succeeded' || event.output.author.id === bridgeParticipant.id) return Effect.void
            // A Discord guest's own post (multiplayer M45) is already in chat: echoing it back would post it twice.
            if (event.output.parts.some(part => part._tag === 'Extension' && part.kind === chatInboundExtension)) return Effect.void
            const message = event.output
            const text = textOf(message)
            if (text === '') return Effect.void
            return store.byThread(message.thread).pipe(
              Effect.flatMap(binding =>
                binding === undefined
                  ? Effect.void
                  : Effect.gen(function* () {
                      const now = yield* Clock.currentTimeMillis
                      if (!(yield* store.claim(`out:${message.id}`, now))) return
                      yield* store.enqueueOutbox({
                        messageId: message.id,
                        thread: message.thread,
                        place: binding.place,
                        text: `**${labelOf(message)}**\n${text}`,
                        at: message.at,
                      })
                      yield* Queue.offer(outbound, undefined)
                    }),
              ),
              Effect.catchCause(cause => Effect.logWarning(`a message was not queued for ${everywhere}: ${Cause.pretty(cause)}`)),
              Effect.asVoid,
            )
          },
        }),
      )

      /** Open a chat thread on `on`'s platform for a notrecode thread, record the mirror and post its header. */
      const openMirror = (
        on: ChatAdapter,
        input: {
          readonly thread: string
          readonly title: string
          readonly name: string
          readonly createdBy: string
          readonly channel?: string | undefined
          readonly guild?: string | undefined
          readonly fromMessage?: string | undefined
        },
      ) =>
        Effect.gen(function* () {
          const opened = yield* on.openThread({ name: input.name, channel: input.channel, guild: input.guild, fromMessage: input.fromMessage })
          const binding: ChatBinding = {
            thread: input.thread,
            platform: on.platform,
            place: opened.place,
            channel: opened.channel,
            guild: opened.guild,
            url: opened.url,
            name: input.name,
            createdBy: input.createdBy,
            createdAt: yield* Clock.currentTimeMillis,
            lastSeen: null,
            route: { model: null, effort: null, agent: null },
          }
          yield* store.insert(binding)
          // Who may start the agent is said once per channel: on every mirror it is noise in a busy channel.
          const first = yield* store.claim(`intro:${on.platform}:${binding.channel}`, binding.createdAt)
          yield* on.post({
            place: binding.place,
            text: first
              ? `Mirroring the NOTREcode thread “${input.title}”. Replies here are added to it; only the people this installation lets prompt start the agent.`
              : `Mirroring the NOTREcode thread “${input.title}”.`,
          })

          return binding
        })

      /**
       * The channels the bridge listens in: each platform's configured one first (its row once someone set it up), then
       * every added one. With both platforms bridged (M59) a configured channel that has no row yet says its platform.
       */
      const listChannels = Effect.gen(function* () {
        const connections = yield* Effect.forEach(adapters, each => Effect.map(each.connection, connection => ({ platform: each.platform, connection })))
        const configuredIds = new Set(connections.flatMap(each => (each.connection.channel === null ? [] : [each.connection.channel])))
        const rows = yield* store.channels

        const withFlag = (row: StoredChannel): ChatChannel => ({
          channel: row.channel,
          guild: row.guild,
          name: row.name,
          guildName: row.guildName,
          profile: row.profile,
          mode: row.mode,
          project: row.project,
          configured: configuredIds.has(row.channel),
          ...(row.platform === undefined ? {} : { platform: row.platform }),
          addedBy: row.addedBy,
          addedAt: row.addedAt,
        })
        const listed = rows.map(withFlag)
        const configured = connections.flatMap(({ platform, connection }): ReadonlyArray<ChatChannel> => {
          if (connection.channel === null) return []
          const row = listed.find(each => each.channel === connection.channel)
          if (row !== undefined) return [row]
          return [
            {
              channel: connection.channel,
              guild: connection.guild ?? '',
              name: connection.channel,
              guildName: connection.guild ?? '',
              profile: null,
              mode: 'threads',
              project: null,
              configured: true,
              ...(together ? { platform } : {}),
              addedBy: null,
              addedAt: null,
            },
          ]
        })
        return [...configured, ...listed.filter(each => !each.configured)]
      })
      const channelNamed = (channel: string) => Effect.map(listChannels, channels => channels.find(each => each.channel === channel))

      /** The channels a top-level post on `on` may open a mirror in: every listed one, and every channel a mirror lives in. */
      const boundChannels = (on: ChatAdapter) =>
        Effect.gen(function* () {
          const channels = new Set((yield* store.all).filter(mine(on)).map(binding => binding.channel))
          for (const listed of (yield* listChannels).filter(onPlatform(on))) channels.add(listed.channel)

          return channels
        })

      /**
       * A top-level post in a bound channel from someone allowed to prompt there: a new notrecode thread on this server, its
       * chat thread started from that post. Anything else at the top level is not the bridge's.
       */
      const mirrorFromPost = (on: ChatAdapter, inbound: ChatInbound, text: string) =>
        Effect.gen(function* () {
          if (!(yield* boundChannels(on)).has(inbound.place)) return undefined
          // A paused channel opens no mirror: opening one is an answer.
          if (yield* isPaused({ thread: '', channel: inbound.place })) return undefined
          if (!(yield* mayPrompt(inbound.authorId, inbound.place, on))) return undefined
          if (!(yield* store.claim(`in:${on.platform}:${inbound.id}`, yield* Clock.currentTimeMillis))) return undefined
          const kernel = yield* handle.ready
          const title = (text.split('\n')[0] ?? text).slice(0, 80)
          const channel = yield* channelNamed(inbound.place)
          const project = channel?.project ?? null
          const thread = yield* kernel
            .invoke(threadsCreate, project === null ? { title } : { title, project })
            .pipe(withInvocation({ participant: bridgeParticipant, scope: {}, correlationId: `chat:${inbound.id}` }))
          const links = channel?.mode === 'links' ? ChatLinks.in(text) : []
          const recordIn = project ?? thread.project
          // Links are tracked before anything else happens: a failed mirror or turn still leaves every entry.
          const tracked: Tracking =
            links.length === 0
              ? { _tag: 'None' }
              : recordIn === null || !recordIn.startsWith('/')
                ? { _tag: 'NoProject' }
                : {
                    _tag: 'Tracked',
                    links: yield* trackLinks({ thread: thread.id, project: recordIn, links, postedBy: inbound.authorName, platform: whereOf(on.platform) }),
                  }
          const binding = yield* openMirror(on, {
            thread: thread.id,
            title,
            name: title,
            createdBy: bridgeParticipant.id,
            channel: inbound.place,
            guild: inbound.guild,
            fromMessage: inbound.id,
          })

          return { binding, tracked }
        })

      /**
       * A chat thread another server held, handed here by the relay because that server stayed offline (M50, D127
       * PROPOSED): a new notrecode thread on this server bound to the same chat thread, filed under the channel this server
       * listens in on that chat server (its profile and pause apply). Nothing opens on the platform: the conversation goes
       * on where people already are, and the relay's own line there said it moved. Whether a turn runs is `record`'s call.
       */
      const adoptMoved = (on: ChatAdapter, inbound: ChatInbound, text: string) =>
        Effect.gen(function* () {
          const moved = inbound.moved
          if (moved === undefined) return undefined
          const channel = (yield* listChannels).filter(onPlatform(on)).find(listed => listed.guild === inbound.guild)
          if (channel === undefined) return undefined
          if (!(yield* store.claim(`in:${on.platform}:${inbound.id}`, yield* Clock.currentTimeMillis))) return undefined
          const kernel = yield* handle.ready
          const title = (text.split('\n')[0] ?? text).slice(0, 80)
          const thread = yield* kernel
            .invoke(threadsCreate, channel.project === null ? { title } : { title, project: channel.project })
            .pipe(withInvocation({ participant: bridgeParticipant, scope: {}, correlationId: `chat:${inbound.id}` }))
          const binding: ChatBinding = {
            thread: thread.id,
            platform: on.platform,
            place: inbound.place,
            channel: channel.channel,
            guild: inbound.guild,
            url: moved.url,
            name: title,
            createdBy: bridgeParticipant.id,
            createdAt: yield* Clock.currentTimeMillis,
            lastSeen: null,
            route: { model: null, effort: null, agent: null },
          }
          yield* store.insert(binding)
          // A polling listener republishes its watch list: the conversation is listed as this server's own from now on.
          yield* on.admitGuild(inbound.guild)
          yield* earlierDigest(binding, inbound, on)
          const tracked: Tracking = { _tag: 'None' }

          return { binding, tracked }
        })

      /**
       * What was said in the chat thread before it moved here (M60, D147 PROPOSED): read once, up to the moved message,
       * and added as one bridge line ahead of it, so this server's agent answers knowing the conversation. Sent as the
       * bridge, so the mirror never posts it back; a platform without `earlier`, or a failed read, starts from the moved
       * message, as before.
       */
      const earlierDigest = (binding: ChatBinding, inbound: ChatInbound, on: ChatAdapter) =>
        Effect.gen(function* () {
          if (on.earlier === undefined) return
          const earlier = yield* on.earlier({ place: inbound.place, before: inbound.id, limit: earlierLimit })
          if (earlier.length === 0) return
          const lines = earlier.map(each => `${each.authorName}${each.bot ? ' (bot)' : ''}: ${clipText(each.text, earlierLineChars)}`)
          const kept: Array<string> = []
          let size = 0
          // The newest lines matter most: past the budget, the oldest go first.
          for (const line of lines.toReversed()) {
            if (size + line.length > earlierTotalChars) break
            kept.unshift(line)
            size += line.length + 1
          }
          const kernel = yield* handle.ready
          yield* kernel
            .invoke(messagesSend, {
              thread: binding.thread,
              parts: [{ _tag: 'Text', text: [`Earlier in this ${where} thread, before it moved to this server:`, ...kept].join('\n') }],
            })
            .pipe(withInvocation(invocationFor(binding, `${inbound.id}:earlier`)))
        }).pipe(Effect.catch(error => Effect.logWarning(`the earlier ${where} messages were not read`, { error: error._tag })))

      /** Write one entry file whole, under the project's `docs/inbox/links/`. */
      const writeEntry = (link: ChatLink) =>
        Effect.gen(function* () {
          const directory = path.join(link.project, ChatLinks.directory)
          yield* fs.makeDirectory(directory, { recursive: true })
          yield* fs.writeFileString(path.join(directory, `${link.entry}.md`), ChatLinks.entryMarkdown(link))
        }).pipe(
          Effect.mapError(
            error =>
              new ChatBridgeStorageFailed({
                message: `write the link entry ${link.entry}: ${error.message}`,
                hint: 'Check that the channel’s project is writable; `notre chat-bridge channels list` names it.',
              }),
          ),
        )

      /** An entry name nobody took in that project: `<date>-<slug>`, then `-2`, `-3`… */
      const freeEntry = (project: string, base: string) =>
        Effect.gen(function* () {
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each candidate depends on the previous one being taken
          for (let attempt = 1; ; attempt++) {
            const entry = attempt === 1 ? base : `${base}-${attempt}`
            const onDisk = yield* fs.exists(path.join(project, ChatLinks.directory, `${entry}.md`)).pipe(Effect.orElseSucceed(() => false))
            if (!onDisk && !(yield* store.hasLink(project, entry))) return entry
          }
        })

      /** One `○ idea` entry per link, stored and written before any agent sees them. */
      const trackLinks = (input: {
        readonly thread: string
        readonly project: string
        readonly links: ReadonlyArray<string>
        readonly postedBy: string
        readonly platform: string
      }) =>
        Effect.gen(function* () {
          const postedAt = yield* Clock.currentTimeMillis
          const day = new Date(postedAt).toISOString().slice(0, 10)
          return yield* Effect.forEach(input.links, url =>
            Effect.gen(function* () {
              const link: ChatLink = {
                entry: yield* freeEntry(input.project, `${day}-${ChatLinks.slugOf(url)}`),
                project: input.project,
                url,
                thread: input.thread,
                platform: input.platform,
                postedBy: input.postedBy,
                postedAt,
                status: 'idea',
                reason: null,
                summary: null,
              }
              yield* store.putLink(link)
              yield* writeEntry(link)

              return link
            }),
          )
        })

      const invocationFor = (binding: ChatBinding, id: string): Invocation => ({
        participant: bridgeParticipant,
        scope: { thread: binding.thread },
        correlationId: `chat:${id}`,
      })
      /** The profile a channel's threads run as when their binding picked none. */
      const profileOf = (channel: string) => Effect.map(channelNamed(channel), listed => listed?.profile ?? defaultProfile)
      /** What a turn the bridge starts on a mirrored thread runs on: the binding's picks, else its channel's profile. */
      const routedTurn = Effect.fnUntraced(function* (binding: ChatBinding) {
        const run: OwnerTurn = { threadId: binding.thread, agent: binding.route.agent ?? (yield* profileOf(binding.channel)) }
        if (binding.route.model !== null) run.model = binding.route.model
        if (binding.route.effort !== null) run.reasoningEffort = binding.route.effort

        return run
      })
      const runTurn = (binding: ChatBinding, options: { readonly wait?: boolean } = {}) =>
        Effect.gen(function* () {
          const kernel = yield* handle.ready
          const run = yield* routedTurn(binding)
          if (options.wait === true) run.wait = true
          return yield* kernel.invoke(agentRun, run)
        })

      /** The typed part a relayed chat post carries, so the thread knows who wrote it where and the mirror skips it. */
      const inboundPart = (inbound: ChatInbound, platform: string) =>
        ({
          _tag: 'Extension',
          kind: chatInboundExtension,
          data: {
            platform,
            place: inbound.place,
            messageId: inbound.id,
            authorId: inbound.authorId,
            authorName: inbound.authorName,
          },
        }) as const

      /**
       * Whether a thread admits Discord guests right now: its setting is on and the members plugin decides rights here. With
       * sharing off nothing would confine a guest to its grant, so the bridge fails closed to today's plain line.
       */
      const guestsOf = (thread: string) =>
        Effect.gen(function* () {
          const setting = yield* store.guests(thread)
          if (setting === undefined) return undefined
          const kernel = yield* handle.ready
          const confined = yield* kernel.operation(ChatGuests.shareOperation).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          )

          return confined ? setting : undefined
        })

      /**
       * Multiplayer M57 (D141 PROPOSED): a guest's platform picture on their profile, so the timeline and presence show
       * their face rather than initials. Profiles hold bytes, never a URL, so the bridge fetches them, in the background:
       * a slow image host never holds the intake, so no one's post waits on it. Like the name, the key is stored only
       * once `participants.setFor` took the bytes; a failure waits `pictures`' backoff before the next try.
       */
      const wearPicture = (input: {
        readonly thread: string
        readonly user: string
        readonly picture: string
        readonly key: string
        readonly subject: string
        readonly owner: Invocation
        readonly on: ChatAdapter
      }) =>
        Effect.gen(function* () {
          const kernel = yield* handle.ready
          const fetch = input.on.avatar
          const avatar =
            fetch === undefined
              ? undefined
              : yield* fetch({ user: input.user, key: input.picture }).pipe(
                  Effect.map(bytes => (bytes === undefined ? undefined : ChatGuests.avatarOf(bytes))),
                  Effect.orElseSucceed(() => undefined),
                )
          const pictured =
            avatar !== undefined &&
            (yield* kernel.invokeEncoded(ChatGuests.nameOperation, { participant: input.subject, avatar }).pipe(
              withInvocation(input.owner),
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            ))
          if (pictured) yield* store.updateGuest({ thread: input.thread, platform: input.on.platform, user: input.user, avatar: input.picture })

          return pictured
        }).pipe(
          Effect.catch(error => Effect.as(Effect.logWarning(`a ${whereOf(input.on.platform)} guest’s picture was not saved: ${error.message}`), false)),
          Effect.flatMap(pictured =>
            Effect.flatMap(Clock.currentTimeMillis, now => Effect.sync(() => (pictured ? pictures.succeeded(input.key) : pictures.failed(input.key, now)))),
          ),
        )

      /**
       * Multiplayer M45 (D116): a person who may not prompt, on a thread whose owner let guests in. They act as
       * `bridge:<platform>:<user>` — shared this thread once, with read and the owner's chosen right, on behalf of whoever
       * turned guests on — so the members policy, not the bridge, holds them to it. A share the owner revoked is never
       * minted again: the guest is told in one line and the post goes nowhere. Answers the invocation a queued post's turn
       * runs as, or undefined when no turn follows. That turn runs as the bridge alone, exactly like a prompter's: only the
       * share is made on the owner's behalf. A turn on the owner's behalf would make the agent the owner's own, so a shared
       * thread's approval policy (D48) would never ask before a stranger's turn changed the workspace.
       */
      const recordGuest = (input: {
        readonly binding: ChatBinding
        readonly inbound: ChatInbound
        readonly text: string
        readonly deferred: boolean
        readonly claimed?: boolean
        readonly advance: boolean
        readonly guests: { readonly rights: Exclude<ChatGuestRights, 'off'>; readonly setBy: string }
      }) =>
        Effect.gen(function* () {
          const kernel = yield* handle.ready
          const thread = input.binding.thread
          // The guest is on the platform the mirror is: their claim, subject and picture are that platform's.
          const on = adapterOf(input.binding.platform)
          const added = input.claimed === true || (yield* store.claim(`in:${on.platform}:${input.inbound.id}`, yield* Clock.currentTimeMillis))
          const advance = input.advance ? store.seen(input.binding, input.inbound.id) : Effect.void
          if (!added) return yield* Effect.as(advance, undefined)
          const owner: Invocation = {
            participant: { ...bridgeParticipant, onBehalfOf: { id: input.guests.setBy, kind: 'human' } },
            scope: { thread },
            correlationId: `chat:${input.inbound.id}`,
          }
          const refuse = (why: string) =>
            Effect.gen(function* () {
              yield* advance
              const at = yield* Clock.currentTimeMillis
              const refusedKey = `${thread}\u0000${on.platform}\u0000${input.inbound.authorId}\u0000${why}`
              const last = refusedAt.get(refusedKey)
              if (last !== undefined && at - last < refusalEveryMs) return undefined
              for (const [key, told] of refusedAt) if (at - told >= refusalEveryMs) refusedAt.delete(key)
              refusedAt.set(refusedKey, at)
              yield* on.post({ place: input.binding.place, text: ChatGuests.refusal(input.inbound.authorName, why) }).pipe(Effect.ignore)

              return undefined
            })
          const subject = ChatGuests.subject(on.platform, input.inbound.authorId)
          if (subject === undefined) return yield* refuse('this chat account has no id a share can name')
          const admitted = yield* store.admitted({ thread, platform: on.platform, user: input.inbound.authorId })
          const before = admitted === undefined ? undefined : ChatGuests.rightsOf(admitted.rights)
          if (admitted === undefined) {
            const shared = yield* kernel
              .invokeEncoded(ChatGuests.shareOperation, { thread, with: subject, rights: ChatGuests.grantOf(input.guests.rights) })
              .pipe(withInvocation(owner), Effect.result)
            if (shared._tag === 'Failure') return yield* refuse('the owner’s share did not go through')
            yield* store.admit({
              thread,
              platform: on.platform,
              user: input.inbound.authorId,
              // The name the profile holds, stored only once `participants.setFor` took it: empty until then, so a
              // failed first try is tried again on the next post.
              name: '',
              rights: input.guests.rights,
              at: yield* Clock.currentTimeMillis,
            })
          }
          const name = ChatGuests.nameOf(input.inbound.authorName)
          if (name !== undefined && name !== admitted?.name) {
            // The timeline and presence name a participant from its profile: without this a guest reads as a raw
            // Discord id. Best effort — with participants off the post still lands, under the platform's default name.
            // The stored name changes only when the profile took it, so a failure is tried again on the next post.
            const named = yield* kernel.invokeEncoded(ChatGuests.nameOperation, { participant: subject, name }).pipe(
              withInvocation(owner),
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            )
            if (named) yield* store.updateGuest({ thread, platform: on.platform, user: input.inbound.authorId, name })
          }
          const picture = input.inbound.authorAvatar
          if (picture !== undefined && picture !== '' && picture !== admitted?.avatar && on.avatar !== undefined) {
            const key = GuestPictures.key(on.platform, input.inbound.authorId, picture)
            if (pictures.claim(key, yield* Clock.currentTimeMillis))
              yield* wearPicture({ thread, user: input.inbound.authorId, picture, key, subject, owner, on }).pipe(Effect.forkIn(pluginScope))
          }
          // The thread's setting now, read at each post, not the one they were admitted with (M50): a guest demoted to
          // comment queues again once the setting goes back to queue. Their share follows the setting while it still
          // stands; one the owner revoked is never minted again. When the share cannot follow, the narrower of the two
          // holds: a setting moved to comment keeps them to comment even if their share could not be narrowed.
          const followed =
            before === undefined ||
            before === input.guests.rights ||
            (yield* Effect.gen(function* () {
              const access = yield* kernel.invokeEncoded(ChatGuests.accessOperation, { thread }).pipe(
                withInvocation(owner),
                Effect.map(ChatGuests.accessOf),
                Effect.orElseSucceed(() => undefined),
              )
              if (access?.grants.some(grant => grant.participant === subject) !== true) return false
              const reshared = yield* kernel
                .invokeEncoded(ChatGuests.shareOperation, { thread, with: subject, rights: ChatGuests.grantOf(input.guests.rights) })
                .pipe(withInvocation(owner), Effect.result)
              if (reshared._tag === 'Failure') return false
              yield* store.updateGuest({ thread, platform: on.platform, user: input.inbound.authorId, rights: input.guests.rights })

              return true
            }))
          const rights = followed ? input.guests.rights : ChatGuests.narrower(before ?? input.guests.rights, input.guests.rights)
          const as: Invocation = { participant: { id: subject, kind: 'human' }, scope: { thread }, correlationId: `chat:${input.inbound.id}` }
          if (rights === 'comment') {
            const latest = yield* kernel.invoke(messagesList, { thread, order: 'desc', limit: 1 }).pipe(withInvocation(as), Effect.result)
            const message = latest._tag === 'Success' ? latest.success.messages[0] : undefined
            if (message === undefined) return yield* refuse(latest._tag === 'Failure' ? ChatGuests.revoked : 'there is no message to comment on yet')
            const commented = yield* kernel
              .invokeEncoded(ChatGuests.commentOperation, { thread, message: message.id, text: input.text })
              .pipe(withInvocation(as), Effect.result)
            if (commented._tag === 'Failure') return yield* refuse(ChatGuests.revoked)

            return yield* Effect.as(advance, undefined)
          }
          const sent = yield* kernel
            .invoke(messagesSend, {
              thread,
              parts: [{ _tag: 'Text', text: `${input.inbound.authorName} (${whereOf(on.platform)}): ${input.text}` }, inboundPart(input.inbound, on.platform)],
            })
            .pipe(withInvocation(as), Effect.result)
          if (sent._tag === 'Failure') return yield* refuse(ChatGuests.revoked)
          yield* advance

          return input.deferred ? undefined : invocationFor(input.binding, input.inbound.id)
        })

      /**
       * One chat post into its thread. Answers the invocation its turn runs as — the bridge, for a prompter and for an
       * admitted guest alike — or undefined when it starts none (a plain line, a duplicate, a pause).
       */
      const record = (input: {
        readonly binding: ChatBinding
        readonly inbound: ChatInbound
        readonly deferred: boolean
        readonly claimed?: boolean
        readonly advance: boolean
      }) =>
        Effect.gen(function* () {
          const text = input.inbound.text.trim()
          if (text === '' || input.inbound.guild !== input.binding.guild) return undefined
          const on = adapterOf(input.binding.platform)
          const allowed = yield* mayPrompt(input.inbound.authorId, input.binding.channel, on)
          const guests = allowed ? undefined : yield* guestsOf(input.binding.thread)
          if (guests !== undefined) return yield* recordGuest({ ...input, text, guests })
          const kernel = yield* handle.ready
          return yield* Effect.gen(function* () {
            const added = input.claimed === true || (yield* store.claim(`in:${on.platform}:${input.inbound.id}`, yield* Clock.currentTimeMillis))
            if (added) {
              yield* kernel
                .invoke(messagesSend, {
                  thread: input.binding.thread,
                  parts: [{ _tag: 'Text', text: `${input.inbound.authorName} (${whereOf(on.platform)}): ${text}` }, inboundPart(input.inbound, on.platform)],
                })
                .pipe(withInvocation(invocationFor(input.binding, input.inbound.id)))
              if (input.deferred && allowed && offersEnabled) yield* store.addToOffer(input.binding.thread, input.inbound.id)
            }
            if (input.advance) yield* store.seen(input.binding, input.inbound.id)

            return added && allowed && !input.deferred ? invocationFor(input.binding, input.inbound.id) : undefined
          }).pipe(sql.withTransaction)
        })

      const recover = (binding: ChatBinding) =>
        adapterOf(binding.platform)
          .history({ place: binding.place, guild: binding.guild, after: binding.lastSeen ?? binding.place })
          .pipe(
            Stream.runForEach(inbound => record({ binding, inbound, deferred: true, advance: true })),
            Effect.tap(() => Effect.sync(() => historyGaps.delete(binding.place))),
            Effect.catch(error => {
              historyGaps.add(binding.place)
              return Effect.logWarning(`${whereOf(binding.platform)} history was not fully recovered`, {
                thread: binding.thread,
                error: error._tag,
                hint: 'Check the bot’s Read Message History permission; reconnect or resume to retry.',
              })
            }),
          )
      /** Every mirror `on` listens for, read after its last seen message once that listener is ready. */
      const recoverAll = (on: ChatAdapter) =>
        Effect.flatMap(store.all, bindings =>
          Effect.forEach(bindings.filter(mine(on)), binding => recover(binding).pipe(intake.withPermit), { discard: true }),
        ).pipe(Effect.catch(error => Effect.logWarning(error.message)))

      /**
       * The conversations a routed relay's failover handed to another server while this one was away (M50, D127
       * PROPOSED), told before `recoverAll`: each binding is dropped here, so its Discord history is not read again and
       * nothing is answered beside the new owner, and the next watch list leaves it out. The notrecode thread stays, its
       * history intact; binding it again is the owner's choice. A place this server does not mirror is ignored.
       */
      const movedAway = (on: ChatAdapter, places: ReadonlyArray<string>) =>
        Effect.forEach(
          places,
          place =>
            Effect.gen(function* () {
              const binding = yield* store.byPlace(place)
              if (binding === undefined || !mine(on)(binding)) return
              yield* store.remove(binding.thread)
              historyGaps.delete(place)
              yield* Effect.logWarning('a mirrored thread moved to another NOTREcode server while this one was away', {
                thread: binding.thread,
                place,
                hint: 'The relay gave it to a server that was online; this thread keeps its history. Bind it again with `notre chat-bridge bind` to take it back.',
              })
            }).pipe(
              intake.withPermit,
              Effect.catch(error => Effect.logWarning(error.message)),
            ),
          { discard: true },
        )

      /** Each of `on`'s mirrors after its last seen message, and each of its listened channels: what a polling listener reads. */
      const watchedPlaces = (on: ChatAdapter) =>
        Effect.gen(function* () {
          const mirrors = (yield* store.all.pipe(Effect.orElseSucceed(() => []))).filter(mine(on)).map(binding => ({
            place: binding.place,
            guild: binding.guild,
            after: binding.lastSeen ?? binding.place,
            kind: 'mirror' as const,
          }))
          const channels = (yield* store.channels.pipe(Effect.orElseSucceed(() => []))).filter(onPlatform(on)).map(channel => ({
            place: channel.channel,
            guild: channel.guild,
            kind: 'channel' as const,
          }))

          return [...mirrors, ...channels]
        })

      const relayIn = (on: ChatAdapter, inbound: ChatInbound) =>
        Effect.gen(function* () {
          const started = yield* Effect.gen(function* () {
            const found = yield* store.byPlace(inbound.place)
            // Another platform's mirror is never this listener's, whatever its place is called.
            const mirrored = found !== undefined && mine(on)(found) ? found : undefined
            const text = inbound.text.trim()
            if (text === '') return undefined
            const opened = mirrored === undefined ? ((yield* adoptMoved(on, inbound, text)) ?? (yield* mirrorFromPost(on, inbound, text))) : undefined
            const target = mirrored ?? opened?.binding
            if (target === undefined) return undefined
            const deferred = (yield* isPaused(target)) || historyGaps.has(target.place)
            const runAs = yield* record({
              binding: target,
              inbound,
              deferred,
              claimed: mirrored === undefined,
              advance: !historyGaps.has(target.place),
            }).pipe(Effect.tapError(() => Effect.sync(() => historyGaps.add(target.place))))
            const tracked = opened?.tracked
            if (tracked?._tag === 'NoProject') {
              yield* on.post({
                place: target.place,
                text: `No repository to record these links in: set one with \`notre chat-bridge channels set --channel ${target.channel} --project <path>\`, then post them again.`,
              })
              return undefined
            }
            if (tracked?._tag === 'Tracked' && runAs !== undefined) {
              const kernel = yield* handle.ready
              yield* kernel
                .invoke(messagesSend, {
                  thread: target.thread,
                  parts: [{ _tag: 'Text', text: ChatLinks.researchRequest({ thread: target.thread, links: tracked.links }) }],
                })
                .pipe(withInvocation(invocationFor(target, `${inbound.id}:links`)))
            }

            return runAs === undefined ? undefined : { target, runAs }
          }).pipe(intake.withPermit)
          if (started === undefined || (yield* isPaused(started.target))) return
          const binding = started.target
          // Followed to its end in the background, so the listener hands over the next message at once: a turn that fails
          // or parks for an approval later says so in chat, where the person who started it is waiting.
          yield* runTurn(binding, { wait: true }).pipe(
            withInvocation(started.runAs),
            Effect.flatMap(ended => rested(binding, ended)),
            Effect.catch(error => on.post({ place: binding.place, text: `No turn started: ${'hint' in error ? error.hint : error._tag}` }).pipe(Effect.ignore)),
            Effect.forkIn(pluginScope),
          )
        }).pipe(Effect.catch(error => Effect.logWarning(`a ${whereOf(on.platform)} message was not added to its thread`, { error: error._tag })))

      /** A parked run's pending wait: its key, the sentence that says what it asks, and the digest of the call it asks for. */
      const pendingOf = (runId: string) =>
        Effect.gen(function* () {
          const kernel = yield* handle.ready
          const detail = yield* kernel.invoke(runsGet, { runId }).pipe(Effect.orElseSucceed(() => undefined))

          return {
            state: detail?.state ?? null,
            key: detail?.pendingApproval?.key ?? null,
            reason: detail?.pendingApproval?.reason ?? null,
            digest: detail?.pendingApproval?.request?.digest ?? null,
          }
        })

      /**
       * Where a chat-started turn came to rest, said in its mirror: a failure names the command that shows why; a wait for
       * an approval posts its line with Approve and Deny buttons, so a person allowed to prompt answers it in one click.
       */
      const rested = (binding: ChatBinding, ended: { readonly runId: string; readonly state: string }) =>
        Effect.gen(function* () {
          const on = adapterOf(binding.platform)
          if (ended.state === 'failed') return yield* on.post({ place: binding.place, text: failedNote(ended.runId) })
          if (ended.state !== 'waitingApproval') return
          const pending = yield* pendingOf(ended.runId)
          if (pending.key !== null && pending.digest !== null)
            yield* store.recordApproval(ended.runId, pending.key, pending.digest, yield* Clock.currentTimeMillis)
          yield* on.post({ place: binding.place, text: approvalNote(ended.runId, pending.reason), buttons: approvalButtons(ended.runId, pending.key) })
        }).pipe(Effect.ignore)

      /** After a click resumed a run, the mirror hears where it rests next: the next approval gets its own buttons. */
      const followResumed = (binding: ChatBinding, runId: string, since: number) =>
        Effect.gen(function* () {
          const kernel = yield* handle.ready
          const next = yield* kernel.stream(runsWatch, { runId }).pipe(
            Stream.filter(entry => entry.at >= since && entry.event._tag === 'Lifecycle' && RunStates.isResting(entry.event.state)),
            Stream.runHead,
          )
          if (next._tag === 'None' || next.value.event._tag !== 'Lifecycle') return
          yield* rested(binding, { runId, state: next.value.event.state })
        }).pipe(Effect.ignore, Effect.forkIn(pluginScope))

      const reply = (text: string): ChatPressAnswer => ({ _tag: 'Reply', text })

      /**
       * A click on an approval button. Only a person allowed to prompt in that mirror answers (golden rule 12: approving
       * is a person's decision, and a listed person's click is one); `runs.approve` / `runs.reject` run as that person, so
       * the run records who answered. The message then reads who did, for everyone, and loses its buttons.
       */
      const answerPress = (on: ChatAdapter, press: ChatPress) =>
        Effect.gen(function* () {
          const asked = approvalPress.exec(press.button)
          if (asked === null) return reply('This button is not one this NOTREcode server posted.')
          const runId = asked[1] ?? ''
          const answer = asked[2] === 'deny' ? 'deny' : 'approve'
          const approval = asked[3]
          const found = yield* store.byPlace(press.place)
          const binding = found !== undefined && mine(on)(found) ? found : undefined
          if (binding === undefined && press.moved === true)
            return reply(
              'This button was posted by the NOTREcode server that held this chat thread before it moved here; that server is offline, so nothing changed. Ask again in a message.',
            )
          if (binding === undefined) return reply('This thread is not mirrored from notrecode.')
          if (!(yield* mayPrompt(press.authorId, binding.channel, on)))
            return reply('Only the people this installation lets prompt here (`chat-bridge.prompters`) answer its permission requests. Nothing changed.')
          const pending = yield* pendingOf(runId)
          if (pending.state !== 'waitingApproval' || (approval !== undefined && pending.key !== approval))
            return { _tag: 'Update', text: 'This permission request was already answered; `notre runs show` has the outcome.' } as const
          // The digest of the call the buttons were posted for: a wait that now asks for another call refuses the press.
          const shownDigest =
            approval === undefined
              ? pending.digest
              : ((yield* store.approvalDigest(runId, approval).pipe(Effect.orElseSucceed(() => undefined))) ?? pending.digest)
          const kernel = yield* handle.ready
          const person: Invocation = {
            participant: { id: `chat:${on.platform}:${press.authorId}`, kind: 'human' },
            scope: { thread: binding.thread },
            correlationId: `chat:${press.id}`,
          }
          const reason = `Denied in ${whereOf(on.platform)}`
          const request = shownDigest === null ? {} : { request: shownDigest }
          const answered =
            answer === 'approve'
              ? yield* kernel.invoke(runsApprove, { runId, ...(approval === undefined ? {} : { approval }), ...request }).pipe(withInvocation(person))
              : yield* kernel.invoke(runsReject, { runId, reason, ...(approval === undefined ? {} : { approval }), ...request }).pipe(withInvocation(person))
          if (!answered.recorded || answered.decision === null)
            return { _tag: 'Update', text: 'This permission request was already answered; `notre runs show` has the outcome.' } as const
          yield* followResumed(binding, runId, answered.decision.at)

          // Slack has no silent mention, so its adapter hands the person's name (M59); Discord's mention notifies nobody.
          const who = press.authorName ?? on.mention(press.authorId)
          const verdict = answer === 'approve' ? `✅ Approved by ${who}` : `❌ Denied by ${who}`
          return { _tag: 'Update', text: [verdict, ...quoted(pending.reason)].join('\n') } as const
        }).pipe(
          Effect.catch(error => Effect.succeed(reply(`That did not work: ${'hint' in error ? error.hint : error._tag}`))),
          Effect.catchCause(cause =>
            Effect.as(
              Effect.logWarning(`a ${whereOf(on.platform)} button press failed: ${Cause.pretty(cause)}`),
              reply('That did not work; `notre chat-bridge status` says why.'),
            ),
          ),
        )

      /** The model and profile ids a route may name, read from their operations each time. */
      const routeChoices = Effect.gen(function* () {
        const kernel = yield* handle.ready
        const models = yield* kernel.invoke(modelsList, {}).pipe(Effect.orElseSucceed(() => []))
        const agents = yield* kernel.invoke(agentsList, {}).pipe(Effect.orElseSucceed(() => []))

        return {
          model: models.filter(model => model.available).map(modelIdOf),
          profile: agents.map(agent => agent.id),
          effort: Array.from<string>(reasoningEfforts),
        }
      })

      /** One route change, checked against the choices; the refusal names them. */
      const changeRoute = (input: { readonly thread: string; readonly model?: string; readonly effort?: string; readonly agent?: string }) =>
        Effect.gen(function* () {
          const binding = yield* store.byThread(input.thread)
          if (binding === undefined)
            return yield* new ChatBridgeRefused({
              message: `thread ${input.thread} is not mirrored`,
              hint: 'Mirror it first with `notre chat-bridge bind --thread <id>`.',
            })
          const choices = yield* routeChoices
          const pick = <K extends 'model' | 'profile' | 'effort'>(kind: K, value: string | undefined, current: string | null) => {
            if (value === undefined) return Effect.succeed(current)
            if (value === '') return Effect.succeed(null)
            if (choices[kind].includes(value)) return Effect.succeed(value)
            return Effect.fail(
              new ChatBridgeRefused({ message: `${value} is not a ${kind} here`, hint: `Pick one of: ${choices[kind].join(', ') || 'none configured'}.` }),
            )
          }
          const model = yield* pick('model', input.model, binding.route.model)
          const agent = yield* pick('profile', input.agent, binding.route.agent)
          const effortValue = yield* pick('effort', input.effort, binding.route.effort)
          const effort = reasoningEfforts.find(each => each === effortValue) ?? null
          const route = { model, effort, agent }
          yield* store.setRoute(input.thread, route)

          return { ...binding, route }
        })

      const fieldOf = { model: 'model', effort: 'effort', profile: 'agent' } as const

      /** A slash command: only someone allowed to prompt sets the route; anyone sees the choices while typing. */
      const answerCommand = (on: ChatAdapter, command: ChatCommand) =>
        Effect.gen(function* () {
          if (command.kind === 'suggest') {
            const choices = (yield* routeChoices)[command.name]
            const typed = command.value.toLowerCase()
            return { _tag: 'Choices', choices: choices.filter(choice => choice.toLowerCase().includes(typed)).slice(0, maxChoices) } as const
          }
          const found = yield* store.byPlace(command.place)
          const binding = found !== undefined && mine(on)(found) ? found : undefined
          if (binding === undefined && command.moved === true)
            return {
              _tag: 'Reply',
              text: 'This chat thread just moved to this NOTREcode server from one that stayed offline. Post a message here first so this server takes it up, then run the command again.',
            } as const
          if (binding === undefined) return { _tag: 'Reply', text: 'This thread is not mirrored from notrecode.' } as const
          if (!(yield* mayPrompt(command.authorId, binding.channel, on)))
            return { _tag: 'Reply', text: 'Only the people this installation lets prompt here (`chat-bridge.prompters`) set what its turns run on.' } as const
          const changed = yield* changeRoute({ thread: binding.thread, [fieldOf[command.name]]: command.value })
          const set =
            command.name === 'model'
              ? changed.route.model
              : command.name === 'effort'
                ? changed.route.effort
                : (changed.route.agent ?? (yield* profileOf(binding.channel)))

          return { _tag: 'Reply', text: `Next turns here use ${set ?? 'the thread default'}.` } as const
        }).pipe(
          Effect.catchTag('ChatBridgeRefused', error => Effect.succeed({ _tag: 'Reply', text: `${error.message}. ${error.hint}` } as const)),
          Effect.catchCause(cause =>
            Effect.as(Effect.logWarning(`a ${whereOf(on.platform)} command failed: ${Cause.pretty(cause)}`), {
              _tag: 'Reply',
              text: 'That did not work; `notre chat-bridge status` says why.',
            } as const),
          ),
        )

      const move = contribute(chatBridgeMove).impl({
        name: 'chat-bridge',
        run: input =>
          Effect.gen(function* () {
            const binding = yield* store.byThread(input.thread)
            if (binding === undefined)
              return yield* new ChatBridgeRefused({
                message: `thread ${input.thread} is not mirrored`,
                hint: 'Mirror it with `notre chat-bridge bind --thread <id> --channel <id>`.',
              })
            const guild = input.guild ?? binding.guild
            if (input.confirm !== true || (input.channel === binding.channel && guild === binding.guild)) return { binding, moved: false }
            const on = adapterOf(binding.platform)
            const opened = yield* on.openThread({ name: binding.name, channel: input.channel, guild })
            yield* store.move({ thread: binding.thread, place: opened.place, channel: opened.channel, guild: opened.guild, url: opened.url })
            yield* on
              .post({ place: binding.place, text: `This mirror moved to ${opened.url}; this thread keeps its history.` })
              .pipe(Effect.catchTag('ChatAdapterFailed', error => Effect.logWarning(`the move pointer was not posted: ${error.message}`)))
            yield* on.post({ place: opened.place, text: `Mirroring the NOTREcode thread “${binding.name}” here now (moved from ${binding.url}).` })

            return { binding: { ...binding, place: opened.place, channel: opened.channel, guild: opened.guild, url: opened.url }, moved: true }
          }),
      })

      const route = contribute(chatBridgeRoute).impl({
        name: 'chat-bridge',
        run: input => Effect.map(changeRoute(input), binding => ({ binding })),
      })

      const bind = contribute(chatBridgeBind).impl({
        name: 'chat-bridge',
        run: input =>
          Effect.gen(function* () {
            const on = input.platform === undefined ? adapter : adapters.find(each => each.platform === input.platform)
            if (on === undefined)
              return yield* new ChatBridgeRefused({
                message: `this server bridges ${everywhere}, not ${platformName(input.platform ?? '')}`,
                hint: 'List both in chat-bridge.platforms to mirror on either, or leave --platform out.',
              })
            const existing = yield* store.byThread(input.thread)
            if (existing !== undefined) return { binding: existing, created: false }
            const kernel = yield* handle.ready
            const thread = yield* kernel.invoke(threadsGet, { thread: input.thread })
            const name = input.name ?? thread.title
            const binding = yield* openMirror(on, {
              thread: thread.id,
              title: thread.title,
              name,
              createdBy: (yield* CurrentInvocation).participant.id,
              channel: input.channel,
              guild: input.guild,
            })

            return { binding, created: true }
          }).pipe(
            Effect.catchTag('ThreadNotFound', error =>
              Effect.fail(new ChatBridgeRefused({ message: `no thread ${error.thread} to mirror`, hint: 'Pick a thread id from `notre threads list`.' })),
            ),
            Effect.catchTag('ThreadsStorageFailure', error =>
              Effect.fail(
                new ChatBridgeStorageFailed({
                  message: `read the thread to mirror: ${error.message}`,
                  hint: 'Check the installation database with `notre doctor`, then retry.',
                }),
              ),
            ),
          ),
      })

      const bindings = contribute(chatBridgeBindings).impl({ name: 'chat-bridge', run: () => Effect.map(store.all, all => ({ bindings: all })) })

      const unbind = contribute(chatBridgeUnbind).impl({
        name: 'chat-bridge',
        run: input =>
          Effect.gen(function* () {
            const binding = yield* store.byThread(input.thread)
            if (binding === undefined || input.confirm !== true) return { binding: binding ?? null, removed: false }
            yield* store.remove(input.thread)
            yield* adapterOf(binding.platform)
              .post({ place: binding.place, text: 'This thread is no longer mirrored from NOTREcode; its history stays here.' })
              .pipe(Effect.catchTag('ChatAdapterFailed', error => Effect.logWarning(`the closing line was not posted: ${error.message}`)))

            return { binding, removed: true }
          }),
      })

      const status = contribute(chatBridgeStatus).impl({
        name: 'chat-bridge',
        run: () =>
          Effect.gen(function* () {
            // Together, a platform that is not set up yet still answers under its own name, beside the one that is.
            const connections = yield* Effect.forEach(adapters, each =>
              Effect.map(each.connection, connection => (together && connection.platform === 'none' ? { ...connection, platform: each.platform } : connection)),
            )
            // The relay is Discord's; whichever platform is first, its status is the one a relay reports.
            const relays = yield* Effect.forEach(adapters, each => each.relay)

            return {
              connection: connections[0] ?? (yield* adapter.connection),
              ...(together ? { connections } : {}),
              bindings: (yield* store.all).length,
              pauses: yield* pausesNow,
              relay: relays.find(relay => relay !== null) ?? null,
              prompting: yield* prompting,
            }
          }),
      })

      const pause = contribute(chatBridgePause).impl({
        name: 'chat-bridge',
        run: input =>
          Effect.gen(function* () {
            if (input.thread !== undefined && input.channel !== undefined)
              return yield* new ChatBridgeRefused({
                message: 'pause one of a thread, a channel or everything, not both',
                hint: 'Pass only `--thread <id>`, only `--channel <id>`, or neither to pause everything.',
              })
            const span = input.for === undefined ? undefined : ChatPauses.durationOf(input.for)
            if (input.for !== undefined && span === undefined)
              return yield* new ChatBridgeRefused({
                message: `“${input.for}” is not a duration`,
                hint: 'Say how long as a number and a unit, such as `30 minutes`, `1 hour` or `2d`, or leave `--for` out to pause until resumed.',
              })
            if (input.thread !== undefined && (yield* store.byThread(input.thread)) === undefined)
              return yield* new ChatBridgeRefused({
                message: `thread ${input.thread} is not mirrored`,
                hint: 'Pick a mirrored thread from `notre chat-bridge bindings`.',
              })
            const now = yield* Clock.currentTimeMillis
            const paused: ChatPause = {
              scope: input.thread !== undefined ? 'thread' : input.channel !== undefined ? 'channel' : 'all',
              target: input.thread ?? input.channel ?? null,
              pausedBy: (yield* CurrentInvocation).participant.id,
              pausedAt: now,
              until: span === undefined ? null : now + span,
            }
            yield* store.pause(paused)
            yield* Queue.offer(pausesChanged, undefined)
            const covered = (yield* store.all).filter(binding => ChatPauses.covers(paused, binding))
            yield* tell(covered, ChatPauses.pausedLine(paused))

            return { pause: paused, mirrors: covered.length }
          }).pipe(intake.withPermit),
      })

      const resume = contribute(chatBridgeResume).impl({
        name: 'chat-bridge',
        run: input =>
          Effect.gen(function* () {
            if (input.thread !== undefined && input.channel !== undefined)
              return yield* new ChatBridgeRefused({
                message: 'resume one scope, not both',
                hint: 'Pass only `--thread <id>`, only `--channel <id>`, or neither to resume the global pause.',
              })
            const scope = input.thread !== undefined ? 'thread' : input.channel !== undefined ? 'channel' : 'all'
            const target = input.thread ?? input.channel ?? null
            const found = (yield* store.pauses).find(each => each.scope === scope && each.target === target)
            if (found === undefined) return { resumed: null, mirrors: 0 }
            const freed = yield* endPause(found, (yield* CurrentInvocation).participant.id)

            return { resumed: found, mirrors: freed.length }
          }),
      })

      /**
       * Whether the caller may change `thread`'s Discord guests (D126 PROPOSED), the one rule the switch and
       * `chatBridge.guests` share. Under an organization: whoever may share the thread (`mayShare`, the creator rule
       * included). With none, the members guard lets every token holder through, so only the installation owner may,
       * as invitations decide (`invites` `requireManage`): letting strangers in spends the owner's tokens. A guest never
       * may, and an answer the members plugin cannot give is no.
       */
      const mayFlipGuests = (thread: string) =>
        Effect.gen(function* () {
          const caller = (yield* CurrentInvocation).participant
          if (isGuestSubject(caller.id)) return false
          const kernel = yield* handle.ready
          const access = yield* kernel.invokeEncoded(ChatGuests.accessOperation, { thread }).pipe(
            Effect.map(ChatGuests.accessOf),
            Effect.orElseSucceed(() => undefined),
          )
          if (access === undefined) return false
          if (access.enforced === true) return access.mayShare === true
          return yield* kernel.invokeEncoded(ChatGuests.meOperation, {}).pipe(
            Effect.map(ChatGuests.ownsInstallation),
            Effect.orElseSucceed(() => false),
          )
        })

      const threadState = contribute(chatBridgeThread).impl({
        name: 'chat-bridge',
        run: input =>
          Effect.gen(function* () {
            const binding = yield* store.byThread(input.thread)
            if (binding === undefined) return { pause: null, offer: null }
            const pause = (yield* pausesNow).find(each => ChatPauses.covers(each, binding)) ?? null
            const guests = (yield* store.guests(input.thread))?.rights ?? 'off'
            // The switch is the caller's only where `chatBridge.guests` would let them flip it: a person, sharing on
            // (the members plugin answers access at all), and `mayFlipGuests`. Not `manage` among their rights: a
            // member's role carries it through renaming, yet shares only threads they created, and would see a switch
            // that always refuses. Anything else fails closed.
            const guestsSwitch = (yield* callerIsPerson) && (yield* mayFlipGuests(input.thread))

            return {
              pause,
              offer: pause === null && offersEnabled ? yield* store.offer(input.thread) : null,
              guests,
              guestsSwitch,
              platform: binding.platform,
            }
          }),
      })

      const catchUp = contribute(chatBridgeCatchUp).impl({
        name: 'chat-bridge',
        run: input =>
          Effect.gen(function* () {
            if (!offersEnabled) return { decided: false }
            const binding = yield* Effect.gen(function* () {
              const current = yield* store.byThread(input.thread)
              if (current === undefined || (yield* isPaused(current))) return undefined

              return (yield* store.takeOffer(input.thread, input.through)) ? current : undefined
            }).pipe(intake.withPermit)
            if (binding === undefined) return { decided: false }
            if (input.action === 'run')
              yield* runTurn(binding).pipe(
                Effect.mapError(
                  error =>
                    new ChatBridgeRefused({
                      message: 'The catch-up turn did not complete',
                      hint:
                        ('hint' in error ? error.hint : undefined) ?? 'The messages are still in the thread. Check Runs before asking again in the composer.',
                    }),
                ),
              )

            return { decided: true }
          }),
      })

      // The bridge answers its guests in a turn of its own, which holds no more than a guest's post always started: they
      // may write into it, and it starts for what they wrote while someone else's turn ran.
      const guestTurns = whenLoaded(
        contribute(agentTurnAdmits).around({
          name: 'chat-bridge-guests',
          band: 'policy',
          wrap: next => input => {
            if (!ChatGuests.isGuest(input.writer)) return next(input)
            const admitted = isBridge(input.user) ? Effect.succeed({ joins: true }) : next(input)

            return Effect.map(admitted, answer => ({ ...answer, startsAs: bridgeParticipant }))
          },
        }),
      )

      // The agent loop starts that turn once the other one ended, naming no agent: it runs on what the chat runs on.
      const guestTurnRoute = whenLoaded(
        contribute(agentRun).prepare({
          name: 'chat-bridge-route',
          map: input =>
            Effect.gen(function* () {
              if (input.agent !== undefined || !isBridge((yield* CurrentInvocation).participant)) return input
              const binding = yield* store.byThread(input.threadId)

              return binding === undefined ? input : { ...input, ...(yield* routedTurn(binding)) }
            }).pipe(Effect.catchTag('ChatBridgeStorageFailed', ({ message, hint }) => Effect.fail(new AgentLoopFailure({ message, hint })))),
        }),
      )

      const takeoverPersonOnly = contribute(chatBridgeTakeover).admit({
        name: 'person-only',
        guard: () =>
          Effect.map(Effect.service(CurrentInvocation), invocation =>
            Participants.actsAsPerson(invocation.participant)
              ? Verdict.allow
              : Verdict.deny('only a person moves the chat bot to another server; ask the person to run `notre chat-bridge takeover --confirm`'),
          ),
      })

      const guestsPersonOnly = contribute(chatBridgeGuests).admit({
        name: 'person-only',
        guard: () =>
          Effect.map(Effect.service(CurrentInvocation), invocation =>
            Participants.actsAsPerson(invocation.participant)
              ? Verdict.allow
              : Verdict.deny('only a person lets chat guests into a thread; ask the person to run `notre chat-bridge guests --thread <id> --rights queue`'),
          ),
      })

      /**
       * Moving a thread to `comment` narrows everyone it admitted with `queue` (M50): their share is put again with read
       * and comment, as the caller who just passed the same guard. Only a share still standing is narrowed — one the owner
       * revoked is never minted again — and the stored rights narrow either way, so a later post is a comment.
       */
      const demote = (thread: string) =>
        Effect.gen(function* () {
          const kernel = yield* handle.ready
          const queued = (yield* Effect.forEach(adapters, on =>
            Effect.map(store.admittedOn({ thread, platform: on.platform }), rows => rows.map(row => ({ ...row, platform: on.platform }))),
          ))
            .flat()
            .filter(row => row.rights === 'queue')
          if (queued.length === 0) return
          const access = yield* kernel.invokeEncoded(ChatGuests.accessOperation, { thread }).pipe(
            Effect.map(ChatGuests.accessOf),
            Effect.orElseSucceed(() => undefined),
          )
          for (const row of queued) {
            const subject = ChatGuests.subject(row.platform, row.user)
            const standing = access?.grants.find(grant => grant.participant === subject)
            if (subject !== undefined && standing !== undefined && standing.rights.includes('queue'))
              yield* kernel.invokeEncoded(ChatGuests.shareOperation, { thread, with: subject, rights: ChatGuests.grantOf('comment') }).pipe(
                Effect.mapError(
                  () =>
                    new ChatBridgeRefused({
                      message: `the share of ${subject} could not be narrowed to comment`,
                      hint: `Narrow it by hand: \`notre threads share ${thread} --with ${subject} --rights read,comment\`, or revoke it in Share.`,
                    }),
                ),
              )
            yield* store.updateGuest({ thread, platform: row.platform, user: row.user, rights: 'comment' })
          }
        })

      const guests = contribute(chatBridgeGuests).impl({
        name: 'chat-bridge',
        run: input =>
          Effect.gen(function* () {
            const binding = yield* store.byThread(input.thread)
            if (binding === undefined)
              return yield* new ChatBridgeRefused({
                message: `thread ${input.thread} is not mirrored to ${everywhere}`,
                hint: `Mirror it first with \`notre chat-bridge bind --thread ${input.thread}\`.`,
              })
            const kernel = yield* handle.ready
            const confined = yield* kernel.operation(ChatGuests.shareOperation).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            )
            if (!confined && input.rights !== 'off')
              return yield* new ChatBridgeRefused({
                message: `${whereOf(binding.platform)} guests need sharing on: nothing here would hold them to this one thread`,
                hint: 'Turn sharing on with `notre sharing start`, then let guests in again.',
              })
            // With sharing off nobody can be admitted, so turning guests off stays open to whoever passed the guard.
            if (confined && !(yield* mayFlipGuests(input.thread)))
              return yield* new ChatBridgeRefused({
                message: `only the owner of this installation, or under an organization whoever may share thread ${input.thread}, changes its ${whereOf(binding.platform)} guests`,
                hint: 'Ask the installation owner, or the thread’s creator or an organization admin, to change it from the thread’s card.',
              })
            const by = (yield* CurrentInvocation).participant.id
            yield* store.setGuests({ thread: input.thread, rights: input.rights, by, at: yield* Clock.currentTimeMillis })
            if (input.rights === 'comment') yield* demote(input.thread)

            return { thread: input.thread, rights: input.rights, setBy: input.rights === 'off' ? null : by }
          }),
      })

      const takeover = contribute(chatBridgeTakeover).impl({
        name: 'chat-bridge',
        run: input =>
          Effect.gen(function* () {
            // The single-listener lock is Discord's (Slack pushes to one Request URL), so takeover moves Discord's listener.
            const holder = adapters.find(each => each.platform === 'discord') ?? adapter
            if (input.confirm !== true) return { connection: yield* holder.connection, taken: false, previous: null }
            const taken = yield* holder.takeover

            return { connection: yield* holder.connection, taken: true, previous: taken.previous }
          }),
      })

      const refusedProfile = (profile: string | undefined) =>
        Effect.gen(function* () {
          if (profile === undefined || profile === '') return undefined
          const profiles = (yield* routeChoices).profile

          if (profiles.includes(profile)) return undefined
          return new ChatBridgeRefused({
            message: `${profile} is not an agent profile here`,
            hint: `Pick one of: ${profiles.join(', ') || 'none configured'}.`,
          })
        })

      const linksList = contribute(chatBridgeLinksList).impl({
        name: 'chat-bridge',
        run: input =>
          Effect.map(store.links({}), links => ({ links: input.status === undefined ? links : links.filter(link => link.status === input.status) })),
      })

      const linksVerdict = contribute(chatBridgeLinksVerdict).impl({
        name: 'chat-bridge',
        run: input =>
          Effect.gen(function* () {
            const link = (yield* store.links({ thread: input.thread })).find(each => each.entry === input.entry)
            if (link === undefined)
              return yield* new ChatBridgeRefused({
                message: `no link ${input.entry} is tracked in thread ${input.thread}`,
                hint: 'Use an entry the bridge listed in that thread; `notre chat-bridge links list` shows them all.',
              })
            const next: ChatLink = {
              entry: link.entry,
              project: link.project,
              url: link.url,
              thread: link.thread,
              platform: link.platform,
              postedBy: link.postedBy,
              postedAt: link.postedAt,
              status: input.status,
              reason: input.reason,
              summary: input.summary,
              ...(link.plan === undefined ? {} : { plan: link.plan }),
            }
            yield* store.putLink(next)
            yield* writeEntry(next)

            return { link: next }
          }),
      })

      const linksPlan = contribute(chatBridgeLinksPlan).impl({
        name: 'chat-bridge',
        run: input =>
          Effect.gen(function* () {
            const link = (yield* store.links({ thread: input.thread })).find(each => each.entry === input.entry)
            if (link === undefined)
              return yield* new ChatBridgeRefused({
                message: `no link ${input.entry} is tracked in thread ${input.thread}`,
                hint: 'Use an entry the bridge listed in that thread; `notre chat-bridge links list` shows them all.',
              })
            if (!ChatLinks.plannable.includes(link.status))
              return yield* new ChatBridgeRefused({
                message: `${link.entry} is ${link.status}: only a planned or adopted link gets a plan`,
                hint: 'Record a yes first with chatBridge.links.verdict (status planned or adopted), then draft the plan.',
              })
            const relative = ChatLinks.planPath(link.entry)
            const file = path.join(link.project, relative)
            yield* Effect.gen(function* () {
              yield* fs.makeDirectory(path.dirname(file), { recursive: true })
              yield* fs.writeFileString(file, ChatLinks.planMarkdown({ link, goal: input.goal, steps: input.steps }))
            }).pipe(
              Effect.mapError(
                error =>
                  new ChatBridgeStorageFailed({
                    message: `write the plan ${relative}: ${error.message}`,
                    hint: 'Check that the channel’s project is writable; `notre chat-bridge channels list` names it.',
                  }),
              ),
            )
            const next: ChatLink = { ...link, plan: relative }
            yield* store.setPlan(link, relative)
            yield* writeEntry(next)

            return { link: next, file, land: ChatLinks.landCommands(next) }
          }),
      })

      const channelsList = contribute(chatBridgeChannelsList).impl({ name: 'chat-bridge', run: () => Effect.map(listChannels, channels => ({ channels })) })

      /**
       * Every channel a bot can view and post in, each with its platform. With both platforms bridged (M59) one platform
       * that cannot answer leaves the other's channels listed; only when none answers is it an error.
       */
      const visibleChannels = Effect.gen(function* () {
        if (!together) return (yield* adapter.channels).map(each => ({ ...each, platform: adapter.platform }))
        const read = yield* Effect.forEach(adapters, on =>
          Effect.result(Effect.map(on.channels, channels => channels.map(each => ({ ...each, platform: on.platform })))),
        )
        const seen = read.flatMap(each => (each._tag === 'Success' ? each.success : []))
        const failed = read.find(each => each._tag === 'Failure')
        if (seen.length === 0 && failed?._tag === 'Failure') return yield* Effect.fail(failed.failure)

        return seen
      })

      const channelsAvailable = contribute(chatBridgeChannelsAvailable).impl({
        name: 'chat-bridge',
        run: () =>
          Effect.gen(function* () {
            const listed = new Set((yield* listChannels).map(each => each.channel))
            const visible = yield* visibleChannels

            return {
              channels: visible.map(each => ({
                channel: each.channel,
                name: each.name,
                guild: each.guild,
                guildName: each.guildName,
                added: listed.has(each.channel),
              })),
            }
          }),
      })

      const channelsAdd = contribute(chatBridgeChannelsAdd).impl({
        name: 'chat-bridge',
        run: input =>
          Effect.gen(function* () {
            const profileRefusal = yield* refusedProfile(input.profile)
            if (profileRefusal !== undefined) return yield* profileRefusal
            const visible = yield* visibleChannels
            const unknown = input.channels.filter(id => !visible.some(each => each.channel === id))
            if (unknown.length > 0)
              return yield* new ChatBridgeRefused({
                message: `the bot cannot view or post in ${unknown.join(', ')}`,
                hint: `Invite the bot to that server and give it View Channel and Send Messages there, then pick from \`notre chat-bridge channels available\`.`,
              })
            const addedBy = (yield* CurrentInvocation).participant.id
            const addedAt = yield* Clock.currentTimeMillis
            const picked = visible.filter(each => input.channels.includes(each.channel))
            const added = yield* store.addChannels(
              picked.map(each => ({
                channel: each.channel,
                guild: each.guild,
                name: each.name,
                guildName: each.guildName,
                profile: input.profile === undefined || input.profile === '' ? null : input.profile,
                mode: input.mode ?? 'threads',
                project: null,
                // Recorded so each listener, with both platforms bridged, is handed only its own channels (M59).
                platform: each.platform,
                addedBy,
                addedAt,
              })),
            )
            const guilds = new Map(picked.map(each => [`${each.platform}\u0000${each.guild}`, each] as const))
            yield* Effect.forEach(guilds.values(), each => adapterOf(each.platform).admitGuild(each.guild), { discard: true })

            return { channels: yield* listChannels, added }
          }),
      })

      const channelsRemove = contribute(chatBridgeChannelsRemove).impl({
        name: 'chat-bridge',
        run: input =>
          Effect.gen(function* () {
            const listed = yield* listChannels
            const unknown = input.channels.filter(id => !listed.some(each => each.channel === id))
            if (unknown.length > 0)
              return yield* new ChatBridgeRefused({
                message: `the bridge does not listen in ${unknown.join(', ')}`,
                hint: 'Pick channels from `notre chat-bridge channels list`.',
              })
            const targets = listed.filter(each => input.channels.includes(each.channel))
            if (targets.some(each => each.configured))
              return yield* new ChatBridgeRefused({
                message: 'the configured channel is not removed here',
                hint: 'Change it with `notre config set chat-bridge.discordChannel <channel id>`.',
              })
            if (input.confirm !== true) return { channels: targets, removed: false }
            yield* store.removeChannels(input.channels)

            return { channels: targets, removed: true }
          }),
      })

      const channelsSet = contribute(chatBridgeChannelsSet).impl({
        name: 'chat-bridge',
        run: input =>
          Effect.gen(function* () {
            const current = yield* channelNamed(input.channel)
            if (current === undefined)
              return yield* new ChatBridgeRefused({
                message: `the bridge does not listen in ${input.channel}`,
                hint: `Add it first with \`notre chat-bridge channels add --channels ${input.channel}\`.`,
              })
            const profileRefusal = yield* refusedProfile(input.profile)
            if (profileRefusal !== undefined) return yield* profileRefusal
            if (input.project !== undefined && input.project !== '' && !input.project.startsWith('/'))
              return yield* new ChatBridgeRefused({
                message: `${input.project} is not an absolute path`,
                hint: 'Pass the project folder’s full path, such as `<home>/dev/<repo>`.',
              })
            const cleared = (value: string | undefined, before: string | null) => (value === undefined ? before : value === '' ? null : value)
            const next: ChatChannel = {
              channel: current.channel,
              guild: current.guild,
              name: current.name,
              guildName: current.guildName,
              profile: cleared(input.profile, current.profile),
              mode: input.mode ?? current.mode,
              project: cleared(input.project, current.project),
              configured: current.configured,
              ...(current.platform === undefined ? {} : { platform: current.platform }),
              addedBy: current.addedBy,
              addedAt: current.addedAt,
            }
            yield* store.putChannel(next)

            return { channel: next }
          }),
      })

      const exposures = exposeTools({
        name: 'chat-bridge',
        entries: [
          {
            _tag: 'Tool',
            operation: chatBridgeStatus.id,
            render: {
              _tag: 'Text',
              lines: [
                '{connection.platform}: {connection.state}[[ as {connection.bot}]]',
                'mirrored threads: {bindings}',
                '[[relay: {relay.servers} server(s) listening · {relay.places} places read · {relay.pending} events waiting]]',
                '[[{relay.problem}: {relay.hint}]]',
                'turns start from: {prompting.who}',
                '[[{prompting.hint}]]',
                { each: 'pauses', empty: 'answering everywhere', lines: ['paused: {scope} {target|default:everything} by {pausedBy}[[ until {until|time}]]'] },
                '[[{connection.problem}: ]]{connection.hint}',
              ],
            },
          },
          {
            _tag: 'Tool',
            operation: chatBridgePause.id,
            render: { _tag: 'Text', lines: ['paused {pause.scope} {pause.target|default:everything}[[ until {pause.until|time}]] · {mirrors} mirrors told'] },
          },
          {
            _tag: 'Tool',
            operation: chatBridgeResume.id,
            render: { _tag: 'Text', lines: ['[[resumed {resumed.scope} {resumed.target|default:everything} · ]]{mirrors} mirrors told'] },
          },
          {
            _tag: 'Tool',
            operation: chatBridgeChannelsList.id,
            render: {
              _tag: 'Text',
              lines: [
                {
                  each: 'channels',
                  empty: 'no channel is listened in',
                  lines: ['#{name} ({guildName}) · {channel} · {mode} · profile {profile|default:default}[[ · {project}]]{configured|yes: · configured}'],
                },
              ],
            },
          },
          {
            _tag: 'Tool',
            operation: chatBridgeChannelsAvailable.id,
            render: {
              _tag: 'Text',
              lines: [{ each: 'channels', empty: 'the bot can post in no channel yet', lines: ['{added|yes:✓ }#{name} ({guildName}) · {channel}'] }],
            },
          },
          {
            _tag: 'Tool',
            operation: chatBridgeChannelsAdd.id,
            render: { _tag: 'Text', lines: ['added {added} · listening in:', { each: 'channels', lines: ['#{name} ({guildName}) · {mode}'] }] },
          },
          {
            _tag: 'Tool',
            operation: chatBridgeChannelsRemove.id,
            render: {
              _tag: 'Text',
              lines: ['{removed|yes:removed}{removed|no:would remove (pass --confirm)}:', { each: 'channels', lines: ['#{name} ({guildName})'] }],
            },
          },
          {
            _tag: 'Tool',
            operation: chatBridgeChannelsSet.id,
            render: { _tag: 'Text', lines: ['#{channel.name} · {channel.mode} · profile {channel.profile|default:default}[[ · {channel.project}]]'] },
          },
          {
            _tag: 'Tool',
            operation: chatBridgeLinksList.id,
            render: { _tag: 'Text', lines: [{ each: 'links', empty: 'no link is tracked', lines: ['{status} · {url} · {entry}[[ · {reason}]]'] }] },
          },
          { _tag: 'Tool', operation: chatBridgeLinksVerdict.id, render: { _tag: 'Text', lines: ['{link.status} · {link.url}', '{link.reason}'] } },
          {
            _tag: 'Tool',
            operation: chatBridgeLinksPlan.id,
            render: { _tag: 'Text', lines: ['drafted {link.plan} for {link.url} (nothing committed)', '{file}'] },
          },
          { _tag: 'Tool', operation: chatBridgeThread.id },
          {
            _tag: 'Tool',
            operation: chatBridgeGuests.id,
            render: { _tag: 'Text', lines: ['{thread}: chat guests {rights}[[ on behalf of {setBy}]]'] },
          },
          { _tag: 'Tool', operation: chatBridgeCatchUp.id },
          {
            _tag: 'Tool',
            operation: chatBridgeBindings.id,
            render: { _tag: 'Text', lines: [{ each: 'bindings', empty: 'no thread is mirrored', lines: ['{thread} → {name} · channel {channel} · {url}'] }] },
          },
          {
            _tag: 'Tool',
            operation: chatBridgeBind.id,
            render: { _tag: 'Text', lines: ['{created|yes:mirroring}{created|no:already mirrored} {binding.thread} → {binding.name}', '{binding.url}'] },
          },
          {
            _tag: 'Tool',
            operation: chatBridgeRoute.id,
            render: {
              _tag: 'Text',
              lines: [
                '{binding.thread} → model {binding.route.model|default:default} · effort {binding.route.effort|default:default} · profile {binding.route.agent|default:default}',
              ],
            },
          },
          {
            _tag: 'Tool',
            operation: chatBridgeMove.id,
            render: { _tag: 'Text', lines: ['{moved|yes:moved}{moved|no:would move (pass --confirm)} {binding.thread} → {binding.url}'] },
          },
          {
            _tag: 'Tool',
            operation: chatBridgeTakeover.id,
            render: {
              _tag: 'Text',
              lines: [
                '{taken|yes:this server listens to the bot now}{taken|no:would make this server listen to the bot (pass --confirm)}[[ (was {previous})]]',
                '{connection.platform}: {connection.state}[[ · {connection.problem}]]',
              ],
            },
          },
          {
            _tag: 'Tool',
            operation: chatBridgeUnbind.id,
            render: {
              _tag: 'Text',
              lines: ['{removed|yes:stopped mirroring}{removed|no:would stop mirroring (pass --confirm)} {binding.thread} → {binding.url}'],
            },
          },
          // `notre serve` holds the connection; nobody is offered it as a tool.
          {
            _tag: 'Internal',
            operation: chatBridgeServe.id,
            reason: 'the server profile holds the chat platform connection; a one-shot call never opens a second',
          },
          {
            _tag: 'Internal',
            operation: chatBridgeEvents.id,
            reason: 'only the server route a chat platform posts to calls it, with the signature the adapter checks first',
          },
          {
            _tag: 'Internal',
            operation: chatBridgeRelay.id,
            reason: 'only the server route another NOTREcode server calls reaches it, with the relay token the adapter checks first',
          },
        ],
      })

      /**
       * A channel-level command (multiplayer M59, D144 PROPOSED): Slack's `/notre bridge|status|profile`, typed in a
       * channel because Slack never says which thread a slash command came from. Its line is read by its author alone.
       * `bridge` opens a new notrecode thread mirrored into a new thread here and starts no turn — never an existing
       * thread, so nobody publishes one from chat — and `profile <id>` sets the channel's profile: both need someone
       * allowed to prompt in that channel, as a thread's route does. `status` and `profile` alone answer anyone there.
       */
      const answerChannelCommand = (on: ChatAdapter, command: ChatChannelCommand) =>
        Effect.gen(function* () {
          const listed = (yield* listChannels).filter(onPlatform(on)).find(each => each.channel === command.channel)
          const mirrors = (yield* store.all).filter(binding => mine(on)(binding) && binding.channel === command.channel)
          const paused = (yield* pausesNow).find(pause => ChatPauses.covers(pause, { thread: '', channel: command.channel }))
          const allowed = yield* mayPrompt(command.authorId, command.channel, on)
          const notListening = `The bridge does not listen in this channel; add it on the NOTREcode server with \`notre chat-bridge channels add --channels ${command.channel}\`.`
          const refused = (what: string) => `Only the people this installation lets prompt here (\`chat-bridge.prompters\`) ${what}. Nothing changed.`
          if (command.name === 'status') {
            const connection = yield* on.connection
            const who = (yield* prompting).who
            return [
              listed === undefined && mirrors.length === 0
                ? notListening
                : `The bridge listens in this channel${connection.bot === null ? '' : ` as ${connection.bot}`} (${connection.state}).`,
              `Mirrors in this channel: ${mirrors.length}.`,
              `Turns start from ${who}. ${allowed ? 'You may start a turn here.' : 'You may not start a turn here.'}`,
              `New threads here run as the agent profile ${listed?.profile ?? defaultProfile}.`,
              ...(paused === undefined
                ? []
                : [paused.until === null ? 'Paused here until someone resumes it.' : `Paused here until ${new Date(paused.until).toISOString()}.`]),
            ].join('\n')
          }
          if (listed === undefined && (command.name === 'profile' || mirrors.length === 0)) return notListening
          if (command.name === 'profile') {
            if (listed === undefined) return notListening
            if (command.value === '') return `New threads in this channel run as the agent profile ${listed.profile ?? defaultProfile}.`
            if (!allowed) return refused('set this channel’s agent profile')
            const refusal = yield* refusedProfile(command.value)
            if (refusal !== undefined) return `${refusal.message}. ${refusal.hint}`
            yield* store.putChannel({
              channel: listed.channel,
              guild: listed.guild,
              name: listed.name,
              guildName: listed.guildName,
              profile: command.value,
              mode: listed.mode,
              project: listed.project,
              platform: listed.platform ?? on.platform,
              addedBy: listed.addedBy,
              addedAt: listed.addedAt,
            })
            return `New threads in this channel run as ${command.value} from now on.`
          }
          if (!allowed) return refused('open a mirror from here')
          if (paused !== undefined) return 'The bridge is paused in this channel, so it opens no mirror; ask again once it resumes.'
          const title = (command.value === '' ? `From ${whereOf(on.platform)}, by ${command.authorName}` : command.value).slice(0, 80)
          const kernel = yield* handle.ready
          const project = listed?.project ?? null
          const thread = yield* kernel
            .invoke(threadsCreate, project === null ? { title } : { title, project })
            .pipe(withInvocation({ participant: bridgeParticipant, scope: {}, correlationId: `chat:${command.id}` }))
          const binding = yield* openMirror(on, {
            thread: thread.id,
            title,
            name: title,
            createdBy: bridgeParticipant.id,
            channel: command.channel,
            guild: command.guild,
          })

          return `Opened “${title}”: ${binding.url}\nWhat is said there is added to the NOTREcode thread; a turn starts when someone allowed to prompt writes.`
        }).pipe(
          Effect.catch(error => Effect.succeed(`That did not work: ${'hint' in error ? error.hint : error._tag}`)),
          Effect.catchCause(cause =>
            Effect.as(
              Effect.logWarning(`a ${whereOf(on.platform)} channel command failed: ${Cause.pretty(cause)}`),
              'That did not work; `notre chat-bridge status` says why.',
            ),
          ),
        )

      const serve = contribute(chatBridgeServe).impl({
        name: 'chat-bridge',
        run: () =>
          Stream.unwrap(
            Effect.gen(function* () {
              const bindings = yield* store.all.pipe(Effect.orElseSucceed(() => []))
              const channels = yield* store.channels.pipe(Effect.orElseSucceed(() => []))
              // One listener per platform, each handed only its own servers, mirrors and channels (M59, D145).
              yield* Effect.forEach(
                adapters,
                on => {
                  const mirrored = bindings.filter(mine(on)).map(binding => binding.guild)
                  const listed = channels.filter(onPlatform(on)).map(channel => channel.guild)
                  return on.listen({
                    guilds: [...new Set([...mirrored, ...listed])],
                    places: watchedPlaces(on),
                    ready: () => recoverAll(on),
                    movedAway: places => movedAway(on, places),
                    message: inbound => relayIn(on, inbound),
                    command: command => answerCommand(on, command),
                    press: press => answerPress(on, press),
                    channelCommand: command => answerChannelCommand(on, command),
                  })
                },
                { discard: true },
              )
              yield* Effect.forkScoped(pauseTimer)

              return Stream.concat(Stream.fromEffect(adapter.connection), Stream.never)
            }),
          ),
      })

      /**
       * A delivery a platform pushed over HTTP (Slack's Events API, M57): the adapter checks its signature and hands each
       * message to the listener `chatBridge.serve` runs. A platform this installation does not bridge, or one read over
       * a socket, has no such route: 404, so a misdirected sender learns it is knocking on the wrong door.
       */
      const events = contribute(chatBridgeEvents).impl({
        name: 'chat-bridge',
        run: input => {
          const bridged = adapters.find(each => each.platform === input.platform)
          const receive = bridged?.receive
          if (receive === undefined)
            return Effect.succeed({
              status: 404,
              body:
                bridged === undefined || !together
                  ? `this server bridges ${everywhere}, not ${input.platform}`
                  : `${platformName(input.platform)} is not delivered over HTTP to this server`,
              contentType: 'text/plain' as const,
            })
          const headers: Record<string, string> = {}
          for (const [name, value] of Object.entries(input.headers)) headers[name.toLowerCase()] = value
          return receive({ headers, body: input.body })
        },
      })

      /**
       * A request another NOTREcode server sent this one's relay route (M60, D146 PROPOSED): this server holds the bot's
       * Gateway for several servers and routes for them; the adapter checks the relay token. Any other installation has no
       * hub: 404, as an address with nothing behind it.
       */
      const relay = contribute(chatBridgeRelay).impl({
        name: 'chat-bridge',
        run: input => {
          const hub = adapterOf('discord').hub
          if (hub === undefined)
            return Effect.succeed({
              status: 404,
              body: JSON.stringify({
                message: 'this server routes for no other server: set chat-bridge.routing to routed on the one holding the Discord Gateway',
              }),
              contentType: 'application/json' as const,
            })
          return hub(input)
        },
      })

      const threadCard = contributeUi({
        plugin: 'chat-bridge',
        entries: [
          {
            _tag: 'SlotItem',
            plugin: 'chat-bridge',
            slot: 'thread.composer.dock',
            id: 'chat-bridge.thread-card',
            folds: true,
            title: together ? 'Chat bridge' : adapter.platform === 'slack' ? 'Slack bridge' : 'Discord bridge',
            source: { _tag: 'Island', module: '@notrecode/chat-bridge/ui/thread-card' },
          },
          chatBridgeBand,
          chatBridgeSettingsSection,
        ],
      })
      return [
        mirrorOut,
        bind,
        bindings,
        unbind,
        status,
        route,
        move,
        guestTurns,
        guestTurnRoute,
        takeoverPersonOnly,
        takeover,
        guestsPersonOnly,
        guests,
        pause,
        resume,
        threadState,
        catchUp,
        channelsList,
        channelsAvailable,
        channelsAdd,
        channelsRemove,
        channelsSet,
        linksList,
        linksVerdict,
        linksPlan,
        serve,
        events,
        relay,
        threadCard,
        whenLoaded(exposures),
      ]
    }),
  })
