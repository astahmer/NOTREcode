import { defineOperation } from '@notrecode/kernel/operation'
import { CodemodeCliTurns, codemodeApiId, codemodeRunId } from '@notrecode/runtime-contracts/codemode-turn'
import { Schema } from 'effect'

const PositiveCount = Schema.Int.check(Schema.isGreaterThan(0))

/**
 * How an agent reaches operations: `tools` offers each allowed operation as a model tool (the default), `codemode`
 * offers only `codemode.run` plus the typed API in the system prompt, `both` offers the tools and `codemode.run` plus the typed
 * API, `hybrid` offers the tools and `codemode.run` with a short note to batch more than 5 independent reads in one program,
 * and no typed API (each tool's schema is the input of its `api` call).
 */
export const ToolMode = Schema.Literals(['tools', 'codemode', 'both', 'hybrid'])
export type ToolMode = typeof ToolMode.Type

const CodemodeLimits = Schema.Struct({
  /** Wall time of one program, operation calls included. Default 60 s. */
  timeoutMs: Schema.optionalKey(PositiveCount),
  /** Operation calls one program may make. Default 200. */
  maxCalls: Schema.optionalKey(PositiveCount),
  /** Console output kept per program; the rest is dropped and `truncated` is set. Default 16 KiB. */
  maxLogBytes: Schema.optionalKey(PositiveCount),
  /** Size of the returned value as JSON; a larger value comes back as a cut string. Default 32 KiB. */
  maxResultBytes: Schema.optionalKey(PositiveCount),
  /** V8 heap of the sandbox process. Default 128 MiB. */
  maxMemoryMb: Schema.optionalKey(PositiveCount),
  /** Everything the program may send to the host (calls and output). The process is killed past it. Default 16 MiB. */
  maxTransferBytes: Schema.optionalKey(PositiveCount),
})

/**
 * What runs a program inside the sandbox child: `process` a V8 context per program with TypeScript types stripped (the
 * default), `psychoscript` the psychoscript interpreter (plain JavaScript only, no network by construction), `quickjs`
 * QuickJS compiled to WebAssembly (TypeScript types stripped, no network by construction).
 */
export const CodemodeBackend = Schema.Literals(['process', 'psychoscript', 'quickjs'])
export type CodemodeBackend = typeof CodemodeBackend.Type

export const CodemodeSettings = Schema.Struct({
  searchInside: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Experiment: in tool mode `codemode`, a program finds its tools with `search` and the prompt leaves out their declarations. Default off.',
  }),
  /** Tool mode of agents without an entry in `agents`. Default `tools`: code mode is opt-in per agent. */
  toolMode: Schema.optionalKey(ToolMode).annotate({
    description: 'Tool mode of agents without an entry in `agents`. Default `tools`: code mode is opt-in per agent.',
  }),
  /** Tool mode per agent id. */
  agents: Schema.optionalKey(Schema.Record(Schema.String, ToolMode)).annotate({ description: 'Tool mode per agent id.' }),
  /** Bounds of one sandboxed program: wall time, operation calls, log and result bytes, V8 heap and transferred bytes. */
  limits: Schema.optionalKey(CodemodeLimits).annotate({
    description: 'Bounds of one sandboxed program: wall time, operation calls, log and result bytes, V8 heap and transferred bytes.',
  }),
  /**
   * A command prefix the sandbox process runs under, for OS-level isolation the Node permission model lacks (network):
   * `['sandbox-exec', '-p', '(version 1)(allow default)(deny network*)']` on macOS, `['unshare', '-rn']` on Linux.
   */
  wrapper: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      "A command prefix the sandbox process runs under, for OS-level isolation the Node permission model lacks (network): `['sandbox-exec', '-p', '(version 1)(allow default)(deny network*)']` on macOS, `['unshare', '-rn']` on Linux.",
  }),
  /** Keep one sandbox process started and idle, so the next program skips the process start (about 100 ms). Default off. */
  prestart: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Keep one sandbox process started and idle, so the next program skips the process start (about 100 ms). Costs one idle Node process (about 40 MB) while code mode is loaded. Default off: a turn takes seconds, so an eval of real tasks showed no gain from it.',
  }),
  /** What runs a program inside the sandbox child. Default `process`. */
  backend: Schema.optionalKey(CodemodeBackend).annotate({
    description:
      'What runs a program inside the sandbox process: `process` (a fresh V8 context, TypeScript types stripped), `psychoscript` (the psychoscript interpreter, plain JavaScript only, nothing to reach but `api`) or `quickjs` (QuickJS in WebAssembly, TypeScript types stripped, nothing to reach but `api`). Default `process`.',
  }),
  /** Paused programs older than this are dropped from the replay journal. Default 7 days. */
  journalRetentionMs: Schema.optionalKey(PositiveCount).annotate({
    description: 'Paused programs older than this are dropped from the replay journal. Default 7 days.',
  }),
  /** Claude Code turns on Claude Opus 5.6 work through one code tool instead of the list of tools; `off` gives every turn the list. */
  cliTurns: Schema.optionalKey(CodemodeCliTurns).annotate({
    description: 'Claude Code turns on Claude Opus 5.6 work through one code tool instead of the list of tools. off: every turn gets the list.',
  }),
})
export type CodemodeSettings = typeof CodemodeSettings.Type

