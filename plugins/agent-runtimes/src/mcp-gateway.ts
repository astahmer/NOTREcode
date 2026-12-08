import type { McpGatewayServer } from '@maocode/agent-runtime-contracts'
import { Host, type HostShape } from '@maocode/host'
import { Context, Effect } from 'effect'

/**
 * The MCP server each local CLI turn is handed (t3code's MCP gateway): absent by default, so a runtime nobody configured
 * passes its CLI nothing; the built-in registry provides it from the installation home.
 */
export const McpGateway = Context.Reference<McpGatewayServer | undefined>('@maocode/agent-runtimes/McpGateway', { defaultValue: () => undefined })

/**
 * Where a plain chat's CLI runs (a thread started with no folder, `threads.create { folder: "none" }`): one private,
 * empty directory per thread under this root, so the CLI and its own tools never work in the server's own folder, and a
 * resumed session finds the same directory. Unset (a test, a distribution that wires no home), such a turn is refused
 * as before, with the way to pick a folder. Like the gateway, the built-in registry provides it from the installation home.
 */
export const PlainChatRoot = Context.Reference<string | undefined>('@maocode/agent-runtimes/PlainChatRoot', { defaultValue: () => undefined })

/** How the gateway a CLI turn is handed is built. */
export class McpGatewayServers {
  /**
   * `mao mcp serve` against `home`, serving what a native agent's default catalog holds: the exposed operations and every
   * configured server's `mcp.<server>.<tool>`, without the server and approval administration. It runs the CLI this
   * process was started as (`host`: the compiled binary, or `node <entry>` from sources or the bundle), never the `mao`
   * first on PATH, which can be another build with other operations.
   */
  static for(options: { readonly home: string; readonly host: Pick<HostShape, 'execPath' | 'script'> }): McpGatewayServer {
    const serve = ['mcp', 'serve', '--expose', 'mcp.*', '--exclude', 'mcp.servers.*', '--exclude', 'mcp.approvals.*']
    const entry = options.host.script
    return {
      name: 'maocode',
      command: options.host.execPath,
      args: entry === undefined || !/\.(?:[cm]?[jt]s)$/u.test(entry) ? serve : [entry, ...serve],
      env: { MAOCODE_HOME: options.home },
    }
  }

  /** `for` the CLI this process runs as. */
  static of(home: string): Effect.Effect<McpGatewayServer> {
    return Effect.map(Host, host => McpGatewayServers.for({ home, host }))
  }

  /**
   * The gateway one turn hands its CLI: its calls run in the turn's thread (`mao mcp serve` reads `MAO_THREAD_ID`), under
   * that thread's approval mode and settings, and name the run, as a native turn's shell commands do.
   */
  static forTurn(gateway: McpGatewayServer, turn: { readonly threadId: string; readonly runId: string }): McpGatewayServer {
    return { ...gateway, env: { ...gateway.env, MAO_THREAD_ID: turn.threadId, MAO_RUN_ID: turn.runId } }
  }
}
