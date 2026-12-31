import { type ApprovalGrant, type ApprovalIssuerShape, CurrentApproval, withApproval } from '@notrecode/kernel/approval'
import { ApprovalRequired, WireError } from '@notrecode/kernel/errors'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { type AnyOperation } from '@notrecode/kernel/operation'
import { AwaitedResult } from '@notrecode/runtime-contracts/awaited-result'
import { CallerTools } from '@notrecode/runtime-contracts/caller-tools'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { Effect, Match, Option, Schema } from 'effect'
import { allowedOperations } from './allowlist.ts'
import { codeRun, type CodeRunInput, type CodeRunOutput, type ProgramCall } from './contracts.ts'
import { declarationsCache } from './declarations.ts'
import { type JournalEntry, makeJournal, makeReplay, type PausedProgram, type ProgramKey } from './journal.ts'
import type { CallReply, ResolvedLimits, Sandbox } from './sandbox.ts'
import { searchCall, searchDeclarations, searchProgram } from './search-inside.ts'

type Json = typeof Schema.Json.Type

const toJson = Schema.decodeUnknownEffect(Schema.Json)
const encodeWireError = Schema.encodeUnknownEffect(Schema.toCodecJson(WireError))

const isRecord = (value: Json): value is { readonly [key: string]: Json } => typeof value === 'object' && value !== null && !Array.isArray(value)

const textField = (value: Json, key: string) => {
  if (!isRecord(value)) return undefined
  const found = value[key]
  return typeof found === 'string' ? found : undefined
}

/** The tag and message a program sees: an operation's own error (`FileNotFound`, with its hint) rather than the wire wrapper. */
const replyFor = (operationId: string, error: WireError, encoded: Json): CallReply => {
  if (error._tag === 'OperationFailed') {
    const inner = isRecord(encoded) ? (encoded['error'] ?? null) : null
    const tag = textField(inner, '_tag') ?? 'OperationFailed'
    const message = [textField(inner, 'message'), textField(inner, 'hint')].filter(text => text !== undefined).join(' ') || JSON.stringify(inner)
    return { ok: false, error: { tag, operationId, message, data: inner } }
  }
  const message = Match.valueTags(error, {
    OperationDenied: error => `${operationId} was denied by ${error.by}: ${error.reason}`,
    ApprovalRequired: error => `${operationId} needs a person's permission: ${error.reason}`,
    InvalidInput: error => error.message,
    ResolutionError: error => error.message,
    PlanDrift: error => `the loaded plugins changed while the program ran (${error.expected} → ${error.actual}); run it again`,
  })
  return { ok: false, error: { tag: error._tag, operationId, message, data: encoded } }
}

/** The reply for a wire error from the MCP caller's own path, encoded the same way as a kernel error. */
const errorReply = Effect.fn('codemode error reply')(function* (operationId: string, error: WireError) {
  const encoded = yield* Effect.orDie(Effect.flatMap(encodeWireError(error), toJson))

  return replyFor(operationId, error, encoded)
})

/** The input a grant covers: the decoded input, as the kernel's guard sees it; an undecodable one never matches. */
const grantInputOf = (operation: AnyOperation, input: Json) =>
  Schema.decodeUnknownEffect(Schema.toCodecJson(operation.input))(input).pipe(Effect.orElseSucceed((): Json => input))

/**
 * An agent is narrowed to its own tools already. Any other caller (an MCP client) finds and calls what plugins expose,
 * the tools it would be offered one by one, and no internal operation.
 */
const exposedTo = Effect.fn('exposed to')(function* (caller: string, operations: ReadonlyArray<AnyOperation>) {
  const kernel = yield* Kernel
  if (caller === 'agent') return operations
  // An MCP caller with no exposure catalog gets no operation at all, never the internal ones.
  if (Option.isNone(yield* Effect.option(kernel.operation(toolsExposed.id)))) return caller === 'mcp' ? [] : operations
  const exposed = new Set((yield* kernel.invoke(toolsExposed, {})).flatMap(entry => (entry._tag === 'Tool' ? [entry.operation] : [])))

  return operations.filter(operation => exposed.has(operation.id))
})

/**
 * Runs `codemode.run`: resolves the caller's API, replays a paused run of the same program, runs the program in the
 * sandbox and calls each operation as the caller. A call that needs approval saves the journal and fails the whole
 * program with `ApprovalRequired` on `codemode.run`, so an agent turn parks exactly as for a direct tool call; the re-run
 * under the approval grant answers the completed calls from the journal and runs the approved call under its own grant.
 */
