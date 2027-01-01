import { Hash, Option, Schema } from 'effect'

/**
 * Claude Code / Codex hook files (`hooks.json`, the `hooks` key of `.claude/settings.json`): events → matcher groups →
 * handlers. Decoded leniently (other settings keys are ignored) so a settings file that also holds permissions still reads.
 */
const HookHandler = Schema.Struct({
  type: Schema.String,
  command: Schema.optionalKey(Schema.String),
  /** Seconds, as Claude Code reads it. */
  timeout: Schema.optionalKey(Schema.Number),
  /** Claude Code's fire-and-forget flag: a `PostToolUse` hook with it runs as an observer instead of a finalizer. */
  async: Schema.optionalKey(Schema.Boolean),
  /** What a crash or timeout of a blocking hook (`PreToolUse`, `UserPromptSubmit`) does: `continue` (default) lets the call through, `block` refuses it. */
  onFailure: Schema.optionalKey(Schema.Literals(['continue', 'block'])),
})
type HookHandler = typeof HookHandler.Type

export const HookGroup = Schema.Struct({ matcher: Schema.optionalKey(Schema.String), hooks: Schema.Array(HookHandler) })

export const HooksFile = Schema.Struct({ hooks: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(HookGroup))) })
export type HooksFile = typeof HooksFile.Type

const hookEvents = [
  'PreToolUse',
  'PostToolUse',
  'UserPromptSubmit',
  'SessionStart',
  'SessionEnd',
  'Stop',
  'SubagentStop',
  'PreCompact',
  'PostCompact',
  'Notification',
] as const
export type HookEvent = (typeof hookEvents)[number]
export const HookEventSchema = Schema.Literals(hookEvents)

const isEvent = Schema.is(HookEventSchema)

/** Why an event Claude Code knows has no notrecode seam, by event name, so `hooks.list` says it instead of dropping it. */
interface EventReasons {
  readonly [event: string]: string
}

export const unsupportedEvents: EventReasons = {
  PermissionRequest: 'notrecode approvals are guards; write an admit rule (operations.configure) or a PreToolUse hook instead',
  SubagentStart: 'a delegated child starts with its agent.run call: use a PreToolUse hook with the matcher agent.run or a hook on agent.delegate',
  PostToolUseFailure: 'a tool call that fails returns its error to the model; no hook seam is called for it',
  PostToolBatch: 'notrecode runs each tool call as its own operation, so hooks run per call and there is no batch seam',
  PermissionDenied: 'a refusal is a guard verdict (operations.explain shows it); no hook seam is called after a denial',
  UserPromptExpansion: 'a command or skill expands to a message before messages.send; no expansion hook seam exists',
  StopFailure: 'a turn that fails ends its run failed (runs.get); no hook seam is called for the failure',
  Interrupt: 'a turn that is interrupted ends its run cancelled (runs.get); no hook seam is called for the interrupt',
  PreModelSwitch: 'a model switch is a models.route.set call; no hook seam wraps it',
  PostModelSwitch: 'a model switch is a models.route.set call; no hook seam follows it',
  Setup: 'notrecode has no setup phase hook seam',
  TeammateIdle: 'notrecode has no teammates today',
  TaskCreated: 'notrecode has no shared task list today',
  TaskCompleted: 'notrecode has no shared task list today',
  Elicitation: 'no MCP elicitation request seam exists today',
  ElicitationResult: 'no MCP elicitation request seam exists today',
  ConfigChange: 'configuration changes are applied by config.set and the runtime; no hook seam is called for a change',
  InstructionsLoaded: 'instructions are read by instructions.resolve; no hook seam is called when they load',
  WorktreeCreate: 'workspaces are created by workspaces.create; no hook seam replaces the worktree creation',
  WorktreeRemove: 'workspaces are removed by workspaces.remove; no hook seam replaces the worktree removal',
  CwdChanged: 'notrecode has no session working-directory change event',
  FileChanged: 'notrecode has no watched-file change event',
  DirectoryAdded: 'notrecode has no added-directory event',
  MessageDisplay: 'message rendering is a UI concern; no hook seam is called for a displayed message',
  PreSkillShellCommand: 'notrecode does not run shell commands from skills',
}

