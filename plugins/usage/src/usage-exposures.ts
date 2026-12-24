import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** A thread id argument that falls back to the thread of the agent turn the command runs in. */
const threadArgument = (field: string) => ({ field, env: 'NOTRE_THREAD_ID' })

/** The harness catalog's usage rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'usage.report',
    render: {
      _tag: 'Table',
      rows: 'groups',
      columns: [
        { label: 'GROUP', value: '{key|default:(none)}' },
        { label: 'CALLS', value: '{calls}' },
        { label: 'IN', value: '{inputTokens}' },
        { label: 'OUT', value: '{outputTokens}' },
        { label: 'CACHED', value: '{cachedTokens}' },
        { label: 'COST', value: '{costMicros|dollars}' },
        { label: 'EST', value: '{estimatedCalls|unless:0}' },
      ],
      empty: 'no usage recorded yet; a model call records it (for example `notre chat new "hi"`).',
      after: [{ status: '[[{@count|unless:0} group(s)]]' }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'usage.dashboard',
    render: {
      _tag: 'Table',
      rows: 'rows',
      columns: [
        { label: 'GROUP', value: '{key|default:(none)}' },
        { label: 'REQUESTS', value: '{requests}' },
        { label: 'FAILED', value: '{failures|unless:0}' },
        { label: 'THREADS', value: '{threads}' },
        { label: 'IN', value: '{inputTokens}' },
        { label: 'CACHED', value: '{cachedTokens}' },
        { label: 'OUT', value: '{outputTokens}' },
        { label: 'COST', value: '{costMicros|dollars}' },
      ],
      empty: 'no model call in this window; a model call records one (for example `notre chat new "hi"`).',
      after: [
        {
          status:
            '{totals.requests} request(s) · {totals.costMicros|dollars}; the previous window: {previous.requests} request(s) · {previous.costMicros|dollars}',
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'usage.quotaRises',
    render: {
      _tag: 'Table',
      rows: 'rises',
      columns: [
        { label: 'WINDOW', value: '{label}' },
        { label: 'FROM', value: '{from|time}' },
        { label: 'TO', value: '{to|time}' },
        { label: 'USED', value: '{fromPercent}% → {toPercent}%' },
        { label: 'REQUESTS', value: '{requests}' },
        { label: 'TOKENS', value: '{tokens}' },
      ],
      empty: 'no quota window rose in this window.',
    },
  },

  {
    _tag: 'Tool',
    operation: 'usage.requests',
    render: {
      _tag: 'Table',
      rows: 'requests',
      columns: [
        { label: 'AT', value: '{at|time}' },
        { label: 'MODEL', value: '{model}' },
        { label: 'PURPOSE', value: '{purpose|default:other}' },
        { label: 'IN', value: '{inputTokens}' },
        { label: 'CACHED', value: '{cachedTokens}' },
        { label: 'OUT', value: '{outputTokens}' },
        { label: 'COST', value: '{costMicros|dollars}' },
        { label: 'MS', value: '{durationMs|default:-}' },
        { label: 'TTFT', value: '{ttftMs|default:-}' },
        { label: 'OUTCOME', value: '{outcome}[[ {reason}]]' },
      ],
      empty: 'no model call matches; a model call records one (for example `notre chat new "hi"`).',
      after: [{ status: '{total} call(s): {outcomes.succeeded} succeeded, {outcomes.failed} failed, {outcomes.aborted} aborted' }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'usage.thread',
    cli: { capabilities: [], positional: [threadArgument('threadId')] },
    render: {
      _tag: 'Text',
      lines: [
        '[[{turns} turn(s) · ]]{steps} step(s) · {tokens} tok[[ · cache hit {cacheHit}%]] · {costMicros|dollars}[[ · {tokensPerSecond} tok/s]]',
        { status: 'uncached input {uncachedInputTokens} · cached input {cachedInputTokens} · cache write {cacheWriteTokens} · output {outputTokens}' },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'usage.threadTiming',
    cli: { capabilities: [], positional: [threadArgument('threadId')] },
    render: {
      _tag: 'Text',
      lines: ['LLM {llmMs|default:?} ms · tools {toolMs|default:?} ms · TTFT {ttftMs|default:?} ms · {tokensPerSecond|default:?} tok/s'],
    },
  },

  {
    _tag: 'Tool',
    operation: 'usage.threadRoutes',
    cli: { capabilities: [], positional: [threadArgument('threadId')] },
    render: {
      _tag: 'Table',
      rows: 'routes',
      columns: [
        { label: 'ACCOUNT', value: '{account|default:-}' },
        { label: 'MODEL', value: '{model}' },
        { label: 'EFFORT', value: '{effort|default:-}' },
        { label: 'TURNS', value: '{turns|default:-}' },
        { label: 'CALLS', value: '{calls}' },
        { label: 'FIRST', value: '{firstAt|time}' },
        { label: 'LAST', value: '{lastAt|time}' },
      ],
      empty: 'no recorded calls for this thread yet; send it a message first.',
    },
  },

  {
    _tag: 'Tool',
    operation: 'usage.import',
    render: {
      _tag: 'Text',
      lines: [
        '[[{dryRun|map:true=dry run · }}]]imported {imported} call(s) from {source}, {skipped} already there · {costMicros|dollars}',
        'from {from|default:-} to {to|default:-} · {total} call(s) with tokens, {excluded} without · {path}',
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'usage.archive',
    render: {
      _tag: 'Text',
      lines: [
        '[[{dryRun|map:true=dry run · }}]]{rows} call(s) on {olderThanDays}+ day old UTC days → {rollupRows} rollup row(s) · {deleted} deleted · {directory}',
        { each: 'days', lines: ['{day}  {rows} call(s) → {rollupRows} row(s)'], empty: 'nothing to archive.' },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'usage.restore',
    render: { _tag: 'Text', lines: ['{month}: restored {restored} of {rows} call(s) from {segments} segment(s)'] },
  },

  { _tag: 'Internal', operation: 'usage.record', reason: 'model adapters record each call; usage.report is the exposed read' },
]
