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

/** One word for `sh`: bare when it is plainly safe, single-quoted otherwise. */
const shellQuote = (word: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/u.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`)

/**
 * The launched session's Bash hook as `/bin/sh` and curl, since a CLI boot per hook event cost ~0.45 s: it posts the owner
 * token (`secret:SERVER_OWNER`, the file `notre serve` mints) and the hook's stdin to the home's running serve
 * (`http-mount.ts`), and runs `fallback` (the CLI hook, which boots) only when no serve answers. A Pre whose claim holds a
 * spawn slot leaves a marker named by its tool call id; a Post without one has nothing to give back and posts nothing.
 * Only an unescaped `"hook_event_name":"Post` counts as a Post: the same text inside a command arrives escaped.
 */
const shellHookScript = (options: { readonly home: string; readonly fallback: ReadonlyArray<string> }) => {
  const mark = '{ mkdir -p "$m" && : > "$m/$id"; find "$m" -type f -mmin +30 -delete; } >/dev/null 2>&1'
  return [
    `h=${shellQuote(options.home)}`,
    'm="$h/servers/shell-hook"',
    'in=$(cat)',
    'post=',
    'case $in in *"\\"hook_event_name\\":\\"Post"*) post=1;; esac',
    'id=${in#*"\\"tool_use_id\\":\\""}',
    '[ "$id" = "$in" ] && id=',
    'id=${id%%"\\""*}',
    'case $id in *[!A-Za-z0-9_-]*) id=;; esac',
    'if [ -n "$post" ] && [ -n "$id" ]; then [ -e "$m/$id" ] || exit 0; rm -f "$m/$id"; fi',
    'j=; t=',
    '{ read -r j < "$h/servers/served.json"; read -r t < "$h/secrets/SERVER_OWNER"; } 2>/dev/null',
    'u=${j#*"\\"url\\":\\""}',
    'u=${u%%"\\""*}',
    'if [ -n "$j" ] && [ -n "$t" ]; then',
    'out=$(printf "%s\\n%s" "$t" "$in" | curl -s --max-time 5 --data-binary @- -w "%{http_code}" "$u/agent-runtimes/shell-hook")',
    'code=${out#"${out%???}"}',
    'body=${out%???}',
    'if [ "$code" = 200 ]; then [ -n "$body" ] && printf "%s\\n" "$body"; exit 0; fi',
    `if [ "$code" = 201 ]; then [ -n "$id" ] && ${mark}; exit 0; fi`,
    'fi',
    `[ -z "$post" ] && [ -n "$id" ] && ${mark}`,
    `printf "%s" "$in" | NOTRECODE_HOME="$h" ${options.fallback.map(shellQuote).join(' ')}`,
  ].join('\n')
}

/** How the gateway a CLI turn is handed is built. */
export class McpGatewayServers {
  /**
   * `notre mcp serve` against `home`, serving what a native agent's default catalog holds: the exposed operations and every
   * configured server's `mcp.<server>.<tool>`, without the server and approval administration. It runs the CLI this
   * process was started as (`host`: the compiled binary, or `node <entry>` from sources or the bundle), never the `notre`
   * first on PATH, which can be another build with other operations.
   */
  static for(options: {
    readonly home: string
    readonly host: Pick<HostShape, 'execPath' | 'script'>
    /** Also hand the CLI's own shell tool the `shell.guard` hook (`McpGatewayServer.shellHook`). */
    readonly shellHook?: boolean
  }): McpGatewayServer {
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
    const notre = entry === undefined || !/\.(?:[cm]?[jt]s)$/u.test(entry) ? [options.host.execPath] : [options.host.execPath, entry]
    const server = { name: 'notrecode', command: options.host.execPath, args: [...notre.slice(1), ...serve], env: { NOTRECODE_HOME: options.home } }
    if (options.shellHook !== true) return server
    // The same line for every turn of this installation: Codex trusts a hook by the hash of its command, so a thread or run
    // id in it would ask for trust again on each turn. The guard is installation-wide and needs neither.
    const script = shellHookScript({ home: options.home, fallback: [...notre, 'agent-runtimes', 'shell-hook'] })
    return { ...server, shellHook: `/bin/sh -c ${shellQuote(script)}` }
  }

  /** `for` the CLI this process runs as. */
  static of(home: string, options: { readonly shellHook?: boolean } = {}): Effect.Effect<McpGatewayServer> {
    return Effect.map(Host, host => McpGatewayServers.for({ home, host, ...options }))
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
