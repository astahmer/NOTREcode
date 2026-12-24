import { Option, Schema } from 'effect'

/**
 * The background tasks a warm Claude Code session runs (`task_started` minus `task_notification`), and how many of them
 * are a pure poll: a shell loop that only waits (`landq wait`, an `until …; do sleep …; done`). A session whose every task
 * is a poll holds its CLI for nothing but a wake-up, so `ClaudeSessions.makeRoom` may stop it, after every idle one.
 */

const ToolUse = Schema.Struct({
  type: Schema.Literal('tool_use'),
  id: Schema.String,
  name: Schema.String,
  input: Schema.Struct({ command: Schema.optionalKey(Schema.String) }),
})
const CliLine = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('assistant'),
    message: Schema.Struct({ content: Schema.Array(Schema.Union([ToolUse, Schema.Struct({ type: Schema.String })])) }),
  }),
  Schema.Struct({
    type: Schema.Literal('system'),
    subtype: Schema.Literals(['task_started', 'task_notification']),
    task_id: Schema.String,
    tool_use_id: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ type: Schema.String }),
])
const decodeCliLine = Schema.decodeUnknownOption(Schema.fromJsonString(CliLine))

const pollPatterns = [/\blandq\s+wait\b/, /\b(?:until|while)\b[\s\S]*;\s*do\b[\s\S]*\bsleep\b[\s\S]*\bdone\b/]

const isPurePoll = (command: string) => pollPatterns.some(pattern => pattern.test(command))

export interface BackgroundSummary {
  readonly tasks: number
  readonly polls: number
}

/** Follows one session's stdout; `observe` says whether the summary changed. */
export const makeBackgroundTasks = () => {
  const commands = new Map<string, string>()
  const running = new Map<string, boolean>()
  const summary = (): BackgroundSummary => ({ tasks: running.size, polls: [...running.values()].filter(Boolean).length })
  const observe = (line: string) => {
    const decoded = decodeCliLine(line)
    if (Option.isNone(decoded)) return false
    const value = decoded.value
    if (value.type === 'assistant' && 'message' in value) {
      for (const part of value.message.content)
        if ('id' in part && part.name === 'Bash' && part.input.command !== undefined) commands.set(part.id, part.input.command)
      return false
    }
    if (!('task_id' in value)) return false
    if (value.subtype === 'task_notification') return running.delete(value.task_id)
    const command = value.tool_use_id === undefined ? undefined : commands.get(value.tool_use_id)
    running.set(value.task_id, command !== undefined && isPurePoll(command))

    return true
  }

  return { observe, summary }
}

/** Whether a session is pinned only by polls: it runs tasks, and each of them is one. */
export const pinnedByPollsOnly = (background: BackgroundSummary | undefined) =>
  background !== undefined && background.tasks > 0 && background.polls === background.tasks