export const CodeRunInput = Schema.Struct({
  code: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65_536)).annotate({
    description:
      'The body of an async function, in JavaScript (TypeScript types are accepted on the default `process` backend). Call operations through `api.<namespace>.<name>(input)` (see codemode.api), `return` the value you want back, use console.log for notes. No imports, no timers, no file, network or process access except through `api`.',
  }),
  timeoutMs: Schema.optionalKey(PositiveCount.annotate({ description: 'Lower the wall-time limit for this program; never raises it.' })),
})
export type CodeRunInput = typeof CodeRunInput.Type

export const ProgramError = Schema.Struct({
  /** `Timeout`, `SyntaxError`, `OperationError` (an operation failed and the program did not catch it), or the thrown error's name. */
  name: Schema.String,
  message: Schema.String,
  /** Line in the program, when the error came from it. */
  line: Schema.NullOr(Schema.Int),
  /** The failing operation's error tag, for `OperationError`. */
  tag: Schema.NullOr(Schema.String),
})
export type ProgramError = typeof ProgramError.Type

export const ProgramCall = Schema.Struct({
  operationId: Schema.String,
  ok: Schema.Boolean,
  /** Answered from the replay journal of an earlier, paused run of the same program instead of running again. */
  replayed: Schema.Boolean,
})
export type ProgramCall = typeof ProgramCall.Type

export const CodeRunOutput = Schema.Struct({
  ok: Schema.Boolean,
  /** The returned value (JSON), `null` when the program returned nothing or failed. */
  value: Schema.Json,
  error: Schema.NullOr(ProgramError),
  logs: Schema.Array(Schema.String),
  /** Output or the value was cut at the configured limits. */
  truncated: Schema.Boolean,
  calls: Schema.Array(ProgramCall),
})
export type CodeRunOutput = typeof CodeRunOutput.Type

export class SandboxUnavailable extends Schema.TaggedError<SandboxUnavailable>()('SandboxUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const codeRun = defineOperation({
  id: codemodeRunId,
  kind: 'mutation',
  version: '1',
  description:
    'Runs a short TypeScript program in a sandbox against the typed `api` of the operations you may call (codemode.api lists it). Use it instead of many separate tool calls: loop, filter and aggregate in code and return only what you need. Each `api` call is an ordinary operation call with your permissions; a call that needs a person to allow it pauses the whole program until the person answers. Runs only when the person asked for the work it performs.',
  input: CodeRunInput,
  output: CodeRunOutput,
  error: SandboxUnavailable,
})

const CodeApiInput = Schema.Struct({
  operations: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({ description: 'Limit the API to these operation ids; default: every operation the caller may call.' }),
  ),
})

const SkippedOperation = Schema.Struct({ operationId: Schema.String, reason: Schema.String })

const CodeApiOutput = Schema.Struct({
  /** TypeScript declarations of `api`, one namespace per operation id prefix (`fs.read` → `api.fs.read`). */
  declarations: Schema.String,
  operations: Schema.Array(Schema.String),
  skipped: Schema.Array(SkippedOperation),
})

export const codeApi = defineOperation({
  id: codemodeApiId,
  kind: 'query',
  version: '1',
  description:
    'The TypeScript declarations of the `api` a codemode.run program can call: one namespace per operation prefix, input and output types generated from the operation schemas, restricted to the operations the caller may call.',
  input: CodeApiInput,
  output: CodeApiOutput,
})

export const codemodeOperations = [codeRun, codeApi] as const
