import type { InvokeError, WireError } from '@notrecode/kernel/errors'
import type { ToolDescriptor } from '@notrecode/runtime-contracts/exposure'
import { Effect, Option, Ref, Schema, SchemaRepresentation } from 'effect'
import { correlationPrefix, type PageAction, pageToolPrefix, type Writable } from './contracts.ts'

/**
 * The page half of WebMCP, loaded only when the plugin is on and the browser offers `document.modelContext`: it
 * registers one tool per exposed operation and per page action, and keeps that set in step with the server's
 * generations. Every call goes through the page's own kernel connection, so the server applies the same exposure,
 * guards, approvals and members checks as for a click; only the correlation id (`webmcp:<tool>:<n>`) tells them apart.
 */

/** A tool as `ModelContext.registerTool` takes it (WebMCP draft of 2026-11-24, §4.2.1). */
export interface ModelContextTool {
  readonly name: string
  readonly title?: string
  readonly description: string
  readonly inputSchema?: object
  readonly annotations?: {
    readonly readOnlyHint?: boolean
    readonly untrustedContentHint?: boolean
    readonly consequentialHint?: boolean
  }
  readonly execute: (input: Schema.Json, options?: { readonly signal?: AbortSignal }) => Promise<ToolAnswer>
}

/** The part of `ModelContext` the bridge uses: registration, and unregistration through the options' `signal`. */
interface ModelContext {
  readonly registerTool: (tool: ModelContextTool, options?: { readonly signal?: AbortSignal }) => void
}

const hasRegisterTool = (value: unknown): value is ModelContext =>
  typeof value === 'object' && value !== null && 'registerTool' in value && typeof value.registerTool === 'function'

/**
 * `document.modelContext` (the draft since 2026-05), else `navigator.modelContext` (Chrome 149, the first origin-trial
 * release, before the getter moved); `undefined` when the browser has neither.
 */
const findModelContext = (): ModelContext | undefined => {
  const fromDocument = typeof document !== 'undefined' && 'modelContext' in document ? document.modelContext : undefined
  const fromNavigator = 'navigator' in globalThis && 'modelContext' in navigator ? navigator.modelContext : undefined
  return [fromDocument, fromNavigator].find(hasRegisterTool)
}

/** MCP's `CallToolResult`, which WebMCP agents (Chrome, MCP-B) read: text for the model, the object for code. */
export interface ToolAnswer {
  readonly content: ReadonlyArray<{ readonly type: 'text'; readonly text: string }>
  readonly structuredContent?: typeof Schema.JsonObject.Type
  readonly isError?: boolean
}

const JsonObject = Schema.Record(Schema.String, Schema.Json)
const isJsonObject = Schema.is(JsonObject)
const toJson = Schema.decodeUnknownOption(Schema.Json)

/**
 * What an answer carries: whatever the page or the kernel produced (a JSON value, `page.state`, a snapshot, the visible
 * errors). The bridge serializes it, and `structuredContent` carries it only when it is a JSON object.
 */
export const answer = <Payload>(value: Payload): ToolAnswer => {
  const optional: Writable<Pick<ToolAnswer, 'structuredContent'>> = {}
  if (isJsonObject(value)) optional.structuredContent = value
  return { content: [{ type: 'text', text: JSON.stringify(value ?? null, null, 2) }], ...optional }
}

export const refusal = (text: string): ToolAnswer => ({ content: [{ type: 'text', text }], isError: true })

/** A decode refusal is a Schema error with newlines and indentation: an agent (and a terminal) reads one line. */
const oneLine = (text: string): string => text.replace(/\s+/gu, ' ').trim()

const Described = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
})
const described = Schema.decodeUnknownOption(Described)

/** A failed call as one line for the agent: the error's tag, message and recovery hint as the server sent them. */
const describeFailure = (error: unknown): string =>
  Option.match(described(error), {
    onNone: () => String(error),
    onSome: fields => [fields._tag, fields.message ?? fields.reason, fields.hint].filter(part => part !== undefined && part !== '').join(': '),
  })

/** WebMCP names are 1–128 of `[A-Za-z0-9_.-]`; operation ids already are, anything else is refused rather than renamed. */
const validName = (name: string) => /^[A-Za-z0-9_.-]{1,128}$/u.test(name)

/**
 * A failed call the bridge can describe to the model: the kernel's own error, or the operation's as it crossed the wire
 * (its tag, message and recovery hint, which `describeFailure` reads).
 */
type CallFailure =
  | InvokeError
  | WireError
  | { readonly _tag: string; readonly message?: string | undefined; readonly hint?: string | undefined; readonly reason?: string | undefined }

interface KernelCall {
  /**
   * The operation by id with JSON input, as the palette calls it: the server decodes, checks exposure and guards. Its
   * failures are typed, so `execute` answers the model with what the call can actually say.
   */
  readonly invoke: (options: { readonly operation: string; readonly input: Schema.Json; readonly correlationId: string }) => Effect.Effect<unknown, CallFailure>
}

