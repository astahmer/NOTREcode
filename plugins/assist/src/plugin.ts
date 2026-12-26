import { contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Option, Schema } from 'effect'
import { AssistScopes } from './scopes.ts'
import type { AssistCall, AssistSessionShape } from './session.ts'

/**
 * The host's guard over a help session. It is the only place a helper's call can be stopped, so it keeps the two rules a
 * person being helped expects:
 *
 * 1. A call from the session's device is always logged (terminal line plus JSONL), read or change.
 * 2. A read runs at once; a change waits for the host's `y` / `a` / `n` (120 s, then it is refused). Nothing runs while
 *    the host has not compared the match code.
 *
 * Every other caller is left alone: the guard selects only the operations some scope can expose, and it acts only when
 * the caller is the `did:key` this session admitted. Exposure is the first gate — `notre get-help --scope read` pairs the
 * device with read operations only, so `fs.write` and `shell.run` are refused by the transport before this guard exists.
 *
 * Exposure: this plugin adds no operation. It is not an agent tool, an MCP tool or a `notre` command; `notre get-help` owns
 * the session's lifecycle, and a helper's agent calls the host's operations through the relay transport.
 */

/**
 * The fields a host can judge at a glance, parsed once: the guard receives the kernel's erased input, so the only safe
 * thing to print is a value this schema proved to be a string. Nothing else from a call reaches the log.
 */
const Preview = Schema.Struct({
  command: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  pattern: Schema.optionalKey(Schema.String),
  jobId: Schema.optionalKey(Schema.String),
  cwd: Schema.optionalKey(Schema.String),
})

/** A bounded, non-secret preview of what a changing call would do (`command=pnpm test`, `path=src/main.ts`). */
const previewOf = (parsed: typeof Preview.Type): string => {
  for (const key of ['command', 'path', 'pattern', 'jobId', 'cwd'] as const) {
    const value = parsed[key]
    if (value === undefined || value.length === 0) continue
    return `${key}=${value.length <= 80 ? value : `${value.slice(0, 79)}…`}`
  }
  return ''
}

/** The kernel hands a guard its input erased, so the only fields this reads are the ones `Preview` proved are strings. */
const callOf = (operation: string, caller: string, preview: typeof Preview.Type): AssistCall => ({
  operation,
  caller,
  summary: previewOf(preview),
})

export interface AssistOptions {
  /** The session `notre get-help` created and drives. */
  readonly session: AssistSessionShape
}

export const assistPlugin = (options: AssistOptions) =>
  definePlugin({
    id: 'assist-session',
    version: '0.1.0',
    setup: Effect.succeed([
      contributeEach({
        select: operation => AssistScopes.assisted.has(operation.id),
        build: operation => ({
          phase: 'admit',
          name: 'assist-session',
          guard: input =>
            Effect.gen(function* () {
              const state = yield* options.session.state
              if (state.device === null || state.status === 'idle') return Verdict.allow
              const caller = (yield* CurrentInvocation).participant.id
              if (caller !== state.device.did) return Verdict.allow
              const preview = Option.getOrElse(Schema.decodeUnknownOption(Preview)(input), () => ({}))
              const call = callOf(operation.id, caller, preview)

              if (state.status === 'ended') {
                yield* options.session.record({ ...call, verdict: 'denied', detail: `session ended: ${state.endedBecause ?? 'stopped'}` })
                return Verdict.deny(`the help session ended (${state.endedBecause ?? 'stopped'}); the host runs \`notre get-help\` again to open a new one`)
              }
              if (state.status === 'awaiting-consent') {
                yield* options.session.record({ ...call, verdict: 'denied', detail: 'match code not compared yet' })
                return Verdict.deny(
                  `the host has not compared match code ${state.device.code} yet: nothing runs before they press y. Ask them to compare it on their terminal.`,
                )
              }

              if (AssistScopes.isRead(operation)) {
                yield* options.session.record({ ...call, verdict: 'read' })
                return Verdict.allow
              }

              if (state.trustSession) {
                yield* options.session.record({ ...call, verdict: 'trusted' })
                return Verdict.allow
              }

              const answer = yield* options.session.ask(call)
              if (answer === 'no') {
                yield* options.session.record({ ...call, verdict: 'refused' })
                return Verdict.deny(
                  `the host refused ${call.operation}${call.summary === '' ? '' : ` (${call.summary})`}: ask them to run it, or to start a new session with \`notre get-help --trust-session\` if they want the helper to act without asking`,
                )
              }
              yield* options.session.record({ ...call, verdict: answer === 'always' ? 'trusted' : 'approved' })

              return Verdict.allow
            }),
        }),
      }),
    ]),
  })
