import { Effect } from 'effect'
import { setupLoops } from './rules/setup-loops.ts'
import type { TreeVerdict } from './verdict.ts'

/**
 * The endless loops that stay in a replaced plugin generation, by file: how many, and why each must outlive the swap or
 * never doubles. Everything else a setup repeats goes through `repeatWhileCurrent`.
 */
const stayingLoops: ReadonlyMap<string, readonly [count: number, reason: string]> = new Map([
  ['plugins/agent-loop/src/queue.ts', [1, 'renews the claim of one send, and ends with that send']],
  ['plugins/agent-runtimes/src/cli-ledger.ts', [1, 'writes what this generation queued: its running turns still record their processes']],
  ['plugins/agent-runtimes/src/keeper/line-log.ts', [1, 'runs in the keeper, another process with no plugin generations']],
  ['plugins/agent-runtimes/src/keeper/opencode-bridge.ts', [1, 'hears the events of one running CLI, and ends with it']],
  ['plugins/agent-runtimes/src/keeper/tool-groups.ts', [1, 'runs in the keeper, another process with no plugin generations']],
  ['plugins/agent-runtimes/src/plugin.ts', [1, 'follows up the turns this generation still runs, which end after the swap']],
  ['plugins/ai-accounts/src/other-servers.ts', [1, 'compares the accounts while a page watches them, and ends with the last page']],
  ['plugins/artifacts/src/upload-parts.ts', [1, 'frees the uploads this generation holds in memory']],
  ['plugins/chat-bridge/src/plugin.ts', [1, 'ends with the `chatBridge.serve` call that runs it']],
  ['plugins/chat-discord/src/gateway.ts', [1, 'the heartbeat of one connection, and ends with it']],
  ['plugins/chat-slack/src/adapter.ts', [2, 'read and answer one connection, and end with it']],
  ['plugins/code-intel/src/lsp/servers.ts', [1, 'stops the idle language servers this generation started']],
  ['plugins/decisions/src/decisions-sql.ts', [1, 'writes the decisions this generation queued']],
  ['plugins/delegation/src/shared-subagents.ts', [1, 'reads the subagents of the pages this generation still serves, and ends with the last page']],
  ['plugins/fleet/src/coordinator.ts', [1, 'watches the lease of one connected worker, and ends with its session']],
  ['plugins/fleet/src/worker.ts', [5, 'run in the worker process, for one connection']],
  ['plugins/keep-awake/src/sleep-resume.ts', [1, 'tells the running turns of this generation that the machine slept']],
  ['plugins/mcp/src/client.ts', [1, 'reads the notifications of the clients this generation opened']],
  ['plugins/processes/src/supervisor/daemon.ts', [1, 'runs in the supervisor, another process with no plugin generations']],
  ['plugins/relay/src/client.ts', [2, 'read and write one connection, and end with it']],
  ['plugins/relay/src/host.ts', [7, 'serve the relay link, its devices and its direct listeners, and end with the `relay.serve` call that runs them']],
  ['plugins/relay/src/peer.ts', [1, 'closes the idle connections this generation pooled']],
  ['plugins/relay/src/plugin.ts', [1, 'ends with the `relay.serve` call that runs it']],
  ['plugins/relay/src/relay-app.ts', [2, 'run in the relay, for one connection']],
  ['plugins/runs/src/runs-plugin.ts', [1, 'says this generation still takes the runs short commands leave, which stays true until it closes']],
  ['plugins/server-clients/src/plugin.ts', [1, 'writes the connections this generation saw']],
  ['plugins/skill-bench/src/live.ts', [1, 'says the board of one match again while it is played, and ends with that match']],
  ['plugins/team/src/revoke.ts', [1, 'checks the grant of one open stream, and ends with it']],
  ['plugins/tracing/src/otlp.ts', [1, 'exports the spans this generation queued']],
  ['plugins/tracing/src/trace-store.ts', [1, 'stores the spans this generation queued']],
])

const verdictFile = 'tooling/tree-rules/setup-loop-verdict.ts'

/** What the counted loops and the list disagree on, both ways. */
export const judgeSetupLoops = (found: ReadonlyMap<string, number>, staying: ReadonlyMap<string, readonly [number, string]> = stayingLoops) => [
  ...[...found].flatMap(([file, count]) => {
    const listed = staying.get(file)?.[0] ?? 0
    return count <= listed
      ? []
      : [
          {
            file,
            message: `${file} has ${count} endless loop(s), ${listed} listed: repeat with repeatWhileCurrent (@notrecode/kernel/repeat-while-current), so a replaced generation stops, or list the file in ${verdictFile} with why it must go on`,
          },
        ]
  }),
  ...[...staying].flatMap(([file, [listed]]) => {
    const count = found.get(file) ?? 0
    return count >= listed ? [] : [{ file: verdictFile, message: `stale entry: ${file} lists ${listed} endless loop(s) and has ${count}; lower or delete it` }]
  }),
]

export const setupLoopVerdict: TreeVerdict = {
  id: setupLoops.id,
  title: 'an endless loop of a plugin ends when a newer generation takes over, or says why it goes on',
  judge: ({ tree }) => Effect.sync(() => judgeSetupLoops(tree.factsOf(setupLoops))),
}
