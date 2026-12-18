import type { McpGatewayServer } from '@notrecode/agent-runtime-contracts/protocol'
import { Host, type HostShape } from '@notrecode/host'
import { Context, Effect } from 'effect'

/**
 * The MCP server each local CLI turn is handed (t3code's MCP gateway): absent by default, so a runtime nobody configured
 * passes its CLI nothing; the built-in registry provides it from the installation home.
 */
export const McpGateway = Context.Reference<McpGatewayServer | undefined>('@notrecode/agent-runtimes/McpGateway', { defaultValue: () => undefined })

/**
 * Where a plain chat's CLI runs (a thread started with no folder, `threads.create { folder: "none" }`): one private,
 * empty directory per thread under this root, so the CLI and its own tools never work in the server's own folder, and a
 * resumed session finds the same directory. Unset (a test, a distribution that wires no home), such a turn is refused
 * as before, with the way to pick a folder. Like the gateway, the built-in registry provides it from the installation home.
 */
export const PlainChatRoot = Context.Reference<string | undefined>('@notrecode/agent-runtimes/PlainChatRoot', { defaultValue: () => undefined })

/**
 * The tools a CLI turn sees listed; every other exposed tool stays one `tools.search` away. Claude Code puts each listed
 * name in its cached prefix: all 783 cost ~11k tokens per request (prompt-cache study 2026-12-18). These are the most
 * called across 16k agent calls (the top 40 carried 73% of them), less the owner-only administration.
 */
const gatewayCore = [
  'agents.send',
  'agents.read',
  'agents.mail',
  'agents.list',
  'agents.ofThread',
  'agent.delegate',
  'agent.steer',
  'agent.interrupt',
  'agent.children',
  'wake.me',
  'messages.list',
  'messages.send',
  'threads.get',
  'threads.search',
  'threads.list',
  'threads.create',
  'runs.list',
  'runs.get',
  'runs.inspect',
  'runs.timeline',
  'traces.list',
  'traces.get',
  'landing.queue',
  'landing.enqueue',
  'landing.history',
  'browser.navigate',
  'browser.snapshot',
  'browser.screenshot',
  'browser.click',
  'browser.status',
  'browser.close',
  'page.tools',
  'page.call',
  'runtime.info',
  'server.clients',
  'accounts.list',
  'config.get',
  'config.search',
  'triggers.create',
  'usage.thread',
]

/** How the gateway a CLI turn is handed is built. */
export class McpGatewayServers {
  /**
   * `notre mcp serve` against `home`, serving what a native agent's default catalog holds: the exposed operations and every
   * configured server's `mcp.<server>.<tool>`, without the server and approval administration. It runs the CLI this
   * process was started as (`host`: the compiled binary, or `node <entry>` from sources or the bundle), never the `notre`
   * first on PATH, which can be another build with other operations.
   */
  static for(options: { readonly home: string; readonly host: Pick<HostShape, 'execPath' | 'script'> }): McpGatewayServer {
    const serve = [
      'mcp',
      'serve',
      '--expose',
      'mcp.*',
      '--exclude',
      'mcp.servers.*',
      '--exclude',
      'mcp.approvals.*',
      ...gatewayCore.flatMap(id => ['--core', id]),
    ]
    const entry = options.host.script
    return {
      name: 'notrecode',
      command: options.host.execPath,
      args: entry === undefined || !/\.(?:[cm]?[jt]s)$/u.test(entry) ? serve : [entry, ...serve],
      env: { NOTRECODE_HOME: options.home },
    }
  }

  /** `for` the CLI this process runs as. */
  static of(home: string): Effect.Effect<McpGatewayServer> {
    return Effect.map(Host, host => McpGatewayServers.for({ home, host }))
  }

  /**
   * The gateway one turn hands its CLI: its calls run in the turn's thread (`notre mcp serve` reads `NOTRE_THREAD_ID`), under
   * that thread's approval mode and settings, and name the run, as a native turn's shell commands do. A turn whose CLI
   * outlives it (a warm session) passes no run: the gateway then stays the same from one turn to the next.
   */
  static forTurn(gateway: McpGatewayServer, turn: { readonly threadId: string; readonly runId?: string }): McpGatewayServer {
    const env = { ...gateway.env, NOTRE_THREAD_ID: turn.threadId }
    return { ...gateway, env: turn.runId === undefined ? env : { ...env, NOTRE_RUN_ID: turn.runId } }
  }
}
