import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { processState } from '@notrecode/kernel/process-state'
import { instructionsResolve } from '@notrecode/instructions/contracts'
import type { ModelMessage } from '@notrecode/models/contracts'
import { type Message, messagesList, PromptRead } from '@notrecode/threads/contracts'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { Effect, Option } from 'effect'
import type { AgentContext } from './context-contracts.ts'
import type { AgentMode } from './contracts.ts'
import { DeferredTools } from './deferred.ts'
import { Conversation, type ThreadHistory } from './history.ts'
import { liveGoalRounds } from './goal-rounds.ts'
import { activeGoalTools } from './goal-tools.ts'
import { memoryForPrompt } from './memory.ts'
import { type FrozenPrefixes, PromptPrefix } from './prompt-prefix.ts'
import { registered } from './registry.ts'
import { mentionsForMessage } from './mentions.ts'
import type { ResolvedAgent, ResolvedMemory } from './settings.ts'

/** The messages a reader already holds of one thread, oldest first. */
interface KnownHistory {
  readonly messages: Array<Message>
}

const knownEntries = 8
const knownMessages = 64_000

/**
 * Per kernel, per thread and per reader (a prompt read, or the caller whose redaction a page carries): what was already
 * read. Messages are append-only per thread (a purge or a mirror replaces the whole thread), so the next read fetches
 * only the rows after the newest known one; least recently read first, bounded by entries and messages.
 */
const known = processState({ key: '@notrecode/agent-loop/context#known', make: () => new WeakMap<object, Map<string, KnownHistory>>() })

const rememberHistory = (histories: Map<string, KnownHistory>, key: string, history: KnownHistory) => {
  histories.delete(key)
  histories.set(key, history)
  let held = [...histories.values()].reduce((total, entry) => total + entry.messages.length, 0)
  for (const [oldest, entry] of histories) {
    if (histories.size <= knownEntries && held <= knownMessages) return
    if (oldest === key) return
    histories.delete(oldest)
    held -= entry.messages.length
  }
}

/** The thread's messages after `cursor`, oldest first. */
const messagesAfter = Effect.fn('messages after')(function* (threadId: string, cursor: number | undefined) {
  const kernel = yield* Kernel
  const all: Array<Message> = []
  let next = cursor
  while (true) {
    const page = yield* kernel.invoke(messagesList, next === undefined ? { thread: threadId, limit: 500 } : { thread: threadId, limit: 500, cursor: next })
    all.push(...page.messages)
    if (page.next === null) return all
    next = page.next
  }
})

/**
 * Every message of a thread, oldest first. A long thread is 30k rows of about 2 kB: read whole on each call, every
 * `agent.context` and turn step held a busy host for a minute. The newest known row is read back with the delta, so a
 * thread replaced under the same seqs reads whole again.
 */
export const threadMessages = Effect.fn('thread messages')(function* (threadId: string) {
  const kernel = yield* Kernel
  const reader = (yield* PromptRead) ? 'prompt' : JSON.stringify((yield* CurrentInvocation).participant)
  const key = `${threadId}\u0000${reader}`
  const histories = known.get(kernel) ?? new Map<string, KnownHistory>()
  known.set(kernel, histories)
  const held = histories.get(key)
  const newest = held?.messages.at(-1)
  const delta = yield* messagesAfter(threadId, newest === undefined ? undefined : newest.seq - 1).pipe(
    Effect.tapError(() => Effect.sync(() => histories.delete(key))),
  )
  const continues = newest !== undefined && delta[0]?.id === newest.id
  const base = continues ? (histories.get(key)?.messages ?? []) : []
  const lastSeq = base.at(-1)?.seq ?? -1
  const fetched = newest === undefined || continues ? delta : yield* messagesAfter(threadId, undefined)
  const messages = [...base, ...fetched.filter(message => message.seq > lastSeq)]
  rememberHistory(histories, key, { messages })

  return messages.slice()
})

/**
 * The instruction files for the thread's workspace. Both operations are optional: without a workspace or instructions
 * plugin the agent runs on its own system prompt. The root is asked for in the thread's scope: a turn assembles its
 * prompt under the run's caller (often scoped to the project only), and `agent.context` under whoever asks, yet both
 * must read the AGENTS.md the thread's tools see.
 */
