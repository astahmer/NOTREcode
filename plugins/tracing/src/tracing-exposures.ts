import type { Exposure } from '@notrecode/runtime-contracts/exposure'

const runArgument = { field: 'runId', env: 'NOTRE_RUN_ID' }

/** The harness catalog's tracing rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'traces.list',
    cli: { capabilities: [] },
    render: {
      _tag: 'Table',
      rows: 'traces',
      columns: [
        { label: 'STARTED', value: '{startedAt|time}' },
        { label: 'MS', value: '{durationMs|fixed:1}' },
        { label: 'SPANS', value: '{spans}' },
        { label: 'ERR', value: '{errors|unless:0}' },
        { label: 'ROOT', value: '{name}' },
        { label: 'RUN', value: '{runId|default:-}' },
        { label: 'PID', value: '{pid|default:-}' },
        { label: 'TRACE', value: '{traceId}' },
      ],
      empty: 'no stored traces; turn tracing on with `notre plugins enable tracing`, then run something.',
      after: [{ status: '[[{@count|unless:0} trace(s); open one with `notre traces get <trace>`]]' }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'traces.get',
    cli: { capabilities: [], positional: ['traceId'] },
    render: {
      _tag: 'Text',
      lines: [
        'trace {traceId} · {name} · {durationMs|fixed:1} ms · {spans} span(s)[[ · {errors|unless:0} failed]][[ · run {runId}]][[ · plan {planIdentity}]][[ · pid {pid}]]',
        { each: 'tree', lines: ['{offsetMs|fixed:1|padStart:9} {durationMs|fixed:1|padStart:9} ms  {indent}{name}{status|map:error= ✗,*=}'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'traces.stops',
    cli: {},
    render: {
      _tag: 'Table',
      rows: 'stops',
      columns: [
        { label: 'BEGAN', value: '{at|time}' },
        { label: 'MS', value: '{ms}' },
        { label: 'LOAD', value: '{load|fixed:1|default:-}' },
        { label: 'WORK MS', value: '{work|first|pick:ms|default:-}' },
        { label: 'LONGEST WORK', value: '{work|first|pick:name|default:no name}[[ · from {work|first|pick:caller}]]' },
      ],
      empty: 'no stop of the server in this window',
      after: [
        {
          when: '{work|count|unless:0}',
          lines: ['', 'what held the server', { each: 'work', lines: ['  {totalMs|padStart:9} ms  {stops} stop(s)  {name}[[ · from {caller}]]'] }],
        },
        {
          status: '[[{count|unless:0} stop(s), {totalMs} ms together, longest {longestMs} ms, {msPerMinute} ms of each minute; {unnamedMs} ms without a name]]',
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'analytics.operations',
    cli: {},
    render: {
      _tag: 'Table',
      rows: 'operations',
      columns: [
        { label: 'OPERATION', value: '{operationId}' },
        { label: 'CALLS', value: '{calls}' },
        { label: 'FAIL', value: '{failures|unless:0}' },
        { label: 'RATE', value: '{failureRate|fixed:3}' },
        { label: 'P95 MS', value: '{p95Ms|fixed:1|default:-}' },
        { label: 'MAX MS', value: '{maxMs|fixed:1|default:-}' },
        { label: 'TOTAL MS', value: '{totalMs|fixed:0|default:-}' },
        { label: 'TOP CALLER', value: '{topCallers|first|pick:caller|default:-}[[ via {topCallers|first|pick:via}]]' },
      ],
      empty: 'no stored spans; turn tracing on with `notre plugins enable tracing`, then run something.',
      after: [
        {
          when: '{slowest|count|unless:0}',
          lines: [
            '',
            'slowest calls',
            { each: 'slowest', lines: ['  {durationMs|fixed:0|padStart:9} ms  {operationId}  {caller}[[ via {via}]]  {startedAt|time}[[  thread {thread}]]'] },
          ],
        },
        { status: '[[{@count|unless:0} operation(s) totalled; --last 24h, --sort failures|time|slowest, --operation, --plugin and --limit change the rows]]' },
        { status: '[[{idleCount|unless:0} declared operation(s) never called in the window; --idle lists them]]' },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'analytics.skills',
    cli: {},
    render: {
      _tag: 'Table',
      rows: 'skills',
      columns: [
        { label: 'SKILL', value: '{skill}' },
        { label: 'LOADS', value: '{loads}' },
        { label: 'BY AGENTS', value: '{byAgents}' },
        { label: 'LAST', value: '{lastLoadedAt|ago|default:-}' },
      ],
      empty: 'no skill load recorded in this window; loads are counted while the tracing plugin is on.',
    },
  },

  {
    _tag: 'Tool',
    operation: 'analytics.repeats',
    // The counts are in the memory of the process that made the calls: a command's own process has none.
    cli: { server: {} },
    render: {
      _tag: 'Table',
      rows: 'repeats',
      columns: [
        { label: 'OPERATION', value: '{operationId}' },
        { label: 'CALLS', value: '{calls}' },
        { label: 'SAME 1S', value: '{within1s|pick:calls}' },
        { label: 'SAME 10S', value: '{within10s|pick:calls}' },
        { label: 'SAME 60S', value: '{within60s|pick:calls}' },
        { label: 'MS', value: '{within60s|pick:ms|fixed:0}' },
        { label: 'BYTES', value: '{within60s|pick:bytes}' },
        { label: 'CALLER', value: '{caller}[[ via {via}]]' },
      ],
      empty: 'no repeated read counted.',
      after: [
        // A command that found no server answers from its own short life: the count of reads and the start say so.
        '[[{counting|yes:counted} {compared} read(s) since {since|time}, in the memory of the running `notre serve`; with none running, a command counts only itself]]',
        '[[{counting|no:not counting}: turn it on with `notre config set tracing.repeats true`]]',
        { status: '[[{forgotten|unless:0} earlier answer(s) dropped early]][[ {uncompared|unless:0} call(s) could not be compared]]' },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'analytics.statements',
    // Counted in the process that answers: this command's own statements are not what it asks about.
    cli: { server: {} },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'statements',
          lines: [
            '{totalMs|fixed:1} ms · {calls} calls · {rows} rows · slowest {maxMs|fixed:1} ms[[ · by {topCallers|first|pick:caller}]][[ · reads all of {scans|join}]]',
            '  {statement|brief:200}',
          ],
          empty: 'no such statement counted.',
        },
        '[[{countedSince|no:nothing is counted: turn the tracing plugin on (`notre plugins enable tracing`) and ask again.}]]',
        {
          when: '{different|unless:0}',
          lines: ['', { status: '{different} different statement(s) counted; --sort calls|rows|slowest, --contains, --operation and --limit change the rows' }],
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'runs.inspect',
    cli: { capabilities: [], positional: [runArgument] },
    render: {
      _tag: 'Text',
      lines: [
        'run {run.runId} · {run.kind} · {run.state}[[: {run.reason}]][[ · {duration}]][[ · thread {run.threadId}]][[ · plan {run.planIdentity}]]',
        '',
        'timeline',
        {
          each: 'timeline',
          empty: '  (no journal entries)',
          lines: ['  {offset|padStart:8}  {kind|pad:12} {name}  {status}[[ · {duration}]][[ · {attempts|unless:1} attempts]][[  {detail}]]'],
        },
        '',
        'spans',
        {
          each: 'traces',
          empty: '  (no stored traces: enable the tracing plugin before the run)',
          lines: [{ each: 'tree', lines: ['  {offsetMs|fixed:1|padStart:9} {durationMs|fixed:1|padStart:9} ms  {indent}{name}{status|map:error= ✗,*=}'] }],
        },
        '',
        'decisions',
        {
          each: 'decisions',
          empty: '  (no guard verdicts recorded)',
          lines: ['  {at|time}  {verdict._tag|pad:6} {contribution} on {operationId}[[: {verdict.reason}]][[ (approved by {approvedBy})]]'],
        },
        '',
        'usage',
        {
          each: 'usage',
          empty: '  (no usage recorded in the run thread)',
          lines: ['  {key|default:-}  {calls} call(s)  in {inputTokens} out {outputTokens}  {costMicros|dollars}'],
        },
        { each: 'missing', lines: [{ status: 'not joined: {.}' }] },
      ],
    },
  },
]