/** Claude Code tool names and the NOTREcode operations that do the same. Absent: no equivalent. */
const toolEquivalents = {
  Read: 'fs.read',
  Write: 'fs.write',
  Edit: 'fs.edit',
  MultiEdit: 'fs.edit',
  Glob: 'fs.glob',
  Grep: 'fs.grep',
  LS: 'fs.glob',
  Bash: 'shell.run',
  BashOutput: 'shell.output',
  KillBash: 'shell.kill',
  KillShell: 'shell.kill',
  Task: 'agent.delegate',
  WebFetch: 'web.fetch',
  WebSearch: 'web.search',
  TodoWrite: 'todos.write',
  AskUserQuestion: 'questions.ask',
} satisfies Readonly<Record<string, string>>

/** The Claude Code name a hook sees for an operation: the first tool in the table, `mcp__<server>__<tool>`, else the id. */
const toolNameOf = (operationId: string): string => {
  const known = Object.entries(toolEquivalents).find(([, operation]) => operation === operationId)?.[0]
  if (known !== undefined) return known
  const mcp = /^mcp\.([^.]+)\.(.+)$/u.exec(operationId)
  return mcp === null ? operationId : `mcp__${mcp[1] ?? ''}__${mcp[2] ?? ''}`
}

/** Operations a tool matcher may select: those in the tool table and MCP tools; any other operation only by exact id. */
const isToolOperation = (operationId: string) => Object.values(toolEquivalents).includes(operationId) || operationId.startsWith('mcp.')

/** A Claude Code matcher over one event name (a tool, a notification type, a compaction trigger, an agent type). */
const matchesName = (matcher: string | undefined, name: string): boolean => {
  if (matcher === undefined || matcher === '' || matcher === '*') return true
  const pattern = Option.liftThrowable((source: string) => new RegExp(`^(?:${source})$`, 'u'))(matcher)
  return Option.match(pattern, { onNone: () => false, onSome: regex => regex.test(name) })
}

/**
 * Claude Code matchers are regular expressions over the tool name (`Edit|Write`, `mcp__github__.*`); `*` and an empty
 * matcher match every tool. A notrecode operation id also matches itself, so `shell.run` works as a matcher.
 */
const matcherSelects = (matcher: string | undefined, operationId: string): boolean => {
  if (matcher === undefined || matcher === '' || matcher === '*') return isToolOperation(operationId)
  if (matcher === operationId) return true
  if (!isToolOperation(operationId)) return false
  const names = [toolNameOf(operationId), ...Object.entries(toolEquivalents).flatMap(([name, operation]) => (operation === operationId ? [name] : []))]
  return names.some(name => matchesName(matcher, name))
}

const JsonRecord = Schema.Record(Schema.String, Schema.Json)
const decodeRecord = Schema.decodeUnknownOption(JsonRecord)

