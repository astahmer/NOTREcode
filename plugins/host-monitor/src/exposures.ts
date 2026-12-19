/**
 * What the host dashboard's operations offer each channel, as data: the exposure entries the runtime built-in turns into
 * a contribution when the mcp built-in is active, so this package never imports mcp or the CLI.
 */

/** One exposure entry: a tool every channel gets, or an internal seam no agent is offered. */
export type HostMonitorExposureEntry =
  | {
      readonly _tag: 'Tool'
      readonly operation: string
      readonly title: string
      readonly readOnly: boolean
      readonly destructive?: boolean
      readonly cli: { readonly path: ReadonlyArray<string>; readonly positional?: ReadonlyArray<string> }
      readonly render: { readonly _tag: 'Text'; readonly lines: ReadonlyArray<unknown> }
    }
  | { readonly _tag: 'Internal'; readonly operation: string; readonly reason: string }

/**
 * `notre host metrics`: the machine in five lines, then what notrecode causes, one line per owner. `notre host targets`: the
 * machines it can read instead (`--host`). `notre host processes`: a top-like table. `notre host kill <pid> --confirm`: one
 * process notrecode owns.
 */
export const hostMonitorExposureEntries = [
  {
    _tag: 'Tool',
    operation: 'host.metrics',
    title: 'Host metrics',
    readOnly: true,
    cli: { path: ['host', 'metrics'] },
    render: {
      _tag: 'Text',
      lines: [
        '{host.name} · {host.platform} · {host.cores} cores',
        '[[cpu     {cpuPercent|fixed:1}%]]',
        '[[load    {load.one} {load.five} {load.fifteen}]]',
        '[[memory  {memory.usedBytes|bytes} of {memory.totalBytes|bytes}]]',
        '[[disk    {disk.availableBytes|bytes} free of {disk.totalBytes|bytes} ({disk.path})]]',
        '[[network ↓ {network.receivedPerSecond|bytes}/s ↑ {network.sentPerSecond|bytes}/s]]',
        {
          each: 'notrecode',
          lines: ['{owner.kind|pad:12}{cpuPercent|fixed:1|pad:8}{memoryBytes|bytes|pad:10}{owner.label}[[ · {owner.thread}]]'],
          empty: 'NOTREcode runs nothing else here',
        },
        { each: 'unavailable', lines: ['{probe}: {reason} — {hint}'] },
        'next: notre host processes --scope notrecode',
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'host.processes',
    title: 'Host processes',
    readOnly: true,
    cli: { path: ['host', 'processes'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'processes',
          lines: ['{pid|pad:8}{cpuPercent|fixed:1|pad:8}{memoryBytes|bytes|pad:10}{name}[[  ({owner.kind}: {owner.label})]]'],
          empty: 'no process matched',
        },
        '{matched} matched',
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'host.targets',
    title: 'Machines the Host panel can read',
    readOnly: true,
    cli: { path: ['host', 'targets'] },
    render: {
      _tag: 'Text',
      lines: [{ each: 'targets', lines: ['{_tag|pad:8}{name}[[  {host}]][[  {id}]]'] }, 'next: notre host metrics --host <host> or --worker <id>'],
    },
  },
  {
    _tag: 'Tool',
    operation: 'host.kill',
    title: 'End a notrecode process',
    readOnly: false,
    destructive: true,
    cli: { path: ['host', 'kill'], positional: ['pid'] },
    render: { _tag: 'Text', lines: ['ended {name} ({pid}), started by {owner.label}'] },
  },
  {
    _tag: 'Tool',
    operation: 'host.limits',
    title: 'Processes over their spawn limits',
    readOnly: true,
    cli: { path: ['host', 'limits'] },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'limits', lines: ['{command|pad:16} max {max}  running {running}'], empty: 'no per-command spawn limits configured (processes plugin limits)' },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'host.endSurplus',
    title: 'End surplus processes over a spawn limit',
    readOnly: false,
    destructive: true,
    cli: { path: ['host', 'end-surplus'] },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'ended', lines: ['ended {name} ({pid})'] },
        { each: 'skipped', lines: ['skipped {name} ({pid}): {reason}'] },
      ],
    },
  },
  { _tag: 'Internal', operation: 'host.status', reason: 'the status bar items’ push feed; host.metrics is the same reading as a tool on every channel' },
  { _tag: 'Internal', operation: 'peers.host.metrics', reason: 'peer seam: a paired installation answers host.metrics for its own machine' },
  { _tag: 'Internal', operation: 'peers.host.processes', reason: 'peer seam: a paired installation answers host.processes for its own machine' },
  // The runtime composition seam the dashboard attributes a claude or codex process to its thread with: each agent
  // runtime adds its own row, and nobody is offered it as a tool.
  { _tag: 'Internal', operation: 'harness.processes', reason: 'composition seam: each agent runtime contributes the harness CLIs it runs; no tool' },
] as const satisfies ReadonlyArray<HostMonitorExposureEntry>
