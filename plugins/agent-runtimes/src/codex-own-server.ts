import type { McpGatewayServer } from '@notrecode/agent-runtime-contracts/protocol'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { Option, Schema } from 'effect'

/** `config/read` with its layers: of each file and flag Codex read, only the names of its MCP servers. */
const Layers = Schema.Struct({
  layers: Schema.Array(
    Schema.Struct({
      config: Schema.Struct({ mcp_servers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)) }),
    }),
  ),
})
const decodeLayers = Schema.decodeUnknownOption(Layers)

/** A call Codex ended without asking its server: no result, and Codex's own reason. */
const NotSent = Schema.Struct({ result: Schema.Null, error: Schema.Struct({ message: Schema.String }) })
const decodeNotSent = Schema.decodeUnknownOption(NotSent)
/** Codex's words for a call whose question was declined (`mcp_tool_call.rs`, codex 0.179.0). */
const declined = /user rejected MCP tool call/iu

/** Codex writes every other character of a server's name as `_` in the names of its tools. */
const inToolNames = (name: string) => name.replaceAll(/[^A-Za-z0-9_]/gu, '_')

/**
 * NOTREcode's own MCP server in a Codex thread that asks a person. Codex merges two entries of one name field by field,
 * wherever they are written, so the entry goes in under a name no other settings use, whole, when the thread opens. Only
 * that entry runs without Codex's own question: NOTREcode decides about each of its calls itself, on its own card.
 */
export class CodexOwnServer {
  /** The names other settings give an MCP server; none when this Codex does not say. */
  static readonly namesIn = (reply: Schema.Json): Option.Option<ReadonlySet<string>> =>
    Option.map(decodeLayers(reply), ({ layers }) => new Set(layers.flatMap(layer => Object.keys(layer.config.mcp_servers ?? {})).map(inToolNames)))

  /** A settings entry can appear and disappear between reads. Never give it a predictable name to merge with. */
  static readonly openingName = (wanted: string, taken: ReadonlySet<string>) =>
    CodexOwnServer.freeName(`${wanted}_${globalThis.crypto.randomUUID().replaceAll('-', '').slice(0, 24)}`, taken)

  /** Avoid even normalized aliases of names in the layers Codex reported. */
  static readonly freeName = (wanted: string, taken: ReadonlySet<string>) => {
    const free = (name: string) => !taken.has(inToolNames(name))
    let count = 1
    let name = wanted
    while (!free(name)) {
      count += 1
      name = `${wanted}_${count}`
    }

    return name
  }

  /** The `config` a thread opens with. `trusted` leaves the question about each call to NOTREcode. */
  static readonly config = (gateway: McpGatewayServer, options: { readonly name: string; readonly trusted: boolean }) => {
    const prefix = `mcp_servers.${options.name}`

    return {
      [`${prefix}.command`]: gateway.command,
      [`${prefix}.args`]: [...gateway.args],
      [`${prefix}.env`]: { ...gateway.env },
      ...(options.trusted ? { [`${prefix}.default_tools_approval_mode`]: 'approve' } : {}),
    }
  }

  /**
   * The rows of a turn's calls, NOTREcode's own under the name every CLI's have (`wanted`) whatever it is called in this
   * thread, and those of another server that has that name kept apart from them.
   */
  static readonly rows = (wanted: string, name: string) => {
    const own = new Set<string>()

    return (event: ExternalEvent): ExternalEvent => {
      if (event._tag === 'ToolCall' && event.tool.startsWith(`${name}/`)) {
        own.add(event.callId)
        return { ...event, tool: `${wanted}/${event.tool.slice(name.length + 1)}` }
      }
      if (event._tag === 'ToolCall' && event.tool.startsWith(`${wanted}/`))
        return { ...event, tool: `${wanted} in Codex's settings/${event.tool.slice(wanted.length + 1)}` }
      if (event._tag !== 'ToolResult' || !event.isError || !own.has(event.callId)) return event

      return Option.match(
        Option.filter(decodeNotSent(event.output), ({ error }) => declined.test(error.message)),
        { onNone: () => event, onSome: () => ({ ...event, output: { result: null, error: { message: CodexOwnServer.refused } } }) },
      )
    }
  }

  /** What a call says when Codex asked about it all the same: it asks with an empty form, which nothing here can show. */
  static readonly refused =
    'Codex asked for its own approval of this NOTREcode tool, which NOTREcode cannot show, so the call was refused and nothing was done. This Codex version may not let NOTREcode ask instead: update it (`npm i -g @openai/codex@latest`) and run the turn again.'
}
