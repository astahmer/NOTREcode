import { followable, type InstructionDocument, instructionsResolve } from '@notrecode/instructions/contracts'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { Cause, Effect, Option, Schema } from 'effect'

/**
 * What one CLI session was told of the documents plugins add to `instructions.resolve`, kept on its session marker.
 * `system` is the text its launch appends to the CLI's own system prompt: it never changes while the session lives, so
 * the provider's cached prefix and a warm process's launch stay the same. `told` is the hash of each document the
 * session has read, by path, wherever it read it.
 */
export const SessionInstructions = Schema.Struct({
  system: Schema.NullOr(Schema.String),
  told: Schema.Record(Schema.String, Schema.String),
  /**
   * The paths the session read in a message and not in `system`: new, changed and no longer applying documents. A turn
   * adds its message's paths; a summary of the session empties them (`told` gets '' for each, see `SessionKept`). A record
   * without it is an old one.
   */
  said: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type SessionInstructions = typeof SessionInstructions.Type

type Contributed = Pick<InstructionDocument, 'path' | 'content' | 'hash'>

/**
 * The longest text handed over as one launch argument: Linux refuses an argument of 128 KiB, and Codex's is quoted.
 * Longer text opens the session's first message instead.
 */
const longestArgument = 48_000

const bytesOf = (text: string) => new TextEncoder().encode(text).length

const documentText = (document: Contributed) => `Instructions from ${document.path}:\n\n${document.content.trim()}`

/** A message part the CLI's model reads as its harness's words, not the person's. */
const reminderOf = (texts: ReadonlyArray<string>) =>
  texts.length === 0 ? null : `<notrecode-instructions>\n${texts.join('\n\n---\n\n')}\n</notrecode-instructions>`

interface InstructionPlan {
  /** What the launch appends to the CLI's own system prompt; null adds nothing. */
  readonly system: string | null
  /** What opens the turn's first message; null adds nothing. */
  readonly message: string | null
  /** What the session's marker keeps once the CLI has read this; null keeps the marker as it was without documents. */
  readonly state: SessionInstructions | null
  /** The session reads something its marker does not name yet. */
  readonly changed: boolean
}

/**
 * How one attempt hands the documents over. A new session gets all of them: in its system prompt when its CLI appends to
 * one, else at the head of its first message. A resumed session keeps the system text it was opened with and reads only
 * what changed since, once, at the head of the next message.
 */
const plan = (input: {
  readonly documents: ReadonlyArray<Contributed>
  /** What the resumed session was told; null for one opened before anything was. */
  readonly stored: SessionInstructions | null
  readonly resumed: boolean
  readonly appends: boolean
}): InstructionPlan => {
  const current = Object.fromEntries(input.documents.map(document => [document.path, document.hash]))
  if (!input.resumed) {
    if (input.documents.length === 0) return { system: null, message: null, state: null, changed: false }
    const texts = input.documents.map(documentText)
    const joined = texts.join('\n\n---\n\n')
    const system = input.appends && bytesOf(joined) <= longestArgument ? joined : null
    const said = system === null ? input.documents.map(document => document.path) : []
    return { system, message: system === null ? reminderOf(texts) : null, state: { system, told: current, said }, changed: true }
  }
  // An old record without `said` whose documents came in a message (no system text) reads each path as unknown, once.
  const before =
    input.stored === null
      ? {}
      : input.stored.said === undefined && input.stored.system === null
        ? Object.fromEntries(Object.keys(input.stored.told).map(path => [path, '']))
        : input.stored.told
  const system = input.stored?.system ?? null
  const changed = input.documents.filter(document => before[document.path] !== document.hash)
  const withdrawn = Object.keys(before).filter(path => current[path] === undefined)
  const message = reminderOf([...changed.map(documentText), ...withdrawn.map(path => `The instructions from ${path} no longer apply. Disregard them.`)])
  if (message === null) return { system, message, state: input.stored, changed: false }
  const said = [...new Set([...(input.stored?.said ?? []), ...changed.map(document => document.path), ...withdrawn])]
  return { system, message, state: { system, told: current, said }, changed: true }
}

/**
 * The documents plugins contribute for a thread, without the instruction files (`AGENTS.md`, `CLAUDE.md`, rules) every
 * CLI reads itself: `files: false`, so nobody looks for them here. Null when they could not be read: the turn then runs
 * on what its session already knows. A kernel without the instructions plugin contributes nothing. A session that reaches
 * none of notrecode's operations is not told to call them.
 */
const read = Effect.fn('contributed instructions')(function* (input: {
  readonly threadId: string
  readonly cwd: string
  readonly as: Invocation
  /** The session can call notrecode's operations, through its MCP server or the `notre` command. */
  readonly reachesTools: boolean
  /** The model this session runs, and the effort the turn asks for: what a plugin telling the agent its environment names. */
  readonly model?: string | undefined
  readonly reasoningEffort?: ReasoningEffort | undefined
}) {
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation(instructionsResolve.id)))) return []
  const known = {
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
  }
  return yield* kernel.invoke(instructionsResolve, { cwd: input.cwd, files: false, ...known }).pipe(
    withInvocation({ ...input.as, scope: { ...input.as.scope, thread: input.threadId } }),
    Effect.map(resolved =>
      followable(
        resolved.documents.filter(document => document.reason._tag === 'Contributed'),
        () => input.reachesTools,
      ),
    ),
    Effect.catchCause(cause =>
      Cause.hasInterrupts(cause)
        ? Effect.failCause(cause)
        : Effect.as(
            Effect.logWarning('the instructions plugins add could not be read; this turn runs without a change to them', { cause: Cause.pretty(cause) }),
            null,
          ),
    ),
  )
})

export const ContributedInstructions = { plan, read }
