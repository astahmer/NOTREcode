import type { ExternalProtocol, ReadingHold } from '@notrecode/agent-runtime-contracts/protocol'
import { ExternalAgentFailure } from '@notrecode/agent-runtime-contracts/turn'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { OnlyReads } from '@notrecode/runtime-contracts/only-reads'
import { shellReadingProgram } from '@notrecode/tools-core/contracts'
import { Effect, FileSystem, Option, type Record } from 'effect'

/** The shells Claude Code runs a command with, in the order it looks for them. */
const shells = ['/bin/zsh', '/usr/bin/zsh', '/bin/bash', '/usr/bin/bash'] as const

const shellFor = Effect.fn('reading hold shell')(function* (named: string | undefined) {
  if (named !== undefined && /^\/.*\/(?:zsh|bash)$/u.test(named)) return named
  const fs = yield* FileSystem.FileSystem
  const present = yield* Effect.filter(shells, each => Effect.orElseSucceed(fs.exists(each), () => false))

  return present[0]
})

/** What holds a turn to reading: plan mode, or the setting of the thread `by`, which is this one or one above it. */
export interface HeldBy {
  readonly by: string
  readonly why: 'setting' | 'plan'
}

const refused = (held: HeldBy, reason: string, hint: string) =>
  new ExternalAgentFailure(
    held.why === 'plan'
      ? {
          message: `this thread is in plan mode, which only reads, and ${reason}, so the turn was not started`,
          hint: `${hint} Or leave plan mode: \`notre mode ${held.by} build\`.`,
        }
      : {
          message: `this thread only reads, and ${reason}, so the turn was not started`,
          hint: `${hint} Or let the thread write: \`notre config set ${OnlyReads.key} false --thread ${held.by}\`.`,
        },
  )

/**
 * What a CLI is told while its thread is planning, after the message: its own system prompt stays the same, so the
 * session keeps its cached context. Said with each turn, so the first one in build mode is not held to it.
 */
export const planningNote = [
  'This turn is in plan mode: read-only. Any change you attempt (editing files, starting NOTREcode agents, changing settings) is refused, and commands cannot write.',
  'You can still ask the user (questions.ask) and record the steps (todos.write).',
  'Explore what you need, then answer with a plan: the goal, the changes file by file in order, how to verify them, and open questions.',
  'Do not implement it. The user approves the plan to switch to build mode, and the plan becomes your instruction.',
].join(' ')

/** The same note when the turn reaches NOTREcode through one code tool: the two calls are made inside a program. */
export const planningNoteInProgram = [
  'This turn is in plan mode: read-only. Any change you attempt (editing files, starting NOTREcode agents, changing settings) is refused, and commands cannot write.',
  'Inside a program you can still ask the user with `tools.questions.ask({ ... })` and record the steps with `tools.todos.write({ ... })`.',
  'Explore what you need, then answer with a plan: the goal, the changes file by file in order, how to verify them, and open questions.',
  'Do not implement it. The user approves the plan to switch to build mode, and the plan becomes your instruction.',
].join(' ')

/**
 * Why a turn of a thread that only reads cannot start with this CLI, if it cannot. Asked before anything starts: a CLI
 * that runs a tool without NOTREcode being able to stop it never answers in such a thread.
 */
export const cannotHold = (turn: {
  readonly held: HeldBy
  readonly protocol: Pick<ExternalProtocol, 'id' | 'holdsToReading'>
  readonly local: boolean
  readonly isolated: boolean
}) => {
  if (turn.isolated) return refused(turn.held, 'an isolated turn edits its own folder', 'Run it from a thread that may write.')
  if (turn.protocol.holdsToReading === undefined)
    return refused(turn.held, `NOTREcode cannot keep ${turn.protocol.id} from writing`, 'Pick a Claude, Codex or API model for this thread.')
  if (!turn.local)
    return refused(turn.held, 'NOTREcode cannot keep a CLI on another machine from writing', 'Use an account signed in on the machine that serves notrecode.')

  return undefined
}

/** What the CLI is started with so the turn only reads, or a failure: such a turn never starts without it. */
export const readingHold = Effect.fn('reading hold')(function* (turn: {
  readonly threadId: string
  readonly held: HeldBy
  readonly protocol: Pick<ExternalProtocol, 'id' | 'holdsToReading'>
  readonly environment: Record.ReadonlyRecord<string, string>
}): Effect.fn.Return<ReadingHold, ExternalAgentFailure, FileSystem.FileSystem> {
  const impossible = cannotHold({ ...turn, local: true, isolated: false })
  if (impossible !== undefined) return yield* impossible
  if (turn.protocol.holdsToReading === 'own-sandbox') return { shell: null }
  const kernel = yield* Effect.serviceOption(Kernel)
  const shell = yield* shellFor(turn.environment['SHELL'])
  if (Option.isNone(kernel) || shell === undefined)
    return yield* refused(turn.held, 'no shell here can be kept from writing', 'Install zsh or bash, and load the tools-core plugin.')

  return {
    shell: yield* kernel.value.invoke(shellReadingProgram, { threadId: turn.threadId, shell }).pipe(
      withInvocation({ participant: { id: 'agent-runtimes', kind: 'service' }, scope: {}, correlationId: `reading-hold:${turn.threadId}` }),
      Effect.mapError(error =>
        error._tag === 'ShellFailure'
          ? refused(turn.held, `its commands cannot be kept from writing (${error.message})`, error.hint)
          : refused(turn.held, `its commands cannot be kept from writing (${error._tag})`, 'Load the tools-core plugin in this runtime.'),
      ),
    ),
  }
})