const MetaCall = Schema.Struct({ operation: Schema.String, input: Schema.optionalKey(Schema.Json) })
const decodeMetaCall = Schema.decodeUnknownOption(MetaCall)

/**
 * The call a tool sends to the kernel. `tools.call` (the way to an operation the progressive surface did not register)
 * sends the named operation itself, so the server checks its exposure, guards and approvals as for a registered tool.
 */
const kernelCallOf = (operation: string, input: Schema.Json): { readonly operation: string; readonly input: Schema.Json } | string => {
  if (operation !== 'tools.call') return { operation, input }
  return Option.match(decodeMetaCall(input), {
    onNone: () => 'tools.call needs { operation, input }',
    onSome: call => (call.operation === 'tools.call' ? 'tools.call cannot call itself' : { operation: call.operation, input: call.input ?? {} }),
  })
}

/** One exposed operation as a WebMCP tool. Its outputs can carry text other participants and models wrote: untrusted. */
const operationTool = (options: { readonly tool: ToolDescriptor; readonly kernel: KernelCall }): ModelContextTool => {
  const tool = options.tool
  // One counter per tool, so two bridges in one process (two paired tabs, a test) number their calls independently.
  const calls = Ref.makeUnsafe(0)
  const nextCorrelation = (operation: string) =>
    Effect.map(
      Ref.getAndUpdate(calls, count => count + 1),
      count => `${correlationPrefix}${operation}:${count}`,
    )
  const destructive = tool.destructive
  const optional: Writable<Pick<ModelContextTool, 'title' | 'inputSchema'>> = {}
  if (tool.title !== undefined) optional.title = tool.title
  if (isJsonObject(tool.inputSchema)) optional.inputSchema = tool.inputSchema
  return {
    name: tool.operation,
    description: destructive
      ? `${tool.description} Destructive: it runs only with its confirmation field set to true; call it only when the person asked for exactly this.`
      : tool.description,
    annotations: { readOnlyHint: tool.readOnly, untrustedContentHint: true, consequentialHint: !tool.readOnly || destructive },
    ...optional,
    execute: input =>
      // oxlint-disable-next-line effect-antislop/no-domain-effect-run -- `execute` is the WebMCP draft's own callback: the page must answer a Promise, so this is the browser boundary and the last place that can run the program
      Effect.runPromise(
        Option.match(toJson(input), {
          onNone: () => Effect.succeed(refusal('the input is not JSON')),
          onSome: json => {
            const call = kernelCallOf(tool.operation, json)
            return typeof call === 'string'
              ? Effect.succeed(refusal(call))
              : Effect.flatMap(nextCorrelation(call.operation), correlationId =>
                  options.kernel.invoke({ ...call, correlationId }).pipe(
                    Effect.map(value => answer(Option.getOrElse(toJson(value), () => null))),
                    Effect.catch(error => Effect.succeed(refusal(describeFailure(error)))),
                  ),
                )
          },
        }),
      ),
  }
}

export interface PageCall<Message, State = Schema.Json> {
  /** Sends the Messages as if the user had acted, and settles once the page has applied them. */
  readonly dispatch: (messages: ReadonlyArray<Message>) => Effect.Effect<void>
  /** What the page shows now: `page.state`, and the answer of every page action. The page owns this shape. */
  readonly state: () => State
  /**
   * Runs a typed command through the page's controller -- decoded input, authority, the frame's precondition, one
   * revision -- and fails with the refusal's message and hint. Absent when the page has no controller: the action's own
   * Messages then run directly.
   */
  readonly command?: (options: { readonly id: string; readonly input: Schema.Json }) => Effect.Effect<void, string>
}

/**
 * One page action as the WebMCP tool `page.<name>`; its answer is the page state after the action. An action that is a
 * typed command (`command`) runs through the page's controller, so a call an agent makes is the call a person's click
 * makes: the same input Schema, the same precondition and the same revision, and a refusal that names its recovery.
 */
