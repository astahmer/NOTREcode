import { type InvokeError, type WireError } from '@notrecode/kernel/errors'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { type Message, messagesList, type ThreadNotFound, type ThreadsStorageFailure, threadsGet } from '@notrecode/threads/contracts'
import { projectsList } from '@notrecode/threads/projects'
import { type FsFailure, fsRead, workspaceRoot } from '@notrecode/tools-core/contracts'
import { Clock, Effect, Option, Predicate, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { agentsList } from './contracts.ts'
import { type ForkOrigin, ForkOrigins } from './fork-origin.ts'
import { type Mention, Mentions } from '@notrecode/runtime-contracts/mention-tokens'
import { registered } from './registry.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * How much of a mention reaches the prompt. A mention is a reference, not a way to load the workspace: past these limits
 * the block names what it left out, so a person mentions less or reads the rest with a tool.
 */
const mentionLimits = {
  /** Mentions resolved per message; the rest are named as ignored. */
  tokens: 8,
  /** Lines of a mentioned file. */
  fileLines: 200,
  /** Messages summarized for a mentioned thread. */
  threadMessages: 3,
} as const

/** A failure's recovery text: most domain errors carry a `hint`; anything else names what to do instead of loading it. */
const failureText = (error: unknown): string =>
  Predicate.hasProperty(error, 'hint') && typeof error.hint === 'string' ? error.hint : 'Retry the message, or read it with a tool instead.'

/** The newest messages of a thread, oldest first, as one line each. */
const threadSummary = (messages: ReadonlyArray<Message>) =>
  messages.flatMap(message => {
    const text = message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join(' ')
    const line = text.replaceAll(/\s+/gu, ' ').trim()
    return line === '' ? [] : [`${message.author.kind === 'agent' ? `[${message.author.id}]` : 'person'}: ${line.slice(0, 200)}`]
  })

/** A file mention: its numbered lines (`fs.read`), or why only the path travels. */
const fileBlock = Effect.fn('file block')(function* (target: string) {
  const kernel = yield* Kernel
  const token = Mentions.token({ kind: 'file', target })
  if (!(yield* registered(fsRead.id))) return `${token} — this installation has no file tools; the path is the reference.`
  return yield* kernel.invoke(fsRead, { path: target, limit: mentionLimits.fileLines }).pipe(
    Effect.map(read => `${token} (numbered lines)\n\`\`\`\n${read.content}\n\`\`\`${read.note === null ? '' : `\n${read.note}`}`),
    Effect.catchTag('FileNotFound', error => Effect.succeed(`${token} — not found. ${error.hint}`)),
    Effect.catchTag('NotAFile', error => Effect.succeed(`${token} — a directory, not a file. ${error.hint}`)),
    Effect.catchTag('BinaryFile', error => Effect.succeed(`${token} — binary, not read. ${error.hint}`)),
    Effect.catchTag('FileTooLarge', error => Effect.succeed(`${token} — too large to read (${error.bytes} bytes). ${error.hint}`)),
    Effect.catchTag('PathOutsideWorkspace', error => Effect.succeed(`${token} — outside the workspace at ${error.root}. ${error.hint}`)),
  )
})

/** A thread mention: the link a client opens, the title, and the tail of the conversation. */
const threadBlock = Effect.fn('thread block')(function* (target: string) {
  const kernel = yield* Kernel
  const token = Mentions.token({ kind: 'thread', target })
  if (!(yield* registered(threadsGet.id))) return `${token} — this installation has no threads plugin.`
  const thread = yield* kernel.invoke(threadsGet, { thread: target }).pipe(Effect.catchTag('ThreadNotFound', () => Effect.succeed(undefined)))
  if (thread === undefined) return `${token} — no thread with this id; list them with threads.list.`
  const page = yield* kernel.invoke(messagesList, { thread: target, order: 'desc', limit: mentionLimits.threadMessages })

  const tail = threadSummary(page.messages.toReversed())
  const head = `${token} "${thread.title}" (?thread=${target}${thread.project === null ? '' : `, project ${thread.project}`})`
  return tail.length === 0 ? head : `${head}\n${tail.join('\n')}`
})

/** The field of a `participants.resolve` answer an agent mention reads: the identity this installation gives a handle (M33). */
const AgentIdentityAnswer = Schema.Struct({
  profiles: Schema.Array(Schema.Struct({ agent: Schema.optionalKey(Schema.NullOr(Schema.Struct({ identity: Schema.String }))) })),
})
const decodeAgentIdentity = Schema.decodeUnknownOption(AgentIdentityAnswer)

/**
 * The identity this installation gives `agent:<handle>` (`agent:<handle>@<did>`), or none: an installation without the
 * participants plugin, or one that cannot answer, names its agents by handle alone, as before identities.
 */
const identityOf = Effect.fn('mentions resolve identity')(function* (handle: string) {
  if (!(yield* registered('participants.resolve'))) return undefined
  const answer = yield* (yield* Kernel).invokeEncoded('participants.resolve', { ids: [`agent:${handle}`] }).pipe(Effect.option)

  return Option.getOrUndefined(Option.flatMap(answer, decodeAgentIdentity))?.profiles[0]?.agent?.identity ?? undefined
})

/**
 * An agent mention: who it is, and the operations that reach it. The target is a handle, or the agent's identity
 * `<handle>@<did>` (D102): this installation's identity resolves to its agent like the bare handle, and the block names
 * the identity and `agents.send`, which reaches whichever of its runs is live, so a mention binds to the agent and never
 * to one run. Another installation's identity is not one of this installation's agents; the block says so instead of
 * claiming no such agent exists.
 */
const agentBlock = Effect.fn('agent block')(function* (target: string) {
  const kernel = yield* Kernel
  const token = Mentions.token({ kind: 'agent', target })
  const at = target.indexOf('@')
  const handle = at === -1 ? target : target.slice(0, at)
  const identity = yield* identityOf(handle)
  if (at !== -1 && identity !== `agent:${target}`)
    return `${token} — an agent of another installation (${target.slice(at + 1)}), not one of this installation's agents; reach it through the peer that shares it.`
  const agents = yield* kernel.invoke(agentsList, {}).pipe(Effect.orElseSucceed(() => []))

  const agent = agents.find(candidate => candidate.id === handle)
  if (agent === undefined) return `${token} — no agent with this id; list them with agents.list.`
  if (agent.enabled === false) return `${token} — this agent is disabled, so mentions do not reach it; enable it in the Agents panel (agents.enable).`
  const model = agent.model === null ? '' : ` (model ${agent.model})`
  const named = identity === undefined ? '' : `, identity ${identity}`
  const live = (yield* registered('agents.send')) ? ` To reach whichever of its runs is live, call agents.send with to: "agent:${agent.id}".` : ''

  return `${token} "${agent.description}"${model}${named} — not a participant of this thread. To hand it work, call agent.delegate with agent: "${agent.id}".${live}`
})

/** A project mention: its name, its folder and how many open threads run there. */
const projectBlock = Effect.fn('project block')(function* (target: string) {
  const kernel = yield* Kernel
  const token = Mentions.token({ kind: 'project', target })
  if (!(yield* registered(projectsList.id))) return `${token} — this installation lists no projects; the folder is the reference.`
  const projects = yield* kernel.invoke(projectsList, { images: false })

  const project = projects.projects.find(candidate => candidate.path === target)
  if (project === undefined) return `${token} — no project with this folder; list them with projects.list.`
  return `${token} "${project.name}" — the project folder ${project.path}, ${TextKit.plural({ count: project.threads, one: 'open thread' })}.`
})

/**
 * Every failure a mention reader can raise: the file tools' own, the thread's, the agent list's, and the kernel's.
 * Naming them keeps the resolution's error honest instead of erasing it to `unknown`.
 */
type MentionFailure = FsFailure | ThreadNotFound | ThreadsStorageFailure | WireError | InvokeError

/** The kinds the loop resolves; a skill or a backlog item is its own plugin's, through `agent.context.inject`. */
type LoopMention = Mention & { readonly kind: 'file' | 'thread' | 'agent' | 'project' }
const isLoopMention = (mention: Mention): mention is LoopMention =>
  mention.kind === 'file' || mention.kind === 'thread' || mention.kind === 'agent' || mention.kind === 'project'

const readerOf = (mention: LoopMention) => {
  switch (mention.kind) {
    case 'file':
      return fileBlock(mention.target)
    case 'thread':
      return threadBlock(mention.target)
    case 'agent':
      return agentBlock(mention.target)
    case 'project':
      return projectBlock(mention.target)
  }
}

/** A block, or one line saying why it could not be resolved: a mention never fails the turn that holds it. */
const blockOf = (mention: LoopMention): Effect.Effect<string, never, Kernel> => {
  const block: Effect.Effect<string, MentionFailure, Kernel> = readerOf(mention)
  return block.pipe(Effect.catch(error => Effect.succeed(`${Mentions.token(mention)} — could not be resolved. ${failureText(error)}`)))
}

/**
 * The mentions' blocks and the note on the ones left out. One effect, so the thread's invocation scope wraps the whole
 * resolution instead of each kind's differently-typed effect.
 */
const blocksOf = Effect.fn('blocks of')(function* (input: { readonly kept: ReadonlyArray<LoopMention>; readonly ignored: number }) {
  const blocks = yield* Effect.forEach(input.kept, mention => blockOf(mention), { concurrency: 1 })

  const note =
    input.ignored === 0 ? [] : [`${TextKit.plural({ count: input.ignored, one: 'more mention' })} ignored: ${mentionLimits.tokens} at most per message.`]
  return [`Referenced mentions (@file, @thread, @agent, @project in this message):`, ...blocks, ...note].join('\n\n')
})

/**
 * The prompt block a mentioned text resolves to, or `''` when it mentions nothing. The loop puts it at the end of the
 * message that mentions them, so the mention stays where the person typed it and its resolution rides with it.
 */
const mentionsBlock = Effect.fn('mentions block')(function* (input: { readonly threadId: string; readonly text: string }) {
  const mentions = Mentions.parse(input.text).filter(isLoopMention)
  if (mentions.length === 0) return ''
  const kept = mentions.slice(0, mentionLimits.tokens)
  const ignored = mentions.length - kept.length
  if (!(yield* registered(workspaceRoot.id)))
    return ['Referenced mentions:', ...kept.map(mention => `${Mentions.token(mention)} — this installation has no workspace.`)].join('\n')
  const invocation = yield* CurrentInvocation
  // Mentioned files resolve against the thread's workspace, as its own tools do, even when the caller is project-scoped.
  const inThread = withInvocation({ ...invocation, scope: { ...invocation.scope, thread: input.threadId } })
  return yield* blocksOf({ kept, ignored }).pipe(inThread)
})

/**
 * One mention block per stored message that mentions something, resolved once and reused on every later step: a file edited while the thread
 * runs must not move the bytes of the message that mentioned it, or the prefix a provider cached busts. Persisted in
 * `prompt_mention_snapshots` so a serve restart resolves the same bytes as before; the in-process map is an LRU read
 * cache in front of it.
 */
const snapshotCapacity = 4_096
// oxlint-disable-next-line notrecode/no-module-state -- a read cache in front of prompt_mention_snapshots; a fresh copy reads the table
const snapshots = new Map<string, string>()

const keptSnapshot = (messageId: string, block: string) => {
  snapshots.delete(messageId)
  snapshots.set(messageId, block)
  if (snapshots.size <= snapshotCapacity) return
  const oldest = snapshots.keys().next()
  if (!oldest.done) snapshots.delete(oldest.value)
}

interface MentioningMessage {
  readonly threadId: string
  readonly messageId: string
  readonly text: string
  /** In a fork: the message's seq and the threads it was copied from, whose snapshot of this message is reused. */
  readonly copied?: { readonly seq: number; readonly origins: ReadonlyArray<ForkOrigin> }
}

/** The snapshot a message already has, from the table when this process has not read it yet. */
const storedSnapshot = Effect.fnUntraced(function* (messageId: string) {
  const held = snapshots.get(messageId)
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient))
  if (held !== undefined || sql === undefined) return held
  const stored = yield* sql<{ readonly block: string }>`SELECT block FROM prompt_mention_snapshots WHERE message_id = ${messageId}`.pipe(
    Effect.orElseSucceed(() => []),
  )

  return stored[0]?.block
})