const instructionsFor = Effect.fn('instructions for')(function* (threadId: string, model: string) {
  const kernel = yield* Kernel
  if (!(yield* registered(workspaceRoot.id)) || !(yield* registered(instructionsResolve.id))) return []
  const invocation = yield* CurrentInvocation
  // Thread-scoped like the root, so contributions to instructions.resolve (attached references) know the thread.
  const inThread = withInvocation({ ...invocation, scope: { ...invocation.scope, thread: threadId } })
  // A plain chat has no folder (the threads plugin refuses its root): no instruction files, never the server's own.
  const root = yield* kernel.invoke(workspaceRoot, {}).pipe(inThread, Effect.option)
  if (Option.isNone(root)) return []
  const resolved = yield* kernel.invoke(instructionsResolve, { cwd: root.value.root, model }).pipe(inThread)

  return resolved.documents.map(document => ({ path: document.path, content: document.content }))
})

/** The system prompt's pieces, in order: what `agent.context` breaks down and what the frozen prefix is made of. */
interface SystemParts {
  readonly agent: string
  readonly instructions: ReadonlyArray<string>
  readonly memory: string | undefined
  readonly mode: string | undefined
}

/** How one instruction file reads in the system prompt. */
const formatInstruction = (document: { readonly path: string; readonly content: string }) => `Instructions from ${document.path}:\n\n${document.content.trim()}`

/**
 * What moved since the frozen system prompt was minted: delivered to the model as appended reminders, never by
 * rewriting the bytes a provider cache serves. Absent when cache freezing is off.
 */
interface SystemDrift {
  /** The live agent prompt, when it differs from the frozen one. */
  readonly agent: string | undefined
  /** Live instruction files whose content differs from the frozen copy (new files included). */
  readonly instructions: ReadonlyArray<{ readonly path: string; readonly content: string }>
  /** The live memory digest when its text differs from the frozen one; `text` is undefined when nothing is in scope. */
  readonly memory: { readonly text: string | undefined } | undefined
}

const separator = '\n\n---\n\n'

/**
 * The system message: the agent's own prompt, the instruction files, the bounded memory digest, then the mode block.
 * Memory sits after the rules so a note can never push them out of the prompt prefix. Nothing per-child goes here: a
 * child sends every byte of this message, so it stays the prefix a provider cache can serve (see `lineageMessage`).
 */
const systemPromptOf = (parts: SystemParts) =>
  [parts.agent, ...parts.instructions, ...(parts.memory === undefined ? [] : [parts.memory]), ...(parts.mode === undefined ? [] : [parts.mode])].join(separator)

export interface Prompt extends AgentContext {
  readonly history: ThreadHistory
  readonly systemParts: SystemParts
  /** What moved since the frozen system prompt was minted, for the reminders the turn appends. */
  readonly drift: SystemDrift | undefined
  /** Why the thread exists: the block naming its ancestors, sent after the cached prefix. */
  readonly lineage: string | undefined
  /** How many ancestors `lineage` names: 0 for a root or without the threads plugin. */
  readonly ancestors: number
}

/**
 * The history entries with each person's \`@\` mentions resolved on the message that wrote them (\`mentions.ts\`): the token
 * stays where the person typed it and its snapshot rides with that message, never a reminder or another agent's turn.
 */
const withMentions = Effect.fn('with mentions')(function* (input: { readonly entries: ThreadHistory['entries']; readonly threadId: string }) {
  const resolved = yield* Effect.forEach(input.entries, entry =>
    entry._tag !== 'User' || !entry.person
      ? Effect.succeed(entry)
      : Effect.map(mentionsForMessage({ threadId: input.threadId, messageId: entry.id, text: entry.text }), block =>
          block === '' ? entry : { ...entry, text: `${entry.text}\n\n${block}` },
        ),
  )

  return resolved
})

