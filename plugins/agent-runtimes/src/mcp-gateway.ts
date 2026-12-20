import type { McpGatewayServer } from '@notrecode/agent-runtime-contracts/protocol'
import { Host, type HostShape } from '@notrecode/host'
import { Context, Effect, type FileSystem, Option, Schema } from 'effect'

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

const gatewayExposed = ['mcp.*']
const gatewayExcluded = ['mcp.servers.*', 'mcp.approvals.*']

/** The header the serve's `/mcp` reads a forwarded caller's claim from (`forwardedCallerHeader` in `@notrecode/mcp`). */
const forwardedCallerHeader = 'x-notrecode-forwarded-caller'

const decodeServed = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ url: Schema.String })))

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
    /** Where a launch trusts that hook on its own (`McpGatewayServer.shellHookTrust`); every Codex home by default. */
    readonly shellHookTrust?: 'allHomes' | 'notrecodeHomes'
    /** Hand a CLI that speaks Streamable HTTP the serve's own `/mcp` (`McpGatewayServer.overHttp`). */
    readonly overHttp?: boolean
  }): McpGatewayServer {
    const serve = [
      'mcp',
      'serve',
      ...gatewayExposed.flatMap(id => ['--expose', id]),
      ...gatewayExcluded.flatMap(id => ['--exclude', id]),
      ...gatewayCore.flatMap(id => ['--core', id]),
    ]
    const entry = options.host.script
    const notre = entry === undefined || !/\.(?:[cm]?[jt]s)$/u.test(entry) ? [options.host.execPath] : [options.host.execPath, entry]
    const server = {
      name: 'notrecode',
      command: options.host.execPath,
      args: [...notre.slice(1), ...serve],
      env: { NOTRECODE_HOME: options.home },
      ...(options.overHttp === true ? { overHttp: true } : {}),
    }
    if (options.shellHook !== true) return server
    // The same line for every turn of this installation: Codex trusts a hook by the hash of its command, so a thread or run
    // id in it would ask for trust again on each turn. The guard is installation-wide and needs neither.
    const script = shellHookScript({ home: options.home, fallback: [...notre, 'agent-runtimes', 'shell-hook'] })
    const shellHook = `/bin/sh -c ${shellQuote(script)}`
    return options.shellHookTrust === 'notrecodeHomes' ? { ...server, shellHook, shellHookTrust: options.shellHookTrust } : { ...server, shellHook }
  }

  /** `for` the CLI this process runs as. */
  static of(
    home: string,
    options: { readonly shellHook?: boolean; readonly shellHookTrust?: 'allHomes' | 'notrecodeHomes'; readonly overHttp?: boolean } = {},
  ): Effect.Effect<McpGatewayServer> {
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

  /**
   * An `overHttp` gateway pointed at the serve `served` (`<home>/servers/served.json`) records, on loopback: the CLI
   * then posts to it itself, with the headers the stdio forwarder would send (`plugins/mcp/src/forward.ts`), instead of
   * spawning `notre mcp serve` per session. The token is read when the CLI connects, so it never reaches the CLI's argv.
   * Unchanged (stdio) when the gateway is not `overHttp` or no address can be read.
   */
  static reach(
    gateway: McpGatewayServer,
    turn: { readonly served: string | undefined; readonly project: string; readonly threadId: string },
  ): McpGatewayServer {
    if (gateway.overHttp !== true || turn.served === undefined) return gateway
    const served = decodeServed(turn.served)
    if (Option.isNone(served)) return gateway
    const url = new URL(served.value.url)
    if (url.hostname === '0.0.0.0' || url.hostname === '[::]') url.hostname = '127.0.0.1'
    const claim = encodeURIComponent(
      JSON.stringify({ scope: { project: turn.project, thread: turn.threadId }, include: gatewayExposed, exclude: gatewayExcluded, core: gatewayCore }),
    )
    const headersHelper = [
      // `notre serve` writes the token with no trailing newline: `read` then fails at end of file with `t` already set.
      `read -r t < ${shellQuote(`${gateway.env.NOTRECODE_HOME}/secrets/SERVER_OWNER`)} || [ -n "$t" ] || exit 1`,
      `printf '{"authorization":"Bearer %s","${forwardedCallerHeader}":"%s"}\\n' "$t" ${shellQuote(claim)}`,
    ].join('\n')
    return { ...gateway, http: { url: `${url.origin}/mcp`, headersHelper: `/bin/sh -c ${shellQuote(headersHelper)}` } }
  }

  /** `reach` with the serve record this gateway's home holds, read now. */
  static reachFrom(
    fileSystem: FileSystem.FileSystem,
    gateway: McpGatewayServer,
    turn: { readonly project: string; readonly threadId: string },
  ): Effect.Effect<McpGatewayServer> {
    if (gateway.overHttp !== true) return Effect.succeed(gateway)
    return Effect.all({
      served: fileSystem.readFileString(`${gateway.env.NOTRECODE_HOME}/servers/served.json`).pipe(Effect.option),
      project: fileSystem.realPath(turn.project).pipe(Effect.orElseSucceed(() => turn.project)),
    }).pipe(
      Effect.map(read => McpGatewayServers.reach(gateway, { served: Option.getOrUndefined(read.served), project: read.project, threadId: turn.threadId })),
    )
  }
}