const encodeCopies = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.String]))))

const copiedSnapshot = Effect.fnUntraced(function* (copied: NonNullable<MentioningMessage['copied']>) {
  for (const messageId of yield* ForkOrigins.sourceMessages(copied)) {
    const block = yield* storedSnapshot(messageId)
    if (block !== undefined) return block
  }

  return undefined
})

const resolvedMentions = Effect.fn('mentions for message')(function* (input: MentioningMessage) {
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient))
  const saved = yield* storedSnapshot(input.messageId)
  if (saved !== undefined) {
    keptSnapshot(input.messageId, saved)
    return saved
  }
  const block =
    (input.copied === undefined ? undefined : yield* copiedSnapshot(input.copied)) ?? (yield* mentionsBlock({ threadId: input.threadId, text: input.text }))
  keptSnapshot(input.messageId, block)
  if (sql !== undefined)
    yield* sql`INSERT INTO prompt_mention_snapshots (message_id, block, created_at) VALUES (${input.messageId}, ${block}, ${yield* Clock.currentTimeMillis})
      ON CONFLICT(message_id) DO NOTHING`.pipe(Effect.ignore)

  return block
})

/**
 * Copies the snapshots of a thread that is being deleted to the ids the same messages have in its forks. One a fork made
 * itself stays. Answers how many it copied.
 */