const stringField = (record: Readonly<Record<string, Schema.Json>>, key: string) => {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

/**
 * The input a Claude Code hook expects for a tool (`Bash` gets `command`, `Write` gets `file_path` and `content`), from
 * the operation's encoded input, so existing hooks read the fields they already read. Unknown tools pass through.
 */
const toClaudeInput = (operationId: string, encoded: Schema.Json): Schema.Json => {
  const record = Option.getOrUndefined(decodeRecord(encoded))
  if (record === undefined) return encoded
  const path = stringField(record, 'path') ?? ''
  switch (operationId) {
    case 'shell.run': {
      const fields: Record<string, Schema.Json> = {}
      fields['command'] = stringField(record, 'command') ?? ''
      const timeout = record['timeoutMs']
      if (typeof timeout === 'number') fields['timeout'] = timeout
      if (record['background'] === true) fields['run_in_background'] = true
      return fields
    }
    case 'fs.read':
      return { file_path: path }
    case 'fs.write':
      return { file_path: path, content: stringField(record, 'content') ?? '' }
    case 'fs.edit': {
      const edits = (Array.isArray(record['edits']) ? record['edits'] : []).flatMap(each =>
        Option.toArray(Option.map(decodeRecord(each), edit => ({ old_string: stringField(edit, 'old') ?? '', new_string: stringField(edit, 'new') ?? '' }))),
      )
      const [first] = edits
      return { file_path: path, old_string: first?.old_string ?? '', new_string: first?.new_string ?? '', edits }
    }
    default:
      return encoded
  }
}

/** Encoded operation input fields, named as a Claude Code hook names them. */
interface HookInputFields {
  readonly [field: string]: Schema.Json
}

/** The fields of the operation's encoded input a hook's `updatedInput` (Claude Code field names) replaces. */
const changedFields = (operationId: string, updated: Readonly<Record<string, Schema.Json>>): HookInputFields => {
  const fields: Record<string, Schema.Json> = {}
  const set = (target: string, source: string) => {
    const value = stringField(updated, source)
    if (value !== undefined) fields[target] = value
  }
  switch (operationId) {
    case 'shell.run':
      set('command', 'command')
      return fields
    case 'fs.write':
      set('path', 'file_path')
      set('content', 'content')
      return fields
    case 'fs.read':
      set('path', 'file_path')
      return fields
    default:
      return updated
  }
}

/** Maps a hook's `updatedInput` back onto the operation's encoded input. */
const fromClaudeInput = (operationId: string, original: Schema.Json, updated: Readonly<Record<string, Schema.Json>>): Schema.Json => {
  const record = Option.getOrUndefined(decodeRecord(original)) ?? {}
  // oxlint-disable-next-line notrecode/no-database-row-spread -- the operation's own encoded input; the caller decodes the result with the operation's Schema, which drops unknown keys
  return { ...record, ...changedFields(operationId, updated) }
}

/** A stable id for one handler: the same file content gives the same id, so an approval survives a restart. */
const hookIdOf = (parts: {
  readonly source: string
  readonly event: string
  readonly matcher: string
  readonly command: string
  readonly timeout: number | undefined
}) => {
  const text = JSON.stringify([parts.source, parts.event, parts.matcher, parts.command, parts.timeout ?? null])
  return `h-${(Hash.string(text) >>> 0).toString(16).padStart(8, '0')}`
}

/** What a hook prints on stdout when it exits 0 (Claude Code's JSON output); decoded leniently. */
export const HookOutput = Schema.Struct({
  continue: Schema.optionalKey(Schema.Boolean),
  stopReason: Schema.optionalKey(Schema.String),
  decision: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  systemMessage: Schema.optionalKey(Schema.String),
  hookSpecificOutput: Schema.optionalKey(
    Schema.Struct({
      hookEventName: Schema.optionalKey(Schema.String),
      permissionDecision: Schema.optionalKey(Schema.Literals(['allow', 'deny', 'ask'])),
      permissionDecisionReason: Schema.optionalKey(Schema.String),
      updatedInput: Schema.optionalKey(JsonRecord),
      additionalContext: Schema.optionalKey(Schema.String),
    }),
  ),
})
export type HookOutput = typeof HookOutput.Type

/** Claude Code's hook conventions: tool names, matchers, tool input shapes, stable handler ids. */
export class ClaudeHooks {
  static readonly toolNameOf = toolNameOf
  static readonly isToolOperation = isToolOperation
  static readonly matcherSelects = matcherSelects
  static readonly matchesName = matchesName
  static readonly toClaudeInput = toClaudeInput
  static readonly fromClaudeInput = fromClaudeInput
  static readonly hookIdOf = hookIdOf
  static readonly isHookEvent = isEvent
}