/** What a model call on this thread would send, built fresh from the thread each step around the frozen prefix. */
export const assemblePrompt = Effect.fn('assemble prompt')(function* (input: {
  readonly threadId: string
  readonly agent: ResolvedAgent
  readonly model: string
  readonly messages?: ReadonlyArray<Message>
  readonly memory: ResolvedMemory
  /** The thread's project; `undefined` lets `memory.digest` default it from the invocation scope. */
  readonly project?: string | undefined
  /** The preset id an `own`-memory turn reads its `role:<id>` notes for; absent for a shared preset. */
  readonly role?: string | undefined
  /** Default `build`. `plan` offers queries only and adds the plan-mode block. */
  readonly mode?: AgentMode
  /** Operation ids the model's edit format leaves out. */
  readonly dropTools?: ReadonlyArray<string>
  /** Reuses the thread's memory digest across steps; omitted reads it each time. */
  readonly frozen?: FrozenPrefixes | undefined
  /** Within a model step, share the live digest with the injection collector. */
  readonly readMemory?: ReturnType<typeof memoryForPrompt>
  /**
   * The history goes into a model's prompt (a turn), not to whoever asked (`agent.context`): read as `PromptRead`, so the
   * model gets the thread as stored even when the person who started the turn reads its calls redacted (multiplayer D24).
   */
  readonly forModel?: boolean
}) {
  const raw = input.messages ?? (yield* threadMessages(input.threadId).pipe(Effect.provideService(PromptRead, input.forModel === true)))
  // Only an unread goal round prompt is dropped when its goal left active; rounds the agent already answered stay history.
  const own = raw.findLast(message => message.author.kind === 'agent' && message.author.id === input.agent.participantId)?.seq ?? 0
  const liveUnread = new Set((yield* liveGoalRounds(raw.filter(message => message.seq > own))).map(message => message.id))
  const messages = raw.filter(message => message.seq <= own || liveUnread.has(message.id))
  const liveInstructions = yield* instructionsFor(input.threadId, input.model)
  const readMemory =
    input.readMemory ?? memoryForPrompt({ threadId: input.threadId, project: input.project, role: input.role, maxBytes: input.memory.maxBytes })
  const liveMemory = !input.memory.enabled ? undefined : yield* readMemory
  const mode = input.mode ?? 'build'
  const dropped = new Set(input.dropTools ?? [])
  const { toolset } = yield* DeferredTools.resolve(
    input.agent,
    messages,
    operation => !dropped.has(operation.id) && (mode === 'build' || operation.kind === 'query'),
    yield* activeGoalTools(input.threadId),
  )
  const history = Conversation.of(messages, input.agent.participantId)
  const lineage = yield* PromptPrefix.lineage(input.threadId)
  const live = { agent: input.agent.systemPrompt, instructions: liveInstructions, memory: liveMemory }
  const frozen =
    input.frozen === undefined
      ? undefined
      : yield* input.frozen.system({ threadId: input.threadId, agentId: input.agent.id, preset: input.agent.preset?.id, mode, current: live })
  const frozenMemory = frozen?.memory ?? undefined
  const promptMemory = frozen === undefined ? liveMemory : frozenMemory
  const systemParts: SystemParts = {
    agent: frozen?.agent ?? live.agent,
    instructions: (frozen?.instructions ?? liveInstructions).map(formatInstruction),
    memory: promptMemory?.text,
    mode: PromptPrefix.modeBlock(frozen?.mode ?? mode),
  }
  const system = systemPromptOf(systemParts)
  const drift: SystemDrift | undefined =
    frozen === undefined
      ? undefined
      : {
          agent: live.agent === frozen.agent ? undefined : live.agent,
          instructions: liveInstructions.filter(document => frozen.instructions.find(each => each.path === document.path)?.content !== document.content),
          memory: (live.memory?.text ?? undefined) === frozenMemory?.text ? undefined : { text: live.memory?.text },
        }
  const entries = yield* withMentions({ entries: history.entries, threadId: input.threadId })
  const modelMessages = Conversation.toModelMessages({ ...history, entries }, { known: name => toolset.operationOf.has(name) })

  const lineageMessage = PromptPrefix.threadsBlock(lineage)
  // The lineage rides as its own user turn, so a child sends the agent prompt and tool schemas byte-identical to its
  // coordinator and pays only these lines uncached. It sits above the thread's first user turn and never moves: a new
  // user message appends below it, so the prefix a provider cached stays identical from one turn to the next.
  const promptMessages: ReadonlyArray<ModelMessage> =
    lineageMessage === undefined
      ? modelMessages
      : (() => {
          const first = modelMessages.findIndex(message => message.role === 'user')
          const lineageTurn: ModelMessage = { role: 'user', content: lineageMessage }
          return first === -1 ? [lineageTurn, ...modelMessages] : [...modelMessages.slice(0, first), lineageTurn, ...modelMessages.slice(first)]
        })()
  const prompt: Prompt = {
    agent: input.agent.id,
    model: input.model,
    system,
    messages: promptMessages,
    tools: toolset.specs,
    estimatedTokens: Conversation.estimateTokens({ system, messages: promptMessages, tools: toolset.specs }),
    through: history.through,
    instructions: (frozen?.instructions ?? liveInstructions).map(document => document.path),
    memory: promptMemory === undefined ? null : { notes: promptMemory.notes, bytes: promptMemory.bytes, truncated: promptMemory.truncated },
    mode,
    history,
    systemParts,
    drift,
    lineage: lineageMessage,
    ancestors: lineage.length,
  }
  return { prompt, toolset, messages }
})
