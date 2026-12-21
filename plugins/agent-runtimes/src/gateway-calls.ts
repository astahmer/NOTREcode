import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { Option, Schema } from 'effect'

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const decodeRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

/**
 * The operation a CLI's name for a NOTREcode gateway tool stands for: `mcp__notrecode__print3d_slice` (Claude Code, which
 * turns the dots into `_`), `notrecode/print3d.slice` (Codex, Copilot) or `notrecode_print3d.slice` (OpenCode). Operation ids
 * hold no `_`, so the dots come back unambiguously; a configured server's `mcp.<server>.<tool>` may hold one, so a
 * mangled one stays as the CLI named it.
 */
const operationOf = (gateway: string, tool: string): string | undefined => {
  const prefix = [`mcp__${gateway}__`, `${gateway}/`, `${gateway}_`].find(each => tool.startsWith(each))
  if (prefix === undefined) return undefined
  const rest = tool.slice(prefix.length)
  if (rest === '') return undefined
  if (rest.includes('.')) return rest
  return rest.startsWith('mcp_') ? undefined : rest.replaceAll('_', '.')
}

/**
 * The operation's own answer in a gateway result: NOTREcode's MCP server sends it as `structuredContent` and as its JSON in
 * the first text block, and each CLI wraps those its own way (`{ text }`, `{ content: [...] }`, Codex's `{ result }`).
 */
const answerOf = (output: Schema.Json): Option.Option<Schema.Json> =>
  Option.flatMap(decodeRecord(output), record => {
    const structured = record['structuredContent'] ?? record['structured_content']
    if (structured !== undefined && structured !== null) return Option.some(structured)
    const text = record['text']
    if (typeof text === 'string') return decodeJson(text)
    const content = record['content']
    if (Array.isArray(content)) return Option.flatMap(Option.fromUndefinedOr(content[0]), answerOf)
    const result = record['result']
    return result === undefined || result === null ? Option.none() : answerOf(result)
  })

/**
 * A turn's tool events as the thread keeps them: a call through NOTREcode's own MCP gateway is recorded under the
 * operation it ran, with that operation's answer, so the transcript draws it as the operation's plugin declares (its
 * tool row, its card) on every surface, as it does for the native agent. Other calls pass unchanged. One per turn: it
 * remembers which calls went through the gateway until their results arrive.
 */
export const gatewayCalls = (gateway: string | undefined) => {
  const viaGateway = new Set<string>()
  return (event: ExternalEvent): ExternalEvent => {
    if (gateway === undefined) return event
    if (event._tag === 'ToolCall') {
      const operation = operationOf(gateway, event.tool)
      if (operation === undefined) return event
      viaGateway.add(event.callId)
      return { ...event, tool: operation }
    }
    if (event._tag === 'ToolResult' && viaGateway.has(event.callId)) {
      viaGateway.delete(event.callId)
      if (event.isError) return event
      return Option.match(answerOf(event.output), { onNone: () => event, onSome: output => ({ ...event, output }) })
    }
    return event
  }
}
