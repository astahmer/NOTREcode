import { Kernel } from '@notrecode/kernel/kernel-service'
import { ContentHash } from '@notrecode/kernel/hash'
import { type Migration, migrate } from '@notrecode/storage'
import { threadsGet, threadsTree } from '@notrecode/threads/contracts'
import { Clock, Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { AgentLoopFailure, type AgentMode } from './contracts.ts'
import type { ForkOrigin } from './fork-origin.ts'
import type { MemoryPrompt } from './memory.ts'

/** One instruction file as the frozen system prompt carries it. */
const FrozenInstruction = Schema.Struct({ path: Schema.String, content: Schema.String })

/**
 * The frozen system prompt's pieces, byte for byte what the provider cache keys on: the agent's own prompt, the
 * instruction files, the memory digest and the mode block. Stored per thread (agent, preset and mode) so a serve
 * restart, a plugin hot reload or an edit to AGENTS.md never rewrites the bytes at the top of the prompt.
 */
const FrozenSystem = Schema.Struct({
  agent: Schema.String,
  instructions: Schema.Array(FrozenInstruction),
  memory: Schema.NullOr(Schema.Struct({ text: Schema.String, notes: Schema.Int, bytes: Schema.Int, truncated: Schema.Boolean })),
  mode: Schema.Literals(['build', 'plan']),
})
type FrozenSystem = typeof FrozenSystem.Type

/** The live pieces read at each step: what the frozen prompt was built from, and what drift is measured against. */
interface CurrentSystem {
  readonly agent: string
  readonly instructions: ReadonlyArray<{ readonly path: string; readonly content: string }>
  readonly memory: MemoryPrompt | undefined
}

/**
 * The thread's frozen prompt prefixes. `system` returns the thread's frozen system prompt, minting and persisting it
 * from the live pieces the first time the key is seen; a later call (another step, another serve process) returns the
 * stored bytes untouched. A change to the live pieces is delivered as an appended reminder instead of a rewrite. A fork
 * takes the prompt its source froze, so its first request repeats the bytes the provider already holds.
 */
export interface FrozenPrefixes {
  readonly system: (input: {
    readonly threadId: string
    readonly agentId: string
    /** The turn's preset id, part of the key so a preset switch has its own frozen prompt. */
    readonly preset?: string | undefined
    readonly mode: AgentMode
    /** The threads this one was forked from, nearest first (`ForkOrigins.of`). */
    readonly origins?: ReadonlyArray<ForkOrigin>
    readonly current: CurrentSystem
  }) => Effect.Effect<FrozenSystem>
}

/** The tables agent-loop keeps for the frozen prompt and its mention snapshots, in the shared SQLite database. */
const promptMigrations: ReadonlyArray<Migration> = [
  {
    id: '001-prompt-prefixes',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE IF NOT EXISTS prompt_prefixes (key TEXT PRIMARY KEY, system TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
          sql`CREATE TABLE IF NOT EXISTS prompt_mention_snapshots (message_id TEXT PRIMARY KEY, block TEXT NOT NULL, created_at INTEGER NOT NULL)`,
        ]),
      ),
    ),
  },
]

/** Applies the prompt prefix tables' migrations when the profile has a SQL client; a profile without one keeps them in memory. */
const migratePromptPrefixes = Effect.fn('prompt prefix migrate')(function* () {
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient)
  if (Option.isNone(sql)) return
  yield* migrate({ plugin: 'agent-loop-prompt', migrations: promptMigrations }).pipe(Effect.provideService(SqlClient.SqlClient, sql.value))
})

const decodeFrozen = Schema.decodeUnknownOption(Schema.fromJsonString(FrozenSystem))
const encodeFrozen = Schema.encodeSync(Schema.fromJsonString(FrozenSystem))

/**
 * How many thread keys are held in memory: a server that served thousands of threads would otherwise keep one frozen
 * prompt for each of them, while the persisted row is the durable copy.
 */
const frozenCapacity = 1_024