export const makeProgramRunner = (options: {
  /** Programs get `search` and promise-aware `tools`; the calls, their guards and their approvals are the same. */
  readonly searchInside: boolean
  readonly sandbox: Sandbox
  readonly journal: Effect.Success<ReturnType<typeof makeJournal>>
  readonly limits: ResolvedLimits
  /** The issuer the kernel trusts this plugin with; without it an approved program cannot resume its pending call. */
  readonly approvals: ApprovalIssuerShape | undefined
}) => {
  const declarations = declarationsCache()

  const run = (input: CodeRunInput) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const invocation = yield* CurrentInvocation
      const grant = yield* CurrentApproval
      const callerTools = yield* CallerTools
      const reachable = yield* allowedOperations(undefined)
      const allowed =
        callerTools === undefined
          ? { ...reachable, operations: yield* exposedTo(invocation.participant.kind, reachable.operations) }
          : yield* Effect.gen(function* () {
              const listed = new Set(yield* callerTools.list)
              const operations = reachable.operations.filter(operation => listed.has(operation.id))

              return { operations, declared: operations, skipped: [] }
            })
      const byId = new Map(allowed.operations.map(operation => [operation.id, operation]))
      const searchInside = options.searchInside || callerTools !== undefined
      const journaling = callerTools === undefined
      const code = searchInside ? searchProgram(input.code) : input.code
      const key: ProgramKey = { participant: invocation.participant.id, correlation: invocation.correlationId, code: input.code }
      const paused = journaling ? yield* options.journal.load(key) : Option.none<PausedProgram>()
      const replay = makeReplay(paused)
      // Only a genuine grant for this exact program counts: a hand-built one in context must not unlock its pending call.
      const approver = journaling
        ? options.approvals?.approverOf(grant, { operationId: codeRun.id, input, change: Option.getOrUndefined(paused)?.pending.change })
        : undefined
      let approved = approver === undefined ? undefined : Option.getOrUndefined(Option.map(paused, program => program.pending))
      const completed: Array<JournalEntry> = []
      const calls: Array<ProgramCall> = []

      const live = (operation: AnyOperation, operationInput: Json, grantFor: ApprovalGrant | undefined) => {
        const invoked = kernel.invokeEncoded(operation.id, operationInput).pipe(Effect.provideService(AwaitedResult, true))
        return (grantFor === undefined ? invoked : withApproval(grantFor)(invoked)).pipe(
          Effect.flatMap(toJson),
          Effect.map((value): CallReply => ({ ok: true, value })),
          Effect.catch(error =>
            Effect.gen(function* () {
              if (error._tag === 'SchemaError') return yield* Effect.die(error)
              if (error._tag === 'ApprovalRequired') return yield* error

              return yield* errorReply(operation.id, error)
            }),
          ),
        )
      }

      const call = (operationId: string, operationInput: Json) =>
        Effect.gen(function* () {
          const inputText = JSON.stringify(operationInput)
          if (journaling) {
            const replayed = replay.take(operationId, inputText)
            if (replayed !== undefined) {
              completed.push({ operationId, input: inputText, reply: replayed })
              calls.push({ operationId, ok: replayed.ok, replayed: true })
              return replayed
            }
          }
          if (searchInside && operationId === searchCall) {
            const reply: CallReply = {
              ok: true,
              value: yield* searchDeclarations(operationInput, allowed.operations, declarations).pipe(Effect.provideService(Kernel, kernel)),
            }
            if (journaling) completed.push({ operationId, input: inputText, reply })
            calls.push({ operationId, ok: true, replayed: false })
            return reply
          }
          const operation = byId.get(operationId)
          if (operation === undefined)
            return { ok: false, error: { tag: 'NotAllowed', operationId, message: `${operationId} is not allowed`, data: null } } satisfies CallReply
          if (callerTools !== undefined) {
            const result = yield* Effect.result(callerTools.call(operationId, operationInput))
            const reply: CallReply = result._tag === 'Success' ? { ok: true, value: result.success } : yield* errorReply(operationId, result.failure)
            calls.push({ operationId, ok: reply.ok, replayed: false })
            return reply
          }
          let grantFor: ApprovalGrant | undefined
          if (
            options.approvals !== undefined &&
            approver !== undefined &&
            approved !== undefined &&
            approved.operationId === operationId &&
            approved.input === inputText
          ) {
            const { change } = approved
            approved = undefined
            grantFor = options.approvals.issue({
              operationId,
              input: yield* grantInputOf(operation, operationInput),
              change,
              by: approver,
              person: grant?.person === true,
            })
          }
          const reply = yield* live(operation, operationInput, grantFor).pipe(
            Effect.catchTag('ApprovalRequired', error =>
              Effect.gen(function* () {
                const { change } = error
                yield* options.journal
                  .save(key, { entries: [...completed], pending: { operationId, input: inputText, ...(change === undefined ? {} : { change }) } })
                  .pipe(Effect.orDie)
                return yield* new ApprovalRequired({
                  operationId: codeRun.id,
                  reason: `the program calls ${operationId}: ${error.reason}`,
                  by: error.by,
                  change,
                  hint: 'Approve the waiting code run (runs.approve); the program resumes from its journal and calls the operation with the grant.',
                })
              }),
            ),
          )

          completed.push({ operationId, input: inputText, reply })
          calls.push({ operationId, ok: reply.ok, replayed: false })
          return reply
        })

      const timeoutMs = Math.min(input.timeoutMs ?? options.limits.timeoutMs, options.limits.timeoutMs)
      const outcome = yield* options.sandbox.execute({
        code,
        operations: [...allowed.operations.map(operation => operation.id), ...(searchInside ? [searchCall] : [])],
        limits: { ...options.limits, timeoutMs },
        call,
      })
      if (journaling) yield* options.journal.clear(key)

      const output: CodeRunOutput = { ...outcome, calls }
      return output
    }).pipe(Effect.withSpan('codemode run'))

  return { run }
}
