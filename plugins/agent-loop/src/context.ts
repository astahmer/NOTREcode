import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { processState } from '@notrecode/kernel/process-state'
import { followable, instructionsResolve } from '@notrecode/instructions/contracts'
import type { ModelMessage } from '@notrecode/models/contracts'
import { runsList } from '@notrecode/runs/contracts'
import type { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { type Message, messagesList, PromptRead, threadsGet, threadsSearch } from '@notrecode/threads/contracts'
import { historyHint } from '@notrecode/threads/history-hint'
import { MessagePages } from '@notrecode/threads/message-pages'
import { withoutRepeats } from '@notrecode/threads/message-repeats'
import { orNoFolder, workspaceRoot } from '@notrecode/tools-core/contracts'
import { Effect, Option } from 'effect'
import type { AgentContext } from './context-contracts.ts'
import { type AgentMode, turnRunKind } from './contracts.ts'
import { DeferredTools } from './deferred.ts'
import { type ForkOrigin, ForkOrigins } from './fork-origin.ts'
import { toolNameOf } from './tool-name.ts'
import { Conversation, type ThreadHistory } from './history.ts'
import { liveGoalRounds } from './goal-rounds.ts'
import { TurnMessages, type TurnReader } from './turn-messages.ts'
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

/** Under which key `known` holds a thread for whoever reads now. */
const historyKey = Effect.fnUntraced(function* (threadId: string) {
  const reader = (yield* PromptRead) ? 'prompt' : JSON.stringify((yield* CurrentInvocation).participant)

  return `${threadId}\u0000${reader}`
})

/** The thread's messages after `cursor`, oldest first. */
const messagesAfter = Effect.fn('messages after')(function* (threadId: string, cursor: number | undefined) {
  const kernel = yield* Kernel

  return yield* MessagePages.whole(input => kernel.invoke(messagesList, input), {
    query: { thread: threadId },
    after: cursor,
    why: 'a prompt is built from the thread, kept in memory and read on from its newest message',
  })
})

/**
 * Every message of a thread, oldest first. A long thread is 30k rows of about 2 kB: read whole on each call, every
 * `agent.context` and turn step held a busy host for a minute. The newest known row is read back with the delta, so a
 * thread replaced under the same seqs reads whole again.
 */
export const threadMessages = Effect.fn('thread messages')(function* (threadId: string) {
  const kernel = yield* Kernel
  const key = yield* historyKey(threadId)
  const histories = known.get(kernel) ?? new Map<string, KnownHistory>()
  known.set(kernel, histories)
  const held = histories.get(key)
  const newest = held?.messages.at(-1)
  const delta = yield* messagesAfter(threadId, newest === undefined ? undefined : newest.seq - 1).pipe(
    Effect.tapError(() => Effect.sync(() => histories.delete(key))),
  )
  const continues = newest !== undefined && delta[0]?.id === newest.id
  // What this read started from: other threads may have pushed the entry out of `histories` while the rows were read.
  const base = continues && held !== undefined ? held.messages : []
  const lastSeq = base.at(-1)?.seq ?? -1
  const fetched = newest === undefined || continues ? delta : yield* messagesAfter(threadId, undefined)
  const messages = [...base, ...fetched.filter(message => message.seq > lastSeq)]
  rememberHistory(histories, key, { messages })

  return messages.slice()
})

/**
 * The context of a CLI runtime that answers this thread (the newest step stamp names it): the CLI holds its own
 * conversation and compacts it, so the meter reads the prompt the CLI last sent instead of this loop's estimate of the
 * mirrored history, which only grows and which nothing here ever compacts.
 */
export const cliContextOf = (messages: ReadonlyArray<Message>) => {
  for (const message of messages.toReversed()) {
    const step = Conversation.stepOf(message)
    if (step !== undefined) return step.context
  }
  return undefined
}

const newestRows = 20

/**
 * The newest messages of a thread, oldest first, when the newest step among them is a CLI runtime's: the CLI holds and
 * compacts its own conversation, so a figure about this thread's context needs nothing older. `undefined` when this loop
 * answered last, or when no step is that near: then the prompt is the whole thread's.
 */
export const newestOfCliThread = Effect.fn('newest of cli thread')(function* (threadId: string) {
  const kernel = yield* Kernel
  const held = known.get(kernel)?.get(yield* historyKey(threadId))?.messages
  // A history already read, last answered by this loop: `threadMessages` adds what landed since, for less than a page.
  if (held !== undefined && cliContextOf(held.slice(-newestRows)) === undefined) return undefined
  const page = yield* kernel.invoke(messagesList, { thread: threadId, order: 'desc', limit: newestRows })

  const messages = page.messages.toReversed()

  return cliContextOf(messages) === undefined ? undefined : messages
})

/**
 * Where to look for the tools this thread loaded (`tools.search`, or a catalog tool called by name): only this loop's own
 * turns load any. A thread a CLI answers can hold tens of thousands of messages, and when no turn of this loop ever ran
 * on it, its newest ones answer. A fork or an import brings another thread's messages without its runs: read whole.
 */
export const messagesThatLoadTools = Effect.fn('messages that load tools')(function* (threadId: string) {
  const newest = yield* newestOfCliThread(threadId)
  if (newest === undefined || !(yield* registered(runsList.id))) return yield* threadMessages(threadId)
  const kernel = yield* Kernel
  const thread = yield* kernel.invoke(threadsGet, { thread: threadId })
  if (thread.forkedFrom !== null || thread.importedFrom !== null) return yield* threadMessages(threadId)
  // Runs that cannot be read say nothing about the thread, so it is read whole then.
  const own = yield* kernel.invoke(runsList, { kind: turnRunKind, threadId, limit: 1 }).pipe(Effect.option)

  return Option.isSome(own) && own.value.length === 0 ? newest : yield* threadMessages(threadId)
})

/**
 * The instruction files for the thread's workspace. Both operations are optional: without a workspace or instructions
 * plugin the agent runs on its own system prompt. The root is asked for in the thread's scope: a turn assembles its
 * prompt under the run's caller (often scoped to the project only), and `agent.context` under whoever asks, yet both
 * must read the AGENTS.md the thread's tools see. The model and effort ride along for a plugin that tells the agent what
 * it runs on (`environment` in the instructions plugin).
 */
const instructionsFor = Effect.fn('instructions for')(function* (threadId: string, model: string, reasoningEffort?: ReasoningEffort) {
  const kernel = yield* Kernel
  if (!(yield* registered(workspaceRoot.id)) || !(yield* registered(instructionsResolve.id))) return []
  const invocation = yield* CurrentInvocation
  // Thread-scoped like the root, so contributions to instructions.resolve (attached references) know the thread.
  const inThread = withInvocation({ ...invocation, scope: { ...invocation.scope, thread: threadId } })
  // A thread with no folder has none to read in: its root is refused in words, and the prompt carries no instruction
  // files rather than the server's own. A plain chat is refused by the threads plugin, and one a server recorded no
  // folder for makes the root die.
  const root = yield* kernel.invoke(workspaceRoot, {}).pipe(
    inThread,
    Effect.option,
    orNoFolder(() => Effect.succeed(Option.none<{ readonly root: string }>())),
  )
  if (Option.isNone(root)) return []
  const resolved = yield* kernel
    .invoke(instructionsResolve, { cwd: root.value.root, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) })
    .pipe(inThread)

  return resolved.documents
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
  /** Messages up to `through` this prompt leaves out: they wait for a turn of their writer's own. */
  readonly unread: ReadonlyArray<number>
  readonly systemParts: SystemParts
  /** What moved since the frozen system prompt was minted, for the reminders the turn appends. */
  readonly drift: SystemDrift | undefined
  /** Why the thread exists: the block naming its ancestors and, in a fork, the note after the copied messages. */
  readonly lineage: string | undefined
  /** How many ancestors `lineage` names: 0 for a root or without the threads plugin. */
  readonly ancestors: number
}

/**
 * The history entries with each person's \`@\` mentions resolved on the message that wrote them (\`mentions.ts\`): the token
 * stays where the person typed it and its snapshot rides with that message, never a reminder or another agent's turn.
 */
const withMentions = Effect.fn('with mentions')(function* (input: {
  readonly entries: ThreadHistory['entries']
  readonly threadId: string
  readonly origins: ReadonlyArray<ForkOrigin>
}) {
  const resolved = yield* Effect.forEach(input.entries, entry =>
    entry._tag !== 'User' || !entry.person
      ? Effect.succeed(entry)
      : Effect.map(
          mentionsForMessage({ threadId: input.threadId, messageId: entry.id, text: entry.text, copied: { seq: entry.seq, origins: input.origins } }),
          block => (block === '' ? entry : { ...entry, text: `${entry.text}\n\n${block}` }),
        ),
  )

  return resolved
})

/**
 * Why the thread exists, and where the model reads it. A thread started from another one names its ancestors above its
 * first message (`first`). A fork keeps the line its source had there, or none, because everything up to the fork must
 * repeat the source's bytes; what is new is said by a note after the copied messages (`notes`, one per fork in the chain).
 */
const lineageOf = Effect.fn('lineage of')(function* (input: { readonly threadId: string; readonly origins: ReadonlyArray<ForkOrigin> }) {
  const ancestors = yield* PromptPrefix.lineage(input.threadId)
  if (input.origins.length === 0) return { ancestors: ancestors.length, first: PromptPrefix.threadsBlock(ancestors), notes: [] }
  const ancestorsIn = (threadId: string) => PromptPrefix.lineage(threadId).pipe(Effect.orElseSucceed(() => []))
  const forks = [input.threadId, ...input.origins.map(origin => origin.threadId)]
  const notes = yield* Effect.forEach(input.origins, (origin, index) =>
    Effect.gen(function* () {
      const fork = forks[index] ?? input.threadId
      const parents = fork === input.threadId ? ancestors : yield* ancestorsIn(fork)
      // A fork that was also handed to an agent (a recorded link) answers to that parent, not to the thread it copies.
      const task = parents[0]?.threadId === origin.threadId ? undefined : PromptPrefix.threadsBlock(parents)

      return { seq: origin.seq, text: [ForkOrigins.note(origin), ...(task === undefined ? [] : [task])].join('\n\n') }
    }),
  )

  return {
    ancestors: ancestors.length,
    first: PromptPrefix.threadsBlock(yield* ancestorsIn(ForkOrigins.root(input))),
    // The oldest fork first: the order they are read in, also when several were made at the same message.
    notes: notes.reverse(),
  }
})

/** The entries with each fork's note right after the messages it copied; first when a summary already covers them. */
const withForkNotes = (entries: ThreadHistory['entries'], notes: ReadonlyArray<{ readonly seq: number; readonly text: string }>): ThreadHistory['entries'] =>
  notes.reduce<ThreadHistory['entries']>((placed, note) => {
    const next = placed.findIndex(entry => entry.seq > note.seq)
    const at = next === -1 ? placed.length : next
    return [...placed.slice(0, at), { _tag: 'Injection', seq: note.seq, text: note.text }, ...placed.slice(at)]
  }, entries)

/** What a model call on this thread would send, built fresh from the thread each step around the frozen prefix. */
export const assemblePrompt = Effect.fn('assemble prompt')(function* (input: {
  readonly threadId: string
  readonly agent: ResolvedAgent
  readonly model: string
  /** The effort this turn asks the provider for, told to whoever tells the agent what it runs on. */
  readonly reasoningEffort?: ReasoningEffort | undefined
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
  /** Whose turn reads the thread: messages that may not join it are left out. */
  readonly reader?: TurnReader | undefined
  /** The messages to leave out, when a recorded step already says which. */
  readonly unread?: ReadonlyArray<number>
}) {
  const stored = input.messages ?? (yield* threadMessages(input.threadId).pipe(Effect.provideService(PromptRead, input.forModel === true)))
  const unread = input.unread ?? (input.reader === undefined ? [] : yield* TurnMessages.leftUnread(stored, { threadId: input.threadId, reader: input.reader }))
  const raw = withoutRepeats(unread.length === 0 ? stored : stored.filter(message => !unread.includes(message.seq)))
  // Only an unread goal round prompt is dropped when its goal left active; rounds the agent already answered stay history.
  const own = raw.findLast(message => message.author.kind === 'agent' && message.author.id === input.agent.participantId)?.seq ?? 0
  const liveUnread = new Set((yield* liveGoalRounds(raw.filter(message => message.seq > own))).map(message => message.id))
  const messages = raw.filter(message => message.seq <= own || liveUnread.has(message.id))
  const readMemory =
    input.readMemory ?? memoryForPrompt({ threadId: input.threadId, project: input.project, role: input.role, maxBytes: input.memory.maxBytes })
  const liveMemory = !input.memory.enabled ? undefined : yield* readMemory
  const mode = input.mode ?? 'build'
  const dropped = new Set(input.dropTools ?? [])
  const { toolset, alwaysLoaded, catalogIds } = yield* DeferredTools.resolve(
    input.agent,
    messages,
    operation => !dropped.has(operation.id) && (mode === 'build' || operation.kind === 'query'),
    yield* activeGoalTools(input.threadId),
  )
  const callable = new Set([...alwaysLoaded, ...catalogIds])
  const liveInstructions = followable(yield* instructionsFor(input.threadId, input.model, input.reasoningEffort), operation => callable.has(operation)).map(
    ({ path, content }) => ({
      path,
      content,
    }),
  )
  const history = Conversation.of(messages, input.agent.participantId)
  const origins = yield* ForkOrigins.of(input.threadId)
  const lineage = yield* lineageOf({ threadId: input.threadId, origins })
  const live = { agent: input.agent.systemPrompt, instructions: liveInstructions, memory: liveMemory }
  const frozen =
    input.frozen === undefined
      ? undefined
      : yield* input.frozen.system({ threadId: input.threadId, agentId: input.agent.id, preset: input.agent.preset?.id, mode, origins, current: live })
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
  const entries = withForkNotes(yield* withMentions({ entries: history.entries, threadId: input.threadId, origins }), lineage.notes)
  const known = (name: string) => toolset.operationOf.has(name)
  // Only an agent that can search and read threads is told how: the line names both tools.
  const hint = [threadsSearch, messagesList].every(operation => known(toolNameOf(operation.id))) ? historyHint(input.threadId) : undefined
  const modelMessages = Conversation.toModelMessages({ ...history, entries }, { known, hint })

  const lineageMessage = lineage.first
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
    unread: unread.filter(seq => seq <= history.through),
    instructions: (frozen?.instructions ?? liveInstructions).map(document => document.path),
    memory: promptMemory === undefined ? null : { notes: promptMemory.notes, bytes: promptMemory.bytes, truncated: promptMemory.truncated },
    mode,
    history,
    systemParts,
    drift,
    lineage: [...(lineageMessage === undefined ? [] : [lineageMessage]), ...lineage.notes.map(note => note.text)].join('\n\n') || undefined,
    ancestors: lineage.ancestors,
  }
  return { prompt, toolset, messages }
})