export const copySnapshots = Effect.fn('mention snapshots copy')(function* (copies: ReadonlyArray<{ readonly from: string; readonly to: string }>) {
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient))
  if (sql === undefined) return 0
  const copied = yield* sql`INSERT INTO prompt_mention_snapshots (message_id, block, created_at)
    SELECT json_extract(copy.value, '$[1]'), kept.block, kept.created_at
    FROM json_each(${encodeCopies(copies.map(copy => [copy.from, copy.to] as const))}) AS copy
    CROSS JOIN prompt_mention_snapshots AS kept ON kept.message_id = json_extract(copy.value, '$[0]')
    WHERE true ON CONFLICT(message_id) DO NOTHING RETURNING message_id`

  return copied.length
})

/**
 * Asked for every message of the thread at every step. Most mention nothing and the rest are known after the first step, so
 * neither opens a span (a span each was 69% of all the spans the owner's server stored, 2026-12-24) nor writes a row.
 */
export const mentionsForMessage = (input: MentioningMessage) =>
  Effect.suspend(() => {
    if (!Mentions.parse(input.text).some(isLoopMention)) return Effect.succeed('')
    const known = snapshots.get(input.messageId)
    if (known === undefined) return resolvedMentions(input)
    keptSnapshot(input.messageId, known)

    return Effect.succeed(known)
  })
