import { Host, ParsedCommand } from '@notrecode/host'
import { type Duration, Effect, Option, Queue, Schedule, Schema, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

/**
 * The process groups of the tools a warm session's CLI runs. Claude Code starts each command in a group of its own, so
 * one outlives a CLI that was killed: the resumed CLI then worked beside it, on the same files. The keeper looks at them
 * while the CLI lives (afterwards nothing says whose they were) and ends what is left when the CLI ends by itself or is
 * killed (a Force stop).
 *
 * It looks once shortly after a tool may have started or ended, and before it kills the CLI, never on a timer: a tool
 * started less than `settle` before something else killed the CLI is missed.
 */

/** How long a tool gets to start its processes, or to end them, before the look that notes them. */
const settle = '1 second'
/** Two looks at one process may read its start a second apart: Linux derives it from the uptime. */
const startSlackMs = 2_000

export interface ProcessRow {
  readonly pid: number
  readonly ppid: number
  readonly pgid: number
  readonly startedAt: number
}

/** Which processes a listing holds, and which of them are the CLI's tools. */
export class ToolProcesses {
  /** The rows of `ps -A -o pid=,ppid=,pgid=,lstart=`. */
  static readonly parse = (text: string): ReadonlyArray<ProcessRow> =>
    text.split('\n').flatMap(line => {
      const [, pid, ppid, pgid, started] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/u.exec(line) ?? []
      const startedAt = Date.parse(started ?? '')
      return Number.isNaN(startedAt) ? [] : [{ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), startedAt }]
    })

  /** Every process of the groups, other than the CLI's own, that hold a descendant of the CLI. */
  static readonly of = (rows: ReadonlyArray<ProcessRow>, cli: number): ReadonlyArray<ProcessRow> => {
    const children = Map.groupBy(rows, row => row.ppid)
    const groups = new Set<number>()
    const seen = new Set([cli])
    const left = [cli]
    for (let parent = left.pop(); parent !== undefined; parent = left.pop())
      for (const child of children.get(parent) ?? []) {
        if (seen.has(child.pid)) continue
        seen.add(child.pid)
        left.push(child.pid)
        if (child.pgid !== cli) groups.add(child.pgid)
      }
    return rows.filter(row => groups.has(row.pgid))
  }

  /** The noted groups that still hold a process noted in them: a pid used again by another process does not count. */
  static readonly groupsLeft = (noted: ReadonlyArray<ProcessRow>, rows: ReadonlyArray<ProcessRow>): ReadonlyArray<number> => {
    const now = new Map(rows.map(row => [row.pid, row]))
    const left = noted.filter(row => {
      const current = now.get(row.pid)
      return current !== undefined && current.pgid === row.pgid && Math.abs(current.startedAt - row.startedAt) <= startSlackMs
    })

    return [...new Set(left.map(row => row.pgid))]
  }
}

const Block = Schema.Struct({ type: Schema.String, id: Schema.optionalKey(Schema.String), tool_use_id: Schema.optionalKey(Schema.String) })
const decodeLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ type: Schema.Literals(['assistant', 'user']), message: Schema.Struct({ content: Schema.Array(Block) }) })),
)

export const makeToolGroups = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const host = yield* Host
  const signals = yield* Queue.sliding<void>(1)
  const open = new Set<string>()
  let noted: ReadonlyArray<ProcessRow> = []

  const processes = Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ParsedCommand.make('ps', ['-A', '-o', 'pid=,ppid=,pgid=,lstart='], {
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'ignore',
        }),
      )
      const [text] = yield* Effect.all([child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode], { concurrency: 'unbounded' })

      return ToolProcesses.parse(text)
    }),
  ).pipe(Effect.timeout('5 seconds'), Effect.option)

  /** Asks each group to end, then ends it after `grace`; done once all are gone. */
  const stop = (pids: ReadonlyArray<number>, grace: Duration.Duration) =>
    Effect.forEach(
      pids,
      pid =>
        Effect.gen(function* () {
          if (!(yield* host.isGroupAlive(pid))) return
          yield* host.signalGroup({ pid, signal: 'SIGTERM' })
          const gone = yield* host
            .isGroupAlive(pid)
            .pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: alive => alive }), Effect.timeoutOption(grace))
          if (Option.isNone(gone)) yield* host.signalGroup({ pid, signal: 'SIGKILL' })
        }).pipe(Effect.ignore),
      { concurrency: 'unbounded', discard: true },
    )

  const groups = () => [...new Set(noted.map(row => row.pgid))]
  /** Notes the groups the CLI's commands run in now. */
  const look = (cli: number) =>
    Effect.gen(function* () {
      const rows = yield* processes
      // Without the CLI among them its tools have no parent left to be found by: what was noted before stands.
      if (Option.isSome(rows) && rows.value.some(row => row.pid === cli)) noted = ToolProcesses.of(rows.value, cli)
    })

  return {
    groups,
    /** A line the CLI printed: a tool call, or the results that end some. */
    printed: (line: string) => {
      if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) return
      const blocks = Option.match(decodeLine(line), { onNone: () => [], onSome: each => each.message.content })
      for (const block of blocks) {
        if (block.type === 'tool_use' && block.id !== undefined) open.add(block.id)
        if (block.type === 'tool_result' && block.tool_use_id !== undefined) open.delete(block.tool_use_id)
      }
      if (blocks.some(block => block.type === 'tool_use' || block.type === 'tool_result')) Queue.offerUnsafe(signals, undefined)
    },
    /** What a server wrote to the CLI: an answer lets a tool that waited for it start. */
    written: (text: string) => {
      if (open.size > 0 && text.includes('"control_response"')) Queue.offerUnsafe(signals, undefined)
    },
    /** Notes the tools' groups after each signal, while the CLI lives; `onChange` when they are others than before. */
    follow: (options: { readonly cli: number; readonly onChange: Effect.Effect<void> }) =>
      Effect.gen(function* () {
        yield* Queue.take(signals)
        yield* Effect.sleep(settle)
        if (open.size === 0 && noted.length === 0) return
        const before = groups().join()
        yield* look(options.cli)
        if (groups().join() !== before) yield* options.onChange
      }).pipe(Effect.forever),
    /**
     * The look just before the CLI is killed: a command started a moment ago is in no earlier one. A machine too loaded to
     * answer within a second does not hold the kill back.
     */
    lookBeforeKill: (cli: number) => Effect.ignore(Effect.timeoutOption(look(cli), '1 second')),
    /** The CLI ended by itself or was killed: ends what is left of its own group and of its tools' groups, and waits until it is gone. */
    end: (options: { readonly cli: number; readonly grace: Duration.Duration }) =>
      Effect.gen(function* () {
        const rows = noted.length === 0 ? Option.none<ReadonlyArray<ProcessRow>>() : yield* processes
        const left = [options.cli, ...Option.match(rows, { onNone: () => [], onSome: each => ToolProcesses.groupsLeft(noted, each) })]
        yield* stop(left, options.grace)
      }),
    /** Ends the commands a living CLI runs now, each in a group of its own, and leaves the CLI. */
    stopTools: (options: { readonly cli: number; readonly grace: Duration.Duration }) =>
      Effect.gen(function* () {
        const rows = Option.getOrElse(yield* processes, () => [])
        yield* stop([...new Set(ToolProcesses.of(rows, options.cli).map(row => row.pgid))], options.grace)
      }),
  }
})