const makeFrozenPrefixes = (options: { readonly capacity?: number } = {}): FrozenPrefixes => {
  const capacity = Math.max(1, options.capacity ?? frozenCapacity)
  const frozen = new Map<string, FrozenSystem>()
  /** Inserts `key` last, so the first key is the thread prompted longest ago: that one falls out first. */
  const touch = (key: string, kept: FrozenSystem) => {
    frozen.delete(key)
    frozen.set(key, kept)
    if (frozen.size <= capacity) return
    const oldest = frozen.keys().next()
    if (!oldest.done) frozen.delete(oldest.value)
  }
  return {
    system: Effect.fn('prompt prefix system')(function* (input) {
      // The mode is part of the key: switching mode changes the offered tools too, so the cache misses once either
      // way, and each mode keeps its own frozen block.
      const keyOf = (threadId: string) => `${threadId}/${input.agentId}/${input.preset ?? ''}/${input.mode}`
      const key = keyOf(input.threadId)
      const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient))
      const known = Effect.fnUntraced(function* (of: string) {
        const kept = frozen.get(of)
        if (kept !== undefined || sql === undefined) return kept
        const stored = yield* sql<{ readonly system: string }>`SELECT system FROM prompt_prefixes WHERE key = ${of}`.pipe(Effect.orElseSucceed(() => []))

        return stored[0] === undefined ? undefined : Option.getOrUndefined(decodeFrozen(stored[0].system))
      })
      const own = yield* known(key)
      if (own !== undefined) {
        touch(key, own)
        return own
      }
      let copied: FrozenSystem | undefined
      for (const origin of input.origins ?? []) copied ??= yield* known(keyOf(origin.threadId))
      const fresh: FrozenSystem = copied ?? {
        agent: input.current.agent,
        instructions: input.current.instructions.map(document => ({ path: document.path, content: document.content })),
        memory: input.current.memory ?? null,
        mode: input.mode,
      }
      touch(key, fresh)
      if (sql !== undefined)
        yield* sql`INSERT INTO prompt_prefixes (key, system, updated_at) VALUES (${key}, ${encodeFrozen(fresh)}, ${yield* Clock.currentTimeMillis})
          ON CONFLICT(key) DO UPDATE SET system = excluded.system, updated_at = excluded.updated_at`.pipe(Effect.ignore)

      return fresh
    }),
  }
}

/**
 * The plan-mode block at the end of the system prompt. Switching modes changes the offered tools, which come before the
 * system prompt in a provider's cache order, so the cache misses once either way; inside a mode the block is constant.
 */
const modeBlock = (mode: AgentMode): string | undefined =>
  mode === 'plan'
    ? [
        'This thread only reads.',
        'Only query tools are offered, and any change you attempt (editing files, running commands, starting agents) is refused.',
        'Explore what you need, then answer with a plan: the goal, the changes file by file in order, how to verify them, and open questions.',
        'Do not implement it. The person approves the plan to switch back to build mode, and the plan becomes your instruction.',
      ].join(' ')
    : undefined

/**
 * The ancestors of a thread, nearest first: a recorded parent link (`threads.link`, what a delegation records), then
 * the import and fork sources — read from `threads.tree`, so a child's ancestry here is the one the person sees. A profile
 * without the threads plugin has no lineage: no block.
 */
const ancestorsOf = Effect.fn('ancestors of')(function* (threadId: string) {
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation(threadsTree.id)))) return []
  const tree = yield* Effect.mapError(
    kernel.invoke(threadsTree, { threadId }).pipe(
      // A shared thread can be readable here without exposing the host's lineage tree.
      Effect.catchTag('ThreadNotFound', () => Effect.as(kernel.invoke(threadsGet, { thread: threadId }), null)),
    ),
    error =>
      new AgentLoopFailure({
        message: `threads.tree failed for ${threadId}: ${error._tag}`,
        hint: 'Check the threads plugin, then run the turn again.',
      }),
  )

  if (tree === null) return []
  const focus = tree.nodes.find(node => node.thread.id === threadId)
  const chain: Array<{ readonly threadId: string; readonly title: string }> = []
  const seen = new Set([threadId])
  const walk = (node: (typeof tree.nodes)[number] | undefined) => {
    const parent = node?.parent
    if (parent === undefined || parent === null || seen.has(parent.threadId)) return
    const parentNode = tree.nodes.find(candidate => candidate.thread.id === parent.threadId)
    seen.add(parent.threadId)
    chain.push({ threadId: parent.threadId, title: parentNode?.thread.title ?? parent.threadId })
    walk(parentNode)
  }
  walk(focus)
  return chain
})

/**
 * Why the thread exists, as a line of the conversation rather than a part of the system prompt. A child repeats every
 * byte of its agent's system prompt and tool schemas, so a provider cache serves them; the paragraph naming this child's
 * parent is the one thing only this child can send, and it belongs after the cached prefix, not inside it.
 */
const threadsBlock = (ancestors: ReadonlyArray<{ readonly threadId: string; readonly title: string }>) =>
  ancestors.length === 0
    ? undefined
    : [
        '<thread-lineage>',
        `You are working in a thread started from another thread. It comes from: ${ancestors.map(ancestor => `"${ancestor.title}" (${ancestor.threadId})`).join(', then ')}.`,
        'Your parent reads your final answer; nothing else you post reaches it, so put everything it needs in that answer.',
        '</thread-lineage>',
      ].join('\n')

/** The frozen prompt prefix: the per-thread frozen system prompt, its persisted table, the mode block and the hash. */
export class PromptPrefix {
  static readonly frozen = makeFrozenPrefixes
  static readonly migrate = migratePromptPrefixes
  static readonly modeBlock = modeBlock
  /** The thread's ancestors, nearest first: empty for a root, or a profile without the threads plugin. */
  static readonly lineage = ancestorsOf
  static readonly threadsBlock = threadsBlock
  static readonly hash = (text: string): string => ContentHash.short(text)
}
