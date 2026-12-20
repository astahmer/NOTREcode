// What one Bash hook event of a launched Claude Code or Codex session costs: the hook `McpGatewayServers.for` hands the
// CLI (`/bin/sh` and curl against the home's running serve) against the CLI hook it falls back to
// (`notre agent-runtimes shell-hook`, a Node boot). Each sample spawns the hook as the CLI does, `/bin/sh -c <hook>`, feeds it
// one PreToolUse or PostToolUse stdin for `echo hi`, and times spawn → exit.
//
// Run against a scratch serve, never the live one: `NOTRECODE_HOME=<scratch> notre serve --port 0`, then
//   node verification/bench/shell-hook/main.ts --home <scratch> [--runs 20] [--warmup 2] [--json]
//
// This is a bench, not a test: it never asserts on time, and the numbers are the machine's (see the README).
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Effect, Layer, Path, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Host, layerNode } from '@notrecode/host'
import { McpGatewayServers } from '../../../plugins/agent-runtimes/src/mcp-gateway.ts'

interface Options {
  readonly home: string
  readonly runs: number
  readonly warmup: number
  readonly json: boolean
}

const parse = (args: ReadonlyArray<string>): Options | undefined => {
  const at = (flag: string) => {
    const index = args.indexOf(flag)
    return index === -1 ? undefined : args[index + 1]
  }
  const count = (flag: string, fallback: number, minimum: number) => {
    const parsed = Number(at(flag))
    return Number.isInteger(parsed) && parsed >= minimum ? parsed : fallback
  }
  const home = at('--home')
  return home === undefined ? undefined : { home, runs: count('--runs', 20, 1), warmup: count('--warmup', 2, 0), json: args.includes('--json') }
}

const percentile = (sorted: ReadonlyArray<number>, fraction: number) => sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)] ?? 0

const summarise = (samples: ReadonlyArray<number>) => {
  const sorted = [...samples].sort((left, right) => left - right)
  const round = (value: number) => Math.round(value * 10) / 10
  return {
    count: sorted.length,
    median: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    min: round(sorted[0] ?? 0),
    max: round(sorted.at(-1) ?? 0),
  }
}

const stdinOf = (event: 'PreToolUse' | 'PostToolUse', run: number) =>
  new TextEncoder().encode(
    JSON.stringify({ session_id: 'bench', hook_event_name: event, tool_name: 'Bash', tool_use_id: `bench-${String(run)}`, tool_input: { command: 'echo hi' } }),
  )

const program = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const options = parse(yield* stdio.args)
  if (options === undefined) return yield* Effect.die('usage: node verification/bench/shell-hook/main.ts --home <scratch home with a running serve>')
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const entry = path.resolve(import.meta.dirname, '../../../apps/cli/src/main.ts')
  const host = { execPath: (yield* Host).execPath, script: entry }
  const script = McpGatewayServers.for({ home: options.home, host, shellHook: true }).shellHook ?? ''
  const cli = `NOTRECODE_HOME='${options.home}' '${host.execPath}' '${entry}' agent-runtimes shell-hook`

  const sample = (hook: string, event: 'PreToolUse' | 'PostToolUse', run: number) =>
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeNanos
      yield* spawner.string(ChildProcess.make('/bin/sh', ['-c', hook], { stdin: { stream: Stream.make(stdinOf(event, run)), endOnDone: true } }))

      return Number((yield* Clock.currentTimeNanos) - started) / 1e6
    })
  const measure = (hook: string, event: 'PreToolUse' | 'PostToolUse') =>
    Effect.gen(function* () {
      for (let run = 0; run < options.warmup; run += 1) yield* sample(hook, event, run)
      const samples: Array<number> = []
      for (let run = 0; run < options.runs; run += 1) samples.push(yield* sample(hook, event, run))

      return summarise(samples)
    })

  const rows = {
    'shell script, Pre': yield* measure(script, 'PreToolUse'),
    'shell script, Post (no slot held)': yield* measure(script, 'PostToolUse'),
    'CLI hook, Pre': yield* measure(cli, 'PreToolUse'),
    'CLI hook, Post': yield* measure(cli, 'PostToolUse'),
  }
  if (options.json) return yield* Stream.make(`${JSON.stringify(rows)}\n`).pipe(Stream.encodeText, Stream.run(stdio.stdout()))
  const lines = Object.entries(rows).map(
    ([name, row]) =>
      `${name.padEnd(36)} median ${String(row.median).padStart(6)} ms  p95 ${String(row.p95).padStart(6)} ms  min ${String(row.min).padStart(6)} ms  max ${String(row.max).padStart(6)} ms`,
  )
  return yield* Stream.make(`${lines.join('\n')}\n`).pipe(Stream.encodeText, Stream.run(stdio.stdout()))
})

NodeRuntime.runMain(program.pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, layerNode))))
