import type { WireError } from '@notrecode/kernel/errors'
import type { ClientError, TransportClient } from '@notrecode/transport/client'
import { Context, Effect, Layer, Match, Option, Schema } from 'effect'
import { McpProtocol, McpSchema, McpServer } from 'effect/ai'
import type { AssistTool } from './contracts.ts'
import type { AssistSessionRecord } from './sessions.ts'

/**
 * `notre assist mcp <session>`: the host's granted operations as an MCP server on stdin/stdout, so the helper's own agent
 * (notrecode, Claude Code, Codex, anything that speaks MCP) can use the tools of the machine being helped.
 *
 * The list is exactly the delivery's: the bridge never reads the helper's own registry, so a tool the host did not grant
 * is not listed and cannot be called. Every call goes over the session's device credentials with `invokeById`, and the
 * host's answer is the answer: a refusal (revoked device, an operation outside the scope, the host's `n`) reaches the MCP
 * client as `isError: true` with the host's own reason.
 */

const text = (value: string) => McpSchema.TextContent.make({ type: 'text', text: value })

const described = (error: WireError | ClientError): string => {
  return Match.value(error).pipe(
    Match.tags({
      OperationDenied: error => `${error.operationId} was denied by ${error.by}: ${error.reason}`,
      ApprovalRequired: error => `${error.operationId} needs the host's approval (${error.reason}); the host answers on its own terminal`,
      InvalidInput: error => `${error.operationId} was refused by the host: ${error.message}`,
      OperationFailed: error => `${error.operationId} failed on the host: ${JSON.stringify(error.error)}`,
      PlanDrift: () => 'the host changed while this call was pinned; call the tool again',
      Unauthenticated: error => `the host refused this session: ${error.reason}. The session ended or was revoked; run \`notre assist\` again for a new one`,
      Disconnected: () => 'the connection to the host dropped; call the tool again',
      ProtocolError: error => `the host answered the wrong protocol: ${error.message}`,
    }),
    Match.orElse(error => `${error._tag}: ${'message' in error ? error.message : 'the host refused the call'}`),
  )
}

const StructuredOutput = Schema.Record(Schema.String, Schema.Json)

const toolResult = (output: Schema.Json) =>
  Option.match(Schema.decodeUnknownOption(StructuredOutput)(output), {
    onNone: () => new McpSchema.CallToolResult({ content: [text(JSON.stringify(output, null, 2))] }),
    onSome: structured => new McpSchema.CallToolResult({ content: [text(JSON.stringify(output, null, 2))], structuredContent: structured }),
  })

const errorResult = (error: WireError | ClientError) =>
  new McpSchema.CallToolResult({ content: [text(described(error))], structuredContent: { error: { tag: error._tag } }, isError: true })

/** One `tools/call` on the host, as the MCP client sees it: the output, or the host's refusal as an error result. */
const callTool = (options: { readonly client: TransportClient; readonly tool: AssistTool }, payload: Schema.Json | undefined) =>
  Effect.gen(function* () {
    const input = Option.getOrElse(Schema.decodeUnknownOption(Schema.Json)(payload ?? {}), () => Schema.decodeUnknownSync(Schema.Json)({}))
    const answer = yield* Effect.result(options.client.invokeById(options.tool.operation, input))

    if (answer._tag === 'Failure') return errorResult(answer.failure)
    return toolResult(Option.getOrElse(Schema.decodeUnknownOption(Schema.Json)(answer.success), () => Schema.decodeUnknownSync(Schema.Json)({})))
  }).pipe(Effect.withSpan('assist mcp tool call', { attributes: { operation: options.tool.operation } }))

/**
 * MCP wants an object schema, and an operation whose input is a union (a path or a URL) has no `type: "object"` one. Such
 * a tool is still served with no declared properties: the host validates every call against its own contract, so the
 * permissive listing never widens what the call may do.
 */
const inputSchemaOf = (schema: Schema.Json): McpSchema.ToolJson =>
  Option.getOrElse(Schema.decodeUnknownOption(McpSchema.ToolJson)(schema), (): McpSchema.ToolJson => ({ type: 'object', properties: {} }))

const mcpTool = (tool: AssistTool) => {
  const annotations = McpSchema.ToolAnnotations.make({ readOnlyHint: tool.readOnly, destructiveHint: tool.destructive })
  const base = { name: tool.operation, description: tool.description, inputSchema: inputSchemaOf(tool.inputSchema), annotations }
  return new McpSchema.Tool(tool.title === undefined ? base : { ...base, title: tool.title })
}

const serverInfo = {
  name: 'notre-assist',
  version: '0.1.0',
  instructions:
    "The operations the host of this help session granted. Reads run on the host and are logged there; every change asks the host first. The list is the host's grant, never more.",
}

/** The stdio MCP server for one session: its tools are the delivery's, each call runs on the NOTREcode server. */
export const assistMcpLayer = (options: { readonly record: AssistSessionRecord; readonly client: TransportClient }) =>
  McpServer.layerStdio({
    ...serverInfo,
    instructions: `${serverInfo.instructions} This session is ${options.record.sessionId} (${options.record.scope}, ${options.record.minutes} min).`,
    protocols: [McpProtocol.v2025_11_25],
    registrations: Layer.effectDiscard(
      Effect.gen(function* () {
        const server = yield* McpServer.McpServer
        for (const tool of options.record.tools) {
          yield* server.addTool({
            tool: mcpTool(tool),
            annotations: Context.empty(),
            handle: payload => callTool({ client: options.client, tool }, payload),
          })
        }
      }),
    ),
  })
