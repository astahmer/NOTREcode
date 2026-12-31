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
      /** `people` pins this to the palette's everyday list: a person reads who is using their machine, not an agent. */
      readonly audience?: 'people' | 'agents'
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
    title: 'Machine metrics',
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
    title: 'Machine processes',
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
    title: 'Machines the panel can read',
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
    title: 'Stop a NOTREcode process',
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
    operation: 'host.queue',
    title: 'Heavy runs on this machine',
    readOnly: true,
    // A person decides what their machine runs; an agent reads the queue through the run's own line, never this table.
    audience: 'people',
    cli: { path: ['host', 'queue'] },
    render: {
      _tag: 'Text',
      lines: [
        '[[machine {machine.cores} cores · {machine.limit} slot(s) · {machine.outcome}]]',
        {
          each: 'slots',
          lines: ['holding  {pid|pad:7}{since|pad:14}{command}', '         {workspace}'],
          empty: 'nothing heavy runs here; a system run, a web build or a whole typecheck would take a slot',
        },
        { each: 'waiting', lines: ['waiting  {pid|pad:7}{since|pad:14}{command}', '         {workspace}'], empty: 'nobody waits' },
        'next: run a queued command again to keep its place, or on the fleet: node --run test:remote',
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'host.endSurplus',
    title: 'Stop surplus processes over a spawn limit',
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
  {
    _tag: 'Internal',
    operation: 'host.watch',
    reason: 'the open Machine panel’s push feed; host.metrics, host.processes and host.limits are the same reading as tools',
  },
  {
    _tag: 'Internal',
    operation: 'peers.host.metrics',
    reason: 'seam for another installation: a paired installation answers host.metrics for its own machine',
  },
  {
    _tag: 'Internal',
    operation: 'peers.host.processes',
    reason: 'seam for another installation: a paired installation answers host.processes for its own machine',
  },
  { _tag: 'Internal', operation: 'host.programs', reason: 'read by tracing, which keeps the largest programs with each stop (traces.stops)' },
  // The runtime composition seam the dashboard attributes a claude or codex process to its thread with: each agent
  // runtime adds its own row, and nobody is offered it as a tool.
  { _tag: 'Internal', operation: 'harness.processes', reason: 'composition seam: each agent CLI plugin adds the agent CLIs it runs; no tool' },
] as const satisfies ReadonlyArray<HostMonitorExposureEntry>
