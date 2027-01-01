import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { HookGroup } from './format.ts'

export class HooksFailure extends Schema.TaggedError<HooksFailure>()('HooksFailure', { message: Schema.String, hint: Schema.String }) {}

/** Where hooks are read from: notrecode's own files, Claude Code's user and project settings, a project's Codex hooks. */
const HookSourceKind = Schema.Literals(['notrecode', 'claude', 'codex'])

export const ExternalHooksSettings = Schema.Struct({
  /** Which files to read. Default `["notrecode"]`: `<home>/hooks.json`, `<home>/hooks/*.json`, `<project>/.notrecode/hooks.json`. */
  sources: Schema.optionalKey(Schema.Array(HookSourceKind)).annotate({
    description:
      'Which files to read. Default `["notrecode"]`: `<home>/hooks.json`, `<home>/hooks/*.json`, `<project>/.notrecode/hooks.json`. `claude` adds `~/.claude/settings.json` and a trusted project’s `.claude/settings.json` and `.claude/settings.local.json`; `codex` adds `<project>/.codex/hooks.json`.',
  }),
  /** Whose tool calls run `PreToolUse`/`PostToolUse` hooks: `agents` (default, as in Claude Code) or `all` callers. */
  participants: Schema.optionalKey(Schema.Literals(['agents', 'all'])).annotate({
    description: 'Whose tool calls run `PreToolUse`/`PostToolUse` hooks: `agents` (default, as in Claude Code) or `all` callers.',
  }),
  /** Timeout for a handler without its own `timeout`, in seconds. Default 60, as in Claude Code. */
  timeoutSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 }))).annotate({
    description: 'Timeout for a handler without its own `timeout`, in seconds. Default 60, as in Claude Code.',
  }),
  /**
   * Handlers kept in the configuration itself, in the `hooks` shape of Claude Code's settings (a Claude Code plugin's
   * `hooks/hooks.json` imported as a pack lands here). Like every file outside `<home>/hooks.json`, each waits for hooks.approve.
   */
  hooks: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(HookGroup))).annotate({
    description:
      "Handlers kept in the settings file itself, in the `hooks` shape of Claude Code's settings (a Claude Code plugin's `hooks/hooks.json` imported as a pack lands here). Like every file outside `<home>/hooks.json`, each waits for hooks.approve.",
  }),
})
export type ExternalHooksSettings = typeof ExternalHooksSettings.Type

const HookStatus = Schema.Literals(['active', 'pending', 'unsupported', 'untrusted'])

const HookRow = Schema.Struct({
  id: Schema.String,
  event: Schema.String,
  matcher: Schema.String,
  command: Schema.String,
  timeoutSeconds: Schema.Number,
  /** `block`: a crash or timeout refuses the call (fails closed); `continue` (default): it lets the call through. */
  onFailure: Schema.Literals(['continue', 'block']),
  source: Schema.String,
  scope: Schema.Literals(['installation', 'project', 'user']),
  status: HookStatus,
  /** The kernel phases it runs as (`admit`, `prepare`, `around`, `finalize`, `observe`). */
  phases: Schema.Array(Schema.String),
  /** Loaded operations it attaches to. */
  operations: Schema.Array(Schema.String),
  why: Schema.optionalKey(Schema.String),
})

export const hooksList = defineOperation({
  id: 'hooks.list',
  kind: 'query',
  description:
    'Claude Code / Codex style hooks this installation reads (hooks.json, ~/.claude/settings.json, .claude/settings.json, .codex/hooks.json): each handler with its event, matcher, command, source, the phases and operations it runs on, and whether it is active, waiting for a person to allow it (`hooks.approve`), unsupported (with why) or in an untrusted project.',
  input: Schema.Struct({ status: Schema.optionalKey(HookStatus) }),
  output: Schema.Struct({
    hooks: Schema.Array(HookRow),
    sources: Schema.Array(Schema.Struct({ path: Schema.String, loaded: Schema.Boolean, why: Schema.optionalKey(Schema.String) })),
  }),
  error: HooksFailure,
})

export const hooksApprove = defineOperation({
  id: 'hooks.approve',
  kind: 'mutation',
  personOnly: 'run `notre hooks approve <id>`: a hook runs a shell command on every matching call',
  approval: true,
  description:
    'Approves hook handlers by id so their commands run (a hook runs a shell command on every matching call). The permission is pinned to the handler’s content: an edited command needs allowing again. Only a person may approve; requires confirm: true. Runs only when the person asked.',
  input: Schema.Struct({ ids: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)), confirm: Schema.Literal(true) }),
  output: Schema.Struct({ approved: Schema.Array(Schema.String), generation: Schema.NullOr(Schema.Int) }),
  error: HooksFailure,
})

export const hooksRevoke = defineOperation({
  id: 'hooks.revoke',
  kind: 'mutation',
  personOnly: 'run `notre hooks revoke <id>`',
  description: 'Withdraws permission for hook handlers by id; they stop running at once (one new generation). Runs only when the person asked.',
  input: Schema.Struct({ ids: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)) }),
  output: Schema.Struct({ revoked: Schema.Array(Schema.String), generation: Schema.NullOr(Schema.Int) }),
  error: HooksFailure,
})

export const hooksHistory = defineOperation({
  id: 'hooks.history',
  kind: 'query',
  description:
    'The last hook runs in this process (newest first): which hook, event, operation, exit code and what it decided (allow, deny, ask, rewrite, ran, error) with the reason.',
  input: Schema.Struct({ limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))) }),
  output: Schema.Struct({
    runs: Schema.Array(
      Schema.Struct({
        at: Schema.Number,
        hook: Schema.String,
        event: Schema.String,
        operation: Schema.String,
        exitCode: Schema.NullOr(Schema.Number),
        outcome: Schema.Literals(['allow', 'deny', 'ask', 'rewrite', 'ran', 'error']),
        reason: Schema.optionalKey(Schema.String),
        correlationId: Schema.String,
      }),
    ),
  }),
})

export const operations = [hooksList, hooksApprove, hooksRevoke, hooksHistory] as const