const pageTool = <Message>(options: {
  readonly action: PageAction<Message>
  readonly page: PageCall<Message>
  /** The command id the action declares, when it declares one: the call goes through `page.command`. */
  readonly command?: string
}): ModelContextTool => {
  const action = options.action
  const name = `${pageToolPrefix}${action.name}`
  const run = options.page.command
  return {
    name,
    title: action.title,
    description: action.description,
    inputSchema: Option.getOrElse(
      toJsonObject(SchemaRepresentation.toJsonSchemaDocument(SchemaRepresentation.toRepresentation(Schema.toCodecJson(action.input).ast)).schema),
      () => ({ type: 'object' }),
    ),
    annotations: { readOnlyHint: action.readOnly ?? false, consequentialHint: action.destructive ?? false },
    execute: input =>
      // oxlint-disable-next-line effect-antislop/no-domain-effect-run -- `execute` is the WebMCP draft's own callback: the page must answer a Promise, so this is the browser boundary and the last place that can run the program
      Effect.runPromise(
        Effect.gen(function* () {
          const command = options.command
          if (command !== undefined && run !== undefined) {
            const json = Option.getOrUndefined(toJson(input))
            if (json === undefined) return refusal(`${name}: the input is not JSON`)
            return yield* run({ id: command, input: json }).pipe(
              Effect.map(() => answer(options.page.state())),
              Effect.catch(error => Effect.succeed(refusal(`${name}: ${oneLine(error)}`))),
            )
          }
          const messages = action.messages(input)
          if (typeof messages === 'string') return refusal(`${name}: ${oneLine(messages)}`)
          yield* options.page.dispatch(messages)

          return answer(Option.getOrElse(toJson(options.page.state()), () => null))
        }),
      ),
  }
}

const toJsonObject = Schema.decodeUnknownOption(JsonObject)

/** `page.state`: what the page shows, read-only. */
const stateTool = <State>(state: () => State): ModelContextTool => ({
  name: `${pageToolPrefix}state`,
  title: 'What the page shows',
  description:
    'The web UI as the person sees it now: connection, the panels of the layout (groups, tabs, the focused one), the thread the chrome acts on, and which overlays are open. Read-only; every page.* action answers with it too.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true },
  execute: () => Promise.resolve(answer(Option.getOrElse(toJson(state()), () => null))),
})

/** The page tool `notre sync status` calls: every read the tab's connection holds (`TransportClient.inspect`). */
export const syncStatusTool = `${pageToolPrefix}syncStatus`

/** `page.syncStatus`: the tab's sync state from its own memory, read-only and with no call of its own. */
const syncTool = <Snapshot>(inspect: Effect.Effect<Snapshot>): ModelContextTool => ({
  name: syncStatusTool,
  title: 'Sync status',
  description:
    'Every read this tab holds by its canonical key (operation and input): subscribers, requests open on the wire, kernel generation, revision, bytes over the last minute and the last write or invalidate that dropped it. Read from the tab’s memory; read-only.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true },
  // One line rather than `answer`'s indented text: a page holds up to a few hundred keys, and a tab answer stops at 64 kB.
  // oxlint-disable-next-line effect-antislop/no-domain-effect-run -- `execute` is the WebMCP draft's own callback: the page must answer a Promise
  execute: () => Effect.runPromise(Effect.map(inspect, snapshot => ({ ...answer(snapshot), content: [{ type: 'text', text: JSON.stringify(snapshot) }] }))),
})

/**
 * The registered set, kept in step with what the page should offer: a tool whose definition changed is registered
 * again, one that disappeared is unregistered, the rest stay. Each registration has its own `AbortController`, the
 * draft's way to unregister.
 */
const makeRegistry = (modelContext: ModelContext) => {
  const registered = new Map<string, { readonly controller: AbortController; readonly fingerprint: string }>()
  const fingerprintOf = (tool: ModelContextTool) => JSON.stringify([tool.title, tool.description, tool.inputSchema, tool.annotations])
  const sync = (tools: ReadonlyArray<ModelContextTool>) =>
    Effect.gen(function* () {
      const wanted = new Map(tools.filter(tool => validName(tool.name)).map(tool => [tool.name, tool]))
      for (const [name, entry] of registered) {
        const next = wanted.get(name)
        if (next !== undefined && fingerprintOf(next) === entry.fingerprint) continue
        entry.controller.abort()
        registered.delete(name)
      }
      const fresh = [...wanted.values()].filter(tool => !registered.has(tool.name))
      yield* Effect.forEach(
        fresh,
        tool => {
          const controller = new AbortController()
          registered.set(tool.name, { controller, fingerprint: fingerprintOf(tool) })
          // A refused registration (a name another script took) leaves that tool out instead of failing the rest.
          const diagnostic = {
            ...tool,
            execute: () => Promise.resolve(refusal('WebMCP cannot authenticate a native callback. Pair this tab and call it through notre page.')),
          }
          return Effect.tryPromise(() => Promise.resolve(modelContext.registerTool(diagnostic, { signal: controller.signal }))).pipe(
            Effect.catch(() => Effect.sync(() => registered.delete(tool.name))),
          )
        },
        { concurrency: 16, discard: true },
      )

      return [...registered.keys()]
    })
  const clear = Effect.sync(() => {
    for (const entry of registered.values()) entry.controller.abort()
    registered.clear()
  })
  return { sync, clear }
}

/** The bridge's entry points, for the page glue (`web/page-agent.ts`) and its tests. */
export const WebMcpBridge = { findModelContext, describeFailure, operationTool, pageTool, stateTool, syncTool, makeRegistry, answer, refusal }
