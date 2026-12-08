import type { Exposure } from './contracts.ts'

/**
 * Every built-in operation, classified: offered as a tool (an agent tool, an MCP tool, a generated `mao` command and a
 * web palette action from this one entry) or kept internal with the reason. Plugins that already mark their own
 * operations with `exposeTools` (backlog, budgets, delegation, plugin-manager, relay, reviews, envelopes, self-improve,
 * skills, triggers) are not repeated here except to add a `render`; entries merge by operation, later fields winning.
 *
 * `pnpm run audit` reads these entries: an operation that is neither a `Tool` nor an `Internal` here or in its plugin is
 * reported as unclassified. A `render` replaces a hand-written CLI renderer; `apps/cli/test/render-parity.test.ts`
 * holds the text the hand-written command printed.
 */
/** A thread id argument that falls back to the thread of the agent turn the command runs in. */
const threadArgument = (field: string) => ({ field, env: 'MAO_THREAD_ID' })

const runArgument = { field: 'runId', env: 'MAO_RUN_ID' }

/**
 * What `mao trust status` and `mao trust revoke` lead with: the state as a word a person reads (`statusLabel`'s roles —
 * ok, warning, error), the project, and where the trust comes from in the reader's words. A source is a schema value
 * (`nothing-to-load`), never what a reader should see.
 */
const trustStateLine =
  '{status|map:trusted=✓ trusted,untrusted=✗ untrusted,changed=! changed}  {project}[[ · {source|map:store=a stored grant,default=config trust.default,environment=MAOCODE_TRUST_ALL=1,nothing-to-load=nothing to load,none=no grant recorded}]]'

const processLine = '{name}\t{status}\t{pid|default:-}\t{updatedAt|time}\t{command}[[\t{note}]]'

/** What every `mao mcp …` read and `refresh` say when the installation holds no server: the one command that adds one. */
const mcpNoServers = 'no MCP servers; next: mao mcp add <name> -- <command>'

const backlogItemLine = 'b:{id}\t{status}\t{priority|unless:none|default:-}\t{claim.holder.id|default:-}\t{title}'

/** One tree node, indented by depth, with how it left its parent (`fork@3`, `delegation`, `handoff@12`). */
const treeLine =
  '{depth|map:0=,1=└ ,2=  └ ,3=    └ ,4=      └ ,*=        └ }{thread.id}  {thread.title}[[  ({parent.kind}[[@{parent.seq}]])]]  {messages} msg{thread.archivedAt|present:  archived}'

/** One message after the fork point: who wrote it, then its first text line (tool calls and results have none). */
const diffMessage = {
  each: 'parts',
  where: { field: '_tag', equals: 'Text' },
  take: 1,
  lines: ['  [{seq}] {author.id}: {text|firstLine|head:100}'],
  empty: '  [{seq}] {author.id}: (tool activity)',
}

export const harnessExposures: ReadonlyArray<Exposure> = [
  // `mao tools` itself: the default entry in `catalog.ts` marks it, this one gives it its command spelling and text. No
  // `capabilities`: the hand-written command booted every capability, so every exposed operation is listed.
  // `mao tools list` is the verb people reach for; both spellings are this one operation, so neither can drift.
  {
    _tag: 'Tool',
    operation: 'tools.list',
    cli: { path: ['tools'], aliases: [['tools', 'list']] },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'tools', lines: ['{operation}\t{readOnly|yes:read}{readOnly|no:write}\t{description}'] },
        { each: 'resources', lines: ['{uri}\tresource\t{description}'] },
        { when: '{tools|count|map:0=1,*=}', lines: ['no tools are exposed; plugins mark them with exposeTools, or pass --include <id|prefix.*>.'] },
      ],
    },
  },
  // Threads, runs, inbox and the runtime: what a person does from any client.
  {
    _tag: 'Tool',
    operation: 'threads.list',
    cli: { capabilities: [], flags: { includeArchived: 'all' } },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'threads',
          lines: ['{id}\t{updatedAt|time}\t{title}'],
          empty: 'no threads yet; create one with `mao threads new "<title>"`, and `mao threads list --all` shows the archived ones.',
        },
        { status: '[[more threads: mao threads list --cursor {next}]]' },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'threads.search',
    cli: { capabilities: [], positional: ['query'], flags: { includeArchived: 'all' } },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'hits',
          lines: ['{thread.id}\t{thread.title}\t{matches} match(es)\t{snippet}[[\tarchived {thread.archivedAt|time}]]'],
          empty: 'no thread matched.',
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'threads.rename',
    cli: { capabilities: [], positional: [threadArgument('thread'), 'title'] },
    render: { _tag: 'Text', lines: ['{id}\t{title}'] },
  },
  {
    _tag: 'Tool',
    operation: 'threads.setProject',
    cli: { capabilities: [], path: ['threads', 'set-project'], positional: [threadArgument('thread'), 'project'] },
    render: { _tag: 'Text', lines: ['{id}\t{project}'] },
  },
  {
    _tag: 'Tool',
    operation: 'threads.archive',
    cli: { capabilities: [], positional: [threadArgument('thread')] },
    render: { _tag: 'Text', lines: ['archived {id}[[ since {archivedAt|time}]]\t{title}'] },
  },
  {
    _tag: 'Tool',
    operation: 'threads.unarchive',
    cli: { capabilities: [], positional: [threadArgument('thread')] },
    render: { _tag: 'Text', lines: ['unarchived {id}\t{title}'] },
  },
  {
    _tag: 'Tool',
    operation: 'threads.purgeable',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'threads',
          lines: ['{thread.id}\t{thread.archivedAt|time}\t{messages} msg\t{thread.title}'],
          empty: 'nothing archived long enough; archive first with mao threads archive',
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'threads.purge',
    cli: { capabilities: [], positional: ['threads'] },
    render: { _tag: 'Text', lines: ['purged {purged|count}[[, skipped {skipped|count}]]'] },
  },
  {
    _tag: 'Tool',
    operation: 'threads.housekeeping',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'threads',
          lines: ['{thread.id}\tarchives {archivesAt|time}[[\tkept: {kept}]]\t{thread.title}', { each: 'holds', lines: ['  held by {by}: {reason} → {hint}'] }],
          empty: 'no thread has settled yet.',
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'threads.archiveHolds',
    cli: { capabilities: [], positional: [threadArgument('thread')] },
    render: {
      _tag: 'Text',
      lines: [{ each: 'holds', lines: ['{by}: {reason} → {hint}'], empty: 'nothing holds this thread; auto-archive may archive it once idle.' }],
    },
  },
  // The folders threads run in (`mao projects add ~/dev/app`, then `mao threads new --project ~/dev/app`).
  {
    _tag: 'Tool',
    operation: 'projects.list',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [{ each: 'projects', lines: ['{path}\t{threads} open\t{lastUsedAt|time}'], empty: 'no projects yet; next: mao projects add <dir>' }],
    },
  },
  {
    _tag: 'Tool',
    operation: 'projects.browse',
    cli: { capabilities: [], positional: ['path'] },
    render: {
      _tag: 'Text',
      lines: [
        '{directory}',
        { each: 'folders', lines: ['{name}/{repository|yes:\trepository}'], empty: 'no folders here; type another path.' },
        { status: '{truncated|yes:more folders match; type more of the name.}' },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'projects.add',
    cli: { capabilities: [], positional: ['path'] },
    render: { _tag: 'Text', lines: ['added {path}; next: mao threads new --project {path}'] },
  },
  {
    _tag: 'Tool',
    operation: 'projects.clone',
    cli: { capabilities: ['tools', 'workspace'], positional: ['source', 'destination'] },
    render: { _tag: 'Text', lines: ['cloned {url} into {project.path}; next: mao threads new --project {project.path}'] },
  },
  {
    _tag: 'Tool',
    operation: 'projects.cloneProgress',
    cli: { capabilities: ['tools', 'workspace'], positional: ['destination'] },
    render: { _tag: 'Text', lines: ['{progress|missing:no clone runs there}{progress.stage}[[ {progress.percent}%]]'] },
  },
  {
    _tag: 'Tool',
    operation: 'projects.remove',
    cli: { capabilities: [], positional: ['path'] },
    render: { _tag: 'Text', lines: ['{removed|yes:removed}{removed|no:not a project:} {path}'] },
  },
  {
    _tag: 'Tool',
    operation: 'projects.move',
    cli: { capabilities: [], positional: ['path'] },
    render: { _tag: 'Text', lines: ['moved {path}; the rail shows the new order'] },
  },
  // The export document is the artifact: pretty JSON in every mode (`mao threads export <id> > thread.json`).
  { _tag: 'Tool', operation: 'threads.export', cli: { capabilities: [], flags: { threadId: 'thread' }, positional: [threadArgument('threadId')] } },
  { _tag: 'Tool', operation: 'threads.import' },
  {
    _tag: 'Tool',
    operation: 'threads.fork',
    cli: { capabilities: [], flags: { threadId: 'thread' }, positional: [threadArgument('threadId'), 'atSeq'] },
    render: { _tag: 'Text', lines: ['{id}', '{title}'] },
  },
  {
    _tag: 'Tool',
    operation: 'threads.tree',
    cli: { capabilities: [], flags: { threadId: 'thread' }, positional: [threadArgument('threadId')] },
    render: {
      _tag: 'Text',
      lines: [{ each: 'nodes', lines: [treeLine] }, { status: '{truncated|yes:more threads belong to this tree; raise --limit.}' }],
    },
  },
  {
    _tag: 'Tool',
    operation: 'threads.model',
    cli: { capabilities: [], positional: [threadArgument('thread')] },
    render: {
      _tag: 'Text',
      lines: [
        '{thread}\t{current.model|default:no answer yet}[[ · {current.effort}]][[ · {current.provider}]]',
        '[[parent {parent.threadId} ({parent.kind}) on {parent.model.model} · {origin}]]',
        {
          each: 'changes',
          lines: ['{at|time}\t#{seq}\t{reason}\t[[{from.model} → ]]{to.model}[[ · {to.effort}]][[\tby {by}]][[\t{detail}]]'],
          empty: 'no model has answered on this thread yet.',
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'threads.replay',
    cli: { capabilities: [], positional: [threadArgument('thread')] },
    render: {
      _tag: 'Text',
      lines: [
        '{thread}\tthrough seq {through}[[\t{truncated|yes:older messages left out}]]',
        {
          each: 'markers',
          lines: ['{at|time}\t#{seq}\t{kind}\t{actor}\t{label}[[\t{failed|yes:failed}]]'],
          empty: 'nothing has happened in this thread yet.',
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'threads.diff',
    cli: { capabilities: [], flags: { threadId: 'thread', otherThreadId: 'other' }, positional: [threadArgument('threadId'), 'otherThreadId'] },
    render: {
      _tag: 'Text',
      lines: [
        '{relation}\t{common} common message(s) through seq {commonSeq}',
        ...(['left', 'right'] as const).flatMap(side => [
          `── {${side}.thread.id}  {${side}.thread.title}  +{${side}.after}`,
          { each: `${side}.messages`, lines: [diffMessage], empty: '  (nothing after the fork point)' },
        ]),
      ],
    },
  },
  { _tag: 'Internal', operation: 'threads.link', reason: 'lineage seam: delegation and handoff record a thread’s parent; threads.tree is the exposed read' },
  {
    _tag: 'Internal',
    operation: 'presence.get',
    reason: 'process-local subset the inbox reads; presence.list (presence plugin) is the public answer and merges it',
  },
  {
    _tag: 'Tool',
    operation: 'runs.kinds',
    render: {
      _tag: 'Table',
      columns: [
        { label: 'KIND', value: '{kind}' },
        // Prose: `brief` cuts it at a word, so every row stays one line a terminal does not have to wrap.
        { label: 'DESCRIPTION', value: '{description|brief:60}' },
      ],
      empty: 'no run kind is registered in this home',
      after: ['[[{@count|map:0=next: mao plugins enable agent-loop — a plugin adds its kind with `runKind`,*=}]]'],
    },
  },
  {
    _tag: 'Tool',
    operation: 'runs.list',
    cli: { capabilities: [], flags: { states: 'state', threadId: 'thread' } },
    // Ids short (a run id resolves from its first 8 characters everywhere) so a row fits 80 cells with the state it is in.
    render: {
      _tag: 'Table',
      columns: [
        { label: 'RUN', value: '{runId|head:8}' },
        { label: 'STATE', value: '{state}' },
        { label: 'KIND', value: '{kind}' },
        { label: 'THREAD', value: '{threadId|head:8|default:-}' },
        { label: 'UPDATED', value: '{updatedAt|time}' },
      ],
      empty: 'no run matches here',
      after: ['[[{@count|map:0=next: mao runs start --kind <kind> — `mao runs kinds` names the kinds this home registers,*=}]]'],
    },
  },
  // What runs elsewhere: the read the Elsewhere panel and the TUI `/elsewhere` screen already call, offered as is. It
  // carries no `probe` default of its own (the schema's optional field is the caller's explicit ask) and no wider grant
  // than the operation's own guard: `harness.peers`, the admin-only read behind the peer names, stays unexposed.
  // Its render is the `mao status` Elsewhere block: one line per place, each naming the command that lists the rest, and a
  // closing line that keeps "not checked" (`runs: null`) apart from "nothing runs" (`runs: []`).
  {
    _tag: 'Tool',
    operation: 'runs.elsewhere',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'servers', lines: ['server {name} · mao servers list'] },
        { each: 'machines', lines: ['machine {peerId} ({kind}) · mao harness peers'] },
        {
          each: 'workers',
          lines: ['worker {id} {slots} {slots|map:1=slot,*=slots}, {outstanding} outstanding{draining|yes:, draining} · mao fleet workers'],
        },
        { each: 'unreachable', lines: ['unreachable {name}: {reason} · mao harness peers'] },
        { each: 'shared', lines: ['shared “{title|default:untitled}” {threadId|head:8} {state|default:unknown} · {owner} · mao threads remote list'] },
        { each: 'team', lines: ['team “{title|default:untitled}” {threadId|head:8} {state|default:unknown} · {owner} · mao team feed'] },
        { each: 'runs', lines: ['live “{title|default:untitled}” {threadId|head:8} {state|default:unknown} · {owner} · mao threads remote list'] },
        '[[{@input.probe|no:asked|guard}{runs|json|map:null=not probed: cached places only · mao runs elsewhere --probe,*=}]]',
        '[[{@input.probe|guard}{runs|json|map:null=probe unavailable: no live scan (mao ops describe runs.elsewhere),*=}]]',
        '{runs|json|map:[]=no active runs reported elsewhere,*=}',
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'runs.get',
    cli: { capabilities: [], path: ['runs', 'show'], aliases: [['runs', 'get']], positional: [runArgument] },
    // The report a person reads: what the run is, where it stands, and the input and output cut to one screen. The rest of
    // the detail (the pin's plugin list, the committed activities) is what `runs timeline` and `--json` are for.
    render: {
      _tag: 'Text',
      lines: [
        'run {runId} · {kind} · {state}[[: {reason}]][[ · thread {threadId|head:8}]]',
        '[[waiting for approval: {pendingApproval.key}]]',
        'input  {input|json|head:120}',
        '[[output {output|json|head:120}]]',
        // `fingerprint` is the word the parity recorder masks: the identity is a content hash of the plugins a run is
        // pinned to, so a baseline that spelled it out would move whenever any built-in's code changed.
        '[[plan fingerprint {pin.identity}]]',
        { status: 'next: mao runs timeline {runId}' },
      ],
    },
  },
  { _tag: 'Tool', operation: 'runs.start' },
  {
    _tag: 'Tool',
    operation: 'runs.approve',
    cli: { positional: [runArgument] },
    // One answer wins: the loser reads who answered instead of a bare "already answered" it cannot act on.
    render: {
      _tag: 'Text',
      lines: [
        { when: '{recorded|yes:won}', lines: ['approved\t{run.state}'] },
        {
          when: '{recorded|no:lost}',
          lines: ['already {decision.kind|map:approve=approved,reject=rejected} by {decision.by|default:someone} — nothing changed.\t{run.state}'],
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'runs.reject',
    cli: { positional: [runArgument] },
    render: {
      _tag: 'Text',
      lines: [
        { when: '{recorded|yes:won}', lines: ['rejected\t{run.state}'] },
        {
          when: '{recorded|no:lost}',
          lines: ['already {decision.kind|map:approve=approved,reject=rejected} by {decision.by|default:someone} — nothing changed.\t{run.state}'],
        },
      ],
    },
  },
  { _tag: 'Tool', operation: 'runs.cancel', cli: { positional: [runArgument] }, render: { _tag: 'Text', lines: ['cancelled\t{run.state}'] } },
  {
    _tag: 'Tool',
    operation: 'runs.pause',
    cli: { positional: [runArgument] },
    render: { _tag: 'Text', lines: ['{recorded|yes:pausing}{recorded|no:nothing to pause}\t{run.state}'] },
  },
  { _tag: 'Tool', operation: 'runs.resume', cli: { positional: [runArgument] }, render: { _tag: 'Text', lines: ['resumed\t{state}'] } },
  { _tag: 'Tool', operation: 'runs.retry', cli: { positional: [runArgument] }, render: { _tag: 'Text', lines: ['retrying\t{state}'] } },
  { _tag: 'Tool', operation: 'runs.signal' },
  // The workflow inspector's data: `mao runs timeline <run>`, an MCP tool, the palette; the web view draws the same entries.
  {
    _tag: 'Tool',
    operation: 'runs.timeline',
    cli: { capabilities: [], positional: [runArgument] },
    render: {
      _tag: 'Text',
      lines: [
        'run {run.runId} · {run.kind} · {run.state}[[: {run.reason}]] · {duration}[[ · saga {run.compensation.state}]][[ · parent {run.parentRunId}]]',
        {
          each: 'entries',
          lines: [
            '{offset|padStart:8}  {kind|pad:12} {name|head:40}\t{status}[[\t{duration}]][[\t×{attempts|unless:1}]][[\t{detail|firstLine|head:80}]][[\t→ {childRunId}]]',
          ],
          empty: 'nothing journaled yet.',
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'runs.children',
    cli: { capabilities: [], positional: [runArgument] },
    // The tree's shape is the indent: each depth shifts the id two cells, so a child sits under the run that started it.
    render: {
      _tag: 'Table',
      columns: [
        { label: 'RUN', value: '{depth|map:1=,2=  ,3=    ,4=      ,*=        }{runId|head:8}' },
        { label: 'STATE', value: '{state}' },
        { label: 'KIND', value: '{kind}' },
        { label: 'UPDATED', value: '{updatedAt|time}' },
      ],
      empty: 'no child runs under this run',
      after: ['[[{@count|map:0=next: mao runs show <id> — a run started with runChild appears here,*=}]]'],
    },
  },
  {
    _tag: 'Tool',
    operation: 'runs.compensate',
    destructive: true,
    cli: { positional: [runArgument] },
    render: { _tag: 'Text', lines: ['{runId}\t{state}\tsaga {compensation.state|default:none}[[: {compensation.error}]]'] },
  },
  { _tag: 'Tool', operation: 'runs.skip', cli: { positional: [runArgument] }, render: { _tag: 'Text', lines: ['{runId}\t{state}[[: {reason}]]'] } },
  // Reproducible run records and deterministic replay: `mao runs record|replay|diff-records`, MCP tools, palette actions.
  {
    _tag: 'Tool',
    operation: 'runs.record',
    cli: { capabilities: [], positional: [runArgument] },
    render: {
      _tag: 'Text',
      lines: [
        'run {runId} · {kind} · input {inputHash} · pin {pin.identity}{recorded|no: · records off}',
        { each: 'plugins', lines: ['plugin  {id}@{version}\t#{hash}'] },
        {
          each: 'entries',
          lines: [
            'step    {name}\t{data.model|default:-}\tsystem {data.system.hash|default:-}\ttools {data.tools.fingerprint|default:-}[[\tws {data.workspace.changeId|head:12}]]',
          ],
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'runs.replay',
    // Not `capabilities: []`: the replay runs the run kind's body, so the plugin that registers it must load.
    cli: { positional: [runArgument] },
    render: {
      _tag: 'Text',
      lines: [
        '{outcome}\t{runId} · {kind} · {state} · {replayed|count} of {journaled} steps',
        '{message}',
        '[[drift   {planDrift.pinned} → {planDrift.current}]]',
        { each: 'planDrift.changed', lines: ['        {.}'] },
        '[[diverged at step {divergence.position} ({divergence.kind}): asked {divergence.activity|default:-}, journal {divergence.expected|default:-}]]',
        { each: 'divergence.fields', lines: ['  {path}\t{explanation}'] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'runs.simulate',
    // `capabilities: []`: the simulator is pure, so nothing but the core profile is needed to answer it.
    cli: { capabilities: [], positional: ['workflow', 'seed'] },
    render: {
      _tag: 'Text',
      lines: [
        '{workflow}\tseed {seed}\t{faults}\t{state}\t{virtualMillis} ms virtual',
        '[[reason: {reason}]]',
        '{trace|count} step(s)\t{journal|count} journal write(s)\t{crashes|count} crash(es)\t{signals|count} signal(s)',
        { each: 'crashes', lines: ['crash   lifetime {lifetime}, before {before}, at {at} ms'] },
        { each: 'signals', lines: ['signal  {data}\tat {at} ms{delivered|no:\trefused}'] },
        '[[output: {output|json}]]',
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'runs.diffRecords',
    render: {
      _tag: 'Text',
      lines: [
        '{a} vs {b}: {identical|yes:identical}{identical|no:different}',
        { each: 'differences', lines: ['  {path}\t{explanation}'], empty: '  nothing differs.' },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'runs.fork',
    // The branch runs the kind's body live, so the plugin that registers it must load (full profile).
    cli: { positional: [runArgument] },
    render: {
      _tag: 'Text',
      lines: ['forked {from} through step {through} → {run.runId} · {run.state}[[: {run.reason}]]', '[[thread {threadId}]]'],
    },
  },
  {
    _tag: 'Tool',
    operation: 'runs.prune',
    destructive: true,
    cli: { capabilities: [] },
    render: { _tag: 'Text', lines: [{ each: 'pruned', lines: ['pruned  {.}'], empty: 'nothing to prune.' }] },
  },
  {
    _tag: 'Tool',
    operation: 'runs.storage',
    cli: { capabilities: [] },
    render: { _tag: 'Text', lines: ['runs {runs} ({settled} settled, prunable) · held artifacts {heldArtifacts} ({heldBytes} bytes)'] },
  },
  // The inbox reads add a rendering to the default entry (catalog.ts), which owns the command's path and aliases: the
  // later entry's fields win, so one declaration names the command and the other says how a terminal shows it.
  {
    _tag: 'Tool',
    operation: 'inbox.list',
    render: {
      _tag: 'Table',
      rows: 'items',
      columns: [
        { label: 'ID', value: '{id}' },
        { label: 'KIND', value: '{kind|map:needsApproval=needs approval}' },
        { label: 'TITLE', value: '{title}' },
      ],
      empty: 'nothing unread; `mao inbox --status all` shows the items already read.',
      after: ['[[{@count|unless:0} item(s) · `mao inbox read <id>` marks one read, `mao inbox read-all` every one]]'],
    },
  },
  {
    _tag: 'Tool',
    operation: 'inbox.counts',
    render: {
      _tag: 'Text',
      lines: ['unread        {unread}', 'needs you     {needsYou}', '[[unseen        {unseen}]]', '', { each: 'byKind', lines: ['{kind|pad:14}{unread}'] }],
    },
  },
  { _tag: 'Tool', operation: 'inbox.markRead', render: { _tag: 'Text', lines: ['marked {marked} read'] } },
  { _tag: 'Tool', operation: 'inbox.markAllRead', render: { _tag: 'Text', lines: ['marked {marked} read'] } },
  { _tag: 'Tool', operation: 'inbox.get' },
  { _tag: 'Tool', operation: 'inbox.act', cli: { positional: ['id', 'action'] }, render: { _tag: 'Text', lines: ['Action applied.'] } },
  { _tag: 'Tool', operation: 'inbox.markSeen' },
  { _tag: 'Tool', operation: 'inbox.markUnread' },
  { _tag: 'Tool', operation: 'inbox.archive' },
  { _tag: 'Tool', operation: 'inbox.unarchive' },
  { _tag: 'Tool', operation: 'inbox.snooze' },
  { _tag: 'Tool', operation: 'operations.explain' },
  { _tag: 'Tool', operation: 'operations.contracts' },
  {
    _tag: 'Tool',
    operation: 'operations.list',
    render: {
      _tag: 'Text',
      lines: ['generation {generation}', { each: 'operations', lines: ['{id}\t{kind}\t{implementedBy|default:-}\t{contributions}[[\t{unresolved}]]'] }],
    },
  },
  { _tag: 'Tool', operation: 'config.resolve' },
  {
    _tag: 'Tool',
    operation: 'trust.status',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        // One line a person reads at a glance: the state with the glyph that repeats it, the project it is about, and
        // where that state comes from — `nothing to load` is the reason a project nobody granted is still trusted.
        trustStateLine,
        'fingerprint {fingerprint}',
        '[[config  {loads.config.path} ({loads.config.keys|join|default:no keys})]]',
        { each: 'loads.files', lines: ['file    .maocode/{.}'] },
        { each: 'loads.large', lines: ['large   .maocode/{.} (fingerprinted by size, mtime and its first and last 64 KiB)'] },
        { each: 'loads.plugins', lines: ['plugin  {.}'] },
        { each: 'loads.hooks', lines: ['hooks   {.} (each still needs mao hooks approve)'] },
        { each: 'loads.directories', lines: ['plugins {directory}{exists|no: (missing)}'] },
        // The fix rides on stderr, so stdout stays the report a script reads, and absent means there is nothing to do.
        { status: '[[next: {hint}]]' },
      ],
    },
  },
  { _tag: 'Tool', operation: 'trust.grant' },
  // `mao serve restart` is hand-written (it waits until the new server serves); this entry is the agent tool, the MCP
  // tool and the palette row of the same operation.
  {
    _tag: 'Tool',
    operation: 'serve.restart',
    title: 'Restart the server',
    render: { _tag: 'Text', lines: ['restarted {url}: the new server serves it, the old one finishes its turns and exits', 'log: {log}'] },
  },
  {
    _tag: 'Tool',
    operation: 'trust.revoke',
    destructive: true,
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        trustStateLine,
        {
          when: '{status|map:trusted=yes,*=}',
          lines: [{ status: 'still trusted through {source}; that setting is not a grant `mao trust revoke` can remove.' }],
        },
      ],
    },
  },
  // A render for the entry `secret-stores` already marks (entries merge by operation): the stores in one column each,
  // which of them take a new key, and where the paste lands — with the one command that makes a locked or missing store
  // usable, because `locked` alone is a dead end.
  {
    _tag: 'Tool',
    operation: 'secrets.backends',
    render: {
      _tag: 'Text',
      lines: [
        // The id column keeps one literal space after its padding: `pad` stops at the column, so a 14-character backend
        // (`secret-service`) would otherwise run into the writes cell and read `secret-serviceyes`.
        'BACKEND       WRITES  STATE    WHERE',
        {
          each: 'backends',
          lines: ['{id|pad:13} {writable|yes:yes|default:-|pad:8}{state|pad:9}{location}', '[[  next: {next}]]'],
        },
        '',
        'a new key is written to {writeTo|default:nothing: no store takes a write}',
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'plugins.history',
    // No `capabilities: []`: the plugin host serves it, and a one-shot command only loads the host when nothing narrows
    // the profile (the hand-written command forced `pluginLoad: 'once'`).
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          // `changed` is the files a load touched, not one owner's id, and some historical snapshots carry none.
          // A rejected entry carries the loader's own words, often an isolated child's whole fault: one short reason
          // keeps `#{id}` and the status readable, and the footer below names the command that acts on it.
          lines: ['#{id}\t{at|time}\t{status}[[ (changed files: {changed|join:, })]][[ — {reason|brief:96}]]'],
          empty: 'no plugin files have been loaded yet.',
        },
        // One copy of each recovery, after every row: repeated per rejected version the same command was printed again
        // and again, between the rows it was meant to explain.
        {
          each: '',
          where: { field: 'status', equals: 'rejected' },
          take: 1,
          lines: ['', '`mao plugins history --json` has the whole reason; `mao plugins forget` drops the versions that never served'],
        },
        {
          each: '',
          where: { field: 'status', equals: 'reverted' },
          take: 1,
          lines: ['', '`mao plugins history --json` has the whole reason; `mao plugins revert <id>` serves an earlier version again'],
        },
      ],
    },
  },
  { _tag: 'Tool', operation: 'plugins.outcomes' },
  {
    _tag: 'Tool',
    operation: 'plugins.revert',
    render: {
      _tag: 'Text',
      lines: [
        {
          when: '{_tag|map:Reverted=yes,*=}',
          lines: ['reverted [[to version {target} ]](now version {entry}, generation {generation}): {plugins|join:, |default:nothing}'],
        },
        // A `Kept` outcome says why in its own words ("version 4 did not load: …", "version 3 is already serving").
        { when: '{_tag|map:Kept=yes,*=}', lines: [{ status: '{reason|brief:160}' }] },
      ],
    },
  },
  // What the agents cost, on every channel: the table the palette and the terminal draw, one row per group.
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
      empty: 'no usage recorded yet; a model call records it (for example `mao chat new "hi"`).',
      after: [{ status: '[[{@count|unless:0} group(s)]]' }],
    },
  },
  // The Usage overview's figures (`mao usage dashboard --from … --to …`): the window against the one before, by group.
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
      empty: 'no model call in this window; a model call records one (for example `mao chat new "hi"`).',
      after: [
        {
          status:
            '{totals.requests} request(s) · {totals.costMicros|dollars}; the previous window: {previous.requests} request(s) · {previous.costMicros|dollars}',
        },
      ],
    },
  },
  // The model-call log (`mao usage requests`): newest first, what each call cost, how long it took and how it ended.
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
      empty: 'no model call matches; a model call records one (for example `mao chat new "hi"`).',
      after: [{ status: '{total} call(s): {outcomes.succeeded} succeeded, {outcomes.failed} failed, {outcomes.aborted} aborted' }],
    },
  },
  // The thread meter line's figures (`mao usage thread <id>`): the same read the web draws under the composer.
  {
    _tag: 'Tool',
    operation: 'usage.thread',
    cli: { capabilities: [], positional: [threadArgument('threadId')] },
    render: {
      _tag: 'Text',
      lines: [
        '[[{turns} turn(s) · ]]{steps} step(s) · {tokens} tok[[ · cache hit {cacheHit}%]] · {costMicros|dollars}',
        { status: 'uncached input {uncachedInputTokens} · cached input {cachedInputTokens} · cache write {cacheWriteTokens} · output {outputTokens}' },
      ],
    },
  },
  // Where a thread's time went (`mao usage thread-timing <id>`): the meter line's Thread statistics popover.
  {
    _tag: 'Tool',
    operation: 'usage.threadTiming',
    cli: { capabilities: [], positional: [threadArgument('threadId')] },
    render: {
      _tag: 'Text',
      lines: ['LLM {llmMs|default:?} ms · tools {toolMs|default:?} ms · TTFT {ttftMs|default:?} ms · {tokensPerSecond|default:?} tok/s'],
    },
  },
  // Every account, model and effort a thread ran on (`mao usage thread-routes <id>`): the list under the header's chip.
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
  // What each working subagent of a thread does now (`mao delegation activity`): the rows the composer stack draws.
  {
    _tag: 'Tool',
    operation: 'delegation.activity',
    render: {
      _tag: 'Table',
      columns: [
        { label: 'SUBAGENT', value: '{title|brief:40}' },
        { label: 'MODEL', value: '{model}' },
        { label: 'TOOLS', value: '{toolCalls}' },
        { label: 'LATEST', value: '{lastMessage|brief:60}' },
      ],
      empty: 'no subagent of this thread is working',
    },
  },
  {
    _tag: 'Tool',
    operation: 'decisions.recent',
    cli: { capabilities: [], path: ['decisions'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'entries',
          lines: ['{at|time}\t{verdict._tag}[[{verdict.reason|guard}: {verdict.reason}]]\t{operationId}\t{contribution}\t{correlationId}'],
          empty: 'no guard verdicts yet; one is recorded whenever a call is asked, deferred or denied, by any mao process on this installation.',
        },
      ],
    },
  },
  // The local trace store (tracing plugin): list, one span tree, and a run joined with its spans, verdicts and usage.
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
        { label: 'TRACE', value: '{traceId}' },
      ],
      empty: 'no stored traces; turn tracing on with `mao plugins enable tracing`, then run something.',
      after: [{ status: '[[{@count|unless:0} trace(s); open one with `mao traces get <trace>`]]' }],
    },
  },
  {
    _tag: 'Tool',
    operation: 'traces.get',
    cli: { capabilities: [], positional: ['traceId'] },
    render: {
      _tag: 'Text',
      lines: [
        'trace {traceId} · {name} · {durationMs|fixed:1} ms · {spans} span(s)[[ · {errors|unless:0} failed]][[ · run {runId}]][[ · plan {planIdentity}]]',
        { each: 'tree', lines: ['{offsetMs|fixed:1|padStart:9} {durationMs|fixed:1|padStart:9} ms  {indent}{name}{status|map:error= ✗,*=}'] },
      ],
    },
  },
  // The same store totalled: which operation is slow and which one fails, one row each, busiest first. No
  // `capabilities`: the answer names the plugin behind every operation, so this command boots the full runtime rather
  // than a narrowed one (a narrowed boot would report `(none)` for every plugin it left out).
  {
    _tag: 'Tool',
    operation: 'analytics.operations',
    cli: {},
    render: {
      _tag: 'Table',
      rows: 'operations',
      columns: [
        { label: 'OPERATION', value: '{operationId}' },
        { label: 'PLUGIN', value: '{plugin|default:(none)}' },
        { label: 'CALLS', value: '{calls}' },
        { label: 'FAIL', value: '{failures|unless:0}' },
        { label: 'RATE', value: '{failureRate|fixed:3}' },
        { label: 'P50 MS', value: '{p50Ms|fixed:1}' },
        { label: 'P95 MS', value: '{p95Ms|fixed:1}' },
      ],
      empty: 'no stored spans; turn tracing on with `mao plugins enable tracing`, then run something.',
      after: [{ status: '[[{@count|unless:0} operation(s) totalled; --since, --plugin and --limit narrow the same rows]]' }],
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
  // Background failures that would otherwise only be logged (gap P-3).
  {
    _tag: 'Tool',
    operation: 'health.list',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'entries',
          empty: 'healthy: no background failure recorded.',
          lines: [
            '{state|map:failing=FAILING,*=recovered} {source} ×{count} since {firstAt|time} (last {lastAt|time})',
            '  {problem}',
            '  fix: {hint}',
            '[[  last error: {lastError|firstLine}]]',
            '  dismiss: mao health dismiss --key "{key}"',
          ],
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'health.dismiss',
    cli: { capabilities: [] },
    render: { _tag: 'Text', lines: ['{removed|yes:dismissed}{removed|no:no such entry}'] },
  },
  { _tag: 'Tool', operation: 'notifications.send' },
  {
    _tag: 'Tool',
    operation: 'notifications.categories',
    render: {
      _tag: 'Text',
      lines: [{ each: 'categories', lines: ['{id}\t{channels|join:,}\t{sound|default:(silent)}\t{title}'] }],
    },
  },
  { _tag: 'Tool', operation: 'notifications.route' },
  { _tag: 'Tool', operation: 'push.publicKey' },
  { _tag: 'Tool', operation: 'push.subscribe' },
  {
    _tag: 'Tool',
    operation: 'push.list',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'subscriptions',
          empty: 'no push subscription for this participant; turn push on in Settings → Notifications.',
          lines: ['{id}\t{origin}\t{label|default:-}\t{failures} failures'],
        },
      ],
    },
  },
  { _tag: 'Tool', operation: 'push.unsubscribe' },
  {
    _tag: 'Tool',
    operation: 'push.test',
    render: { _tag: 'Text', lines: ['{delivered}\tdelivered\t{gone}\tgone\t{failed}\tfailed'] },
  },

  // Agents, models and accounts.
  {
    _tag: 'Tool',
    operation: 'agents.list',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: ['{id}\t{model|default:(no model)}\t{approvalMode}\t{tools|count:available}/{tools|count} tools\t{description}{isDefault|yes:\t(default)}'],
          empty: 'no agents configured; the default agent is always available.',
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'agents.get',
    cli: { capabilities: ['agent-loop'], path: ['agents', 'show'], aliases: [['agents', 'get']] },
    render: {
      _tag: 'Text',
      lines: [
        '{id}\t{description}{isDefault|yes:\t(default)}',
        'model     {model|default:(no model)}',
        // An agent with no configured cap prints no step line (owner decision 2026-12-06: unset means no cap).
        'approvals {approvalMode}[[ · max {maxSteps} steps]]',
        'system    {systemPrompt}',
        { each: 'tools', lines: ['tool      {operationId} ({toolName}){available|no: — not loaded}'] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'agent.tools',
    // Reading a tool set is two questions — what every call carries, and what a search can still find — so it answers
    // as those two lists with their counts, not as the operation's JSON.
    cli: { flags: { threadId: 'thread' } },
    render: {
      _tag: 'Text',
      lines: [
        'agent {agent}  ·  {mode|map:none=no tool catalog,eager=the whole catalog in every call,deferred=deferred catalog (tools.search)}',
        'offers {offered.tools} tools (~{offered.estimatedTokens} tokens per call)',
        '',
        'ALWAYS LOADED ({alwaysLoaded|count})',
        { each: 'alwaysLoaded', lines: ['  {toolName|pad:22}{operationId}'] },
        { when: '{mode|map:none=1,*=}', lines: ['', 'no catalog: this agent only ever sees the tools above'] },
        {
          when: '{mode|map:deferred=1,*=}',
          lines: [
            '',
            'DEFERRED (search with tools.search)',
            '{catalog.size} more tools (~{catalog.estimatedTokens} tokens), found one search at a time',
            { each: 'loaded', lines: ['  loaded  {toolName|pad:22}{operationId}'], empty: '  none found on this thread yet' },
          ],
        },
        { when: '{mode|map:eager=1,*=}', lines: ['', 'CATALOG  {catalog.size} tools (~{catalog.estimatedTokens} tokens) in every call'] },
      ],
    },
  },
  { _tag: 'Tool', operation: 'agent.context' },
  { _tag: 'Tool', operation: 'agents.ofThread', render: { _tag: 'Text', lines: ['{id}\t{name|default:(unnamed)}'] } },
  { _tag: 'Tool', operation: 'agent.steer' },
  { _tag: 'Tool', operation: 'agent.interrupt' },
  { _tag: 'Tool', operation: 'context.compact' },
  {
    _tag: 'Tool',
    operation: 'approvals.getMode',
    // Every other thread command takes the thread positionally; a scope with no field of its own falls back to the
    // thread the command runs in.
    cli: { positional: [threadArgument('thread')] },
    render: {
      _tag: 'Text',
      lines: [
        '{mode} mode, from the {source}{@input.thread|missing:  (every thread of this project)}',
        '{mode|map:ask=every change asks; widen it with `mao approvals set-mode`,auto-edit=file edits run unasked; shell and network still ask,full-access=nothing asks: tools, processes and MCP writes run unasked,full-auto=nothing asks: tools, processes and MCP writes run unasked}',
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'approvals.setMode',
    render: {
      _tag: 'Text',
      lines: ['{level} {id}  →  {mode|default:no explicit mode: it inherits again}', 'next: `mao config set approvals.mode <mode>` keeps it past this run'],
    },
  },
  {
    _tag: 'Tool',
    operation: 'models.list',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: [
            '{available|yes:ready}{available|no:no account}\t{id}\t{provider}\t{price|missing:price unknown}[[{price.inputPerMillion|dollars}/M in · {price.outputPerMillion|dollars}/M out[[ · cached {price.cachedInputPerMillion|dollars}]]]]',
          ],
          empty:
            '[[no model from provider {@input.provider}; `mao models list` shows every provider.]]{@input.provider|missing:no models; configure plugins.builtin.models.config.accounts, or set MAOCODE_SCRIPTED_MODEL for a scripted model.}',
        },
      ],
    },
  },
  { _tag: 'Tool', operation: 'models.recommend' },
  // The providers models.list groups, with their model counts: the AI accounts panel's provider rows, and a read.
  {
    _tag: 'Tool',
    operation: 'models.providers',
    render: {
      _tag: 'Table',
      columns: [
        { label: 'PROVIDER', value: '{label}' },
        { label: 'MODELS', value: '{models}' },
        { label: 'AVAILABLE', value: '{available|map:true=yes,*=no}' },
      ],
      empty: 'no model provider is built in; run `mao setup` to add an account',
    },
  },
  // The context window and maximum output the model catalog knows: the agent loop sizes compaction with it.
  { _tag: 'Tool', operation: 'models.limits' },
  // Admin-only over a client token (`@admin`), and the local owner's `mao models catalog refresh` reads models.dev.
  { _tag: 'Tool', operation: 'models.catalog.refresh' },
  // What a route list tries right now and which accounts it skips (`mao models routes --routes '[…]'`, the Agents panel's
  // "Likely next"): account state only, no tokens.
  {
    _tag: 'Tool',
    operation: 'models.routes',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'attempts',
          lines: ['try\t{model}\t[[{account}]]{account|missing:any account}\troute {route}[[\t{left}% left]]'],
          empty: 'nothing to try: no route names a model an account here can pay for',
        },
        { each: 'skipped', lines: ['skip\t{model}\t{account}\troute {route}\t{reason}'] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'accounts.list',
    // `accounts` is an everyday `mao --help` entry: ai-accounts says so here, on its own exposure.
    cli: { capabilities: ['ai-accounts'], featured: true },
    render: {
      _tag: 'Table',
      columns: [
        { label: 'ACCOUNT', value: '{account.id}' },
        { label: 'KIND', value: '{account.kind}' },
        { label: 'HOST', value: '{account.host}' },
        { label: 'ON', value: '{account.enabled|yes:on}{account.enabled|no:off}' },
        { label: 'AUTH', value: '{auth.state|default:unchecked}' },
        { label: 'LEFT', value: '{quota.remainingPercent|default:-}' },
      ],
      empty: 'no accounts; `mao setup` adopts the CLI logins it finds, or add one with `mao accounts add --kind <kind>`.',
      after: [{ status: '[[{@count|unless:0} account(s); `mao accounts status <id>` checks a login, `mao models list` shows which models they serve]]' }],
    },
  },
  {
    _tag: 'Tool',
    operation: 'accounts.add',
    // It stores an account and never signs in, so the human answer is the row it added and the command that logs it in.
    render: { _tag: 'Text', lines: ['added {id}\t{kind}\t{host}', 'next: mao accounts login {id}'] },
  },
  { _tag: 'Tool', operation: 'accounts.login' },
  { _tag: 'Tool', operation: 'accounts.status' },
  { _tag: 'Tool', operation: 'accounts.quota' },
  { _tag: 'Tool', operation: 'accounts.enable' },
  { _tag: 'Tool', operation: 'accounts.disable' },
  { _tag: 'Tool', operation: 'accounts.remove', destructive: true },
  { _tag: 'Tool', operation: 'accounts.refresh' },
  { _tag: 'Tool', operation: 'accounts.detect' },
  { _tag: 'Tool', operation: 'accounts.adopt' },
  // Renaming an account and its extra-usage switch: the AI accounts panel's write, on every channel (golden rule 3).
  {
    _tag: 'Tool',
    operation: 'accounts.update',
    cli: { positional: ['account'] },
    render: { _tag: 'Text', lines: ['updated {id}\t{displayName}\textra usage {allowExtraUsage|yes:on}{allowExtraUsage|no:off}'] },
  },
  // A profile's declared accounts reconciled into the store: the same decision as adopting a login, always on the user's call.
  { _tag: 'Tool', operation: 'accounts.declare' },

  {
    _tag: 'Tool',
    operation: 'harness.versions',
    cli: { capabilities: ['ai-accounts'] },
    render: {
      _tag: 'Table',
      columns: [
        { label: 'CLI', value: '{provider}' },
        { label: 'INSTALLED', value: '{version|default:-} ({installedState})' },
        { label: 'OWNER', value: '{installOwner}' },
        { label: 'LATEST', value: '{latest|default:-} ({latestState}[[, {latestTrust}]][[, {latestCompatibility}]])' },
        { label: 'PATH', value: '{resolvedPath|default:-}' },
      ],
      after: [{ status: 'Use --refresh for public registry metadata; --json shows path evidence, shadowed copies and recovery hints.' }],
    },
  },

  // Replacing a CLI: preview first, then the approved plan. Both are owner-only (`@admin`) and the update needs
  // `--confirm`; a Nix- or manually-installed CLI is only ever described.
  {
    _tag: 'Tool',
    operation: 'harness.updatePlan',
    cli: { path: ['harness', 'plan'], capabilities: ['ai-accounts'] },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'targets', lines: ['{provider}\t{state}\t{fromVersion|default:-} → {targetVersion|default:-}\t{installOwner}'] },
        { each: 'targets', where: { field: 'state', equals: 'ready' }, lines: ['  {provider}: {hint}'] },
        { each: 'targets', where: { field: 'state', equals: 'manual' }, lines: ['  {provider}: {hint}'] },
        {
          status:
            'plan {planId} (expires {expiresAt|time}): `mao harness update --plan-id {planId} --yes` runs the ready rows; --json shows the exact argv, its effects, how to undo it and what a manual row needs instead.',
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'harness.update',
    destructive: true,
    cli: { path: ['harness', 'update'], capabilities: ['ai-accounts'] },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'outcomes', lines: ['{provider}\t{state}\t{fromVersion|default:-} → {targetVersion|default:-}\tverified {verifiedVersion|default:-}'] },
        { each: 'outcomes', where: { field: 'state', equals: 'failed' }, lines: ['  {provider}: {message} {hint}'] },
        { each: 'outcomes', where: { field: 'state', equals: 'busy' }, lines: ['  {provider}: {hint}'] },
        { each: 'outcomes', where: { field: 'state', equals: 'manual' }, lines: ['  {provider}: {hint}'] },
      ],
    },
  },

  // Maintenance consent, receipts and the fleet: who may ask this machine to update its CLIs (`harness.grant`), which
  // machines this one may ask (`harness.peerEnroll`), what each batch did (`harness.receipts`), and one plan across them
  // (`harness.fleetPlan` / `harness.fleetUpdate`). Every write is the owner's, and `mao harness update fleet` spells the
  // fleet run the way `mao harness update` spells the local one.
  {
    _tag: 'Tool',
    operation: 'harness.grants',
    render: {
      _tag: 'Text',
      lines: [
        { status: 'machine {machineId}' },
        {
          each: 'grants',
          lines: ['{grantId}\t{recipient}\texpires {expiresAt|time}\t{providers|default:every CLI|join:,}[[\trevoked {revokedAt|time}]][[  ({note})]]'],
          empty: 'no machine may ask this installation to update its CLIs; `mao harness grant --recipient <principal> --yes` allows one.',
        },
      ],
    },
  },
  { _tag: 'Tool', operation: 'harness.grant', destructive: true },
  { _tag: 'Tool', operation: 'harness.grantRevoke', destructive: true },
  {
    _tag: 'Tool',
    operation: 'harness.peers',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: ['{peerId}\t{kind}\t{principal}\t{machineId}[[\t{note}]]'],
          empty:
            'no machine is enrolled; `mao harness peer-enroll --url ws://HOST:PORT --token-ref secret:ALIAS` names one this installation may ask to update itself.',
        },
      ],
    },
  },
  { _tag: 'Tool', operation: 'harness.peerEnroll', destructive: true },
  { _tag: 'Tool', operation: 'harness.peerRemove', destructive: true },
  {
    _tag: 'Tool',
    operation: 'harness.receipts',
    render: {
      _tag: 'Text',
      lines: [
        { each: '', lines: ['{receiptId}\t{state}\t{peerId} ({machineId})\t{finishedAt|time}\t{planId}'] },
        { each: 'outcomes', lines: ['  {provider}\t{state}\t{fromVersion|default:-} → {verifiedVersion|default:-}'] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'harness.fleetPlan',
    cli: { path: ['harness', 'plan', 'fleet'], capabilities: ['ai-accounts'] },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'machines', lines: ['{peerId}\t{state}\tgrant {grant}\t{summary.ready} ready / {summary.current} current\t{planId|default:-}'] },
        { each: 'machines', where: { field: 'state', equals: 'no-grant' }, lines: ['  {peerId}: {hint}'] },
        { each: 'machines', where: { field: 'state', equals: 'unreachable' }, lines: ['  {peerId}: {hint}'] },
        { status: 'plan {planId} (expires {expiresAt|time}): `mao harness update fleet --plan-id {planId} --yes` asks each ready machine to update itself.' },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'harness.fleetUpdate',
    destructive: true,
    cli: { path: ['harness', 'update', 'fleet'], capabilities: ['ai-accounts'] },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'outcomes', lines: ['{peerId}\t{state}\t{message}'] },
        { each: 'outcomes', where: { field: 'state', equals: 'refused' }, lines: ['  {peerId}: {hint}'] },
        { each: 'outcomes', where: { field: 'state', equals: 'unknown-outcome' }, lines: ['  {peerId}: {hint}'] },
        { status: 'batch {batchId}: `mao harness receipts` keeps what every machine did.' },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'releases.verify',
    render: {
      _tag: 'Text',
      lines: [
        { status: '{trusted|yes:trusted}{trusted|no:not trusted}: digest {sums}, attestation {attestation}' },
        { status: '{artifact}: SHA-256 {digest}[[ (SHA256SUMS: {expectedDigest})]]' },
        { status: '{evidence}' },
        { status: '{hint}' },
      ],
    },
  },

  // Memory, prompts, instructions.
  { _tag: 'Tool', operation: 'memory.note' },
  {
    _tag: 'Tool',
    operation: 'memory.search',
    cli: { positional: ['query'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: [
            '{score|fixed:3}\tn:{note.id} [{note.kind}, {note.scope}] {note.text}',
            '\t{note.createdAt|time} · {note.project|default:(no project)}[[ · {note.tags|join}]]',
          ],
          empty: 'no notes matched.',
        },
      ],
    },
  },
  { _tag: 'Tool', operation: 'memory.list' },
  { _tag: 'Tool', operation: 'memory.forget', destructive: true },
  {
    _tag: 'Tool',
    operation: 'memory.archive',
    render: {
      _tag: 'Text',
      lines: [{ each: '', lines: ['archived n:{id} [{kind}, {scope}] {text}'] }, { status: '`mao memory unarchive --ids <id>` brings a note back.' }],
    },
  },
  { _tag: 'Tool', operation: 'memory.unarchive', render: { _tag: 'Text', lines: [{ each: '', lines: ['back n:{id} [{kind}, {scope}] {text}'] }] } },
  {
    _tag: 'Tool',
    operation: 'memory.propose',
    render: {
      _tag: 'Text',
      lines: [
        'proposal {id}: {title} ({source}), {items|count} change(s) waiting for review',
        { each: 'items', lines: ['  {id}\t{action}\t{reason}'] },
        { status: 'Review it in Settings › Memory › Review, or `mao memory apply {id} --yes` (or `--items <id>` for one).' },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'memory.clean',
    render: {
      _tag: 'Text',
      lines: ['{hint}', { each: 'proposal.items', lines: ['  {id}\t{action}\t{reason}'] }],
    },
  },
  {
    _tag: 'Tool',
    operation: 'memory.proposals',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: [
            '{id}\t{title} · {source} · {proposedBy.kind} {proposedBy.id} · {createdAt|time}',
            { each: 'items', lines: ['  {id}\t{state}\t{action}\t{reason}'] },
          ],
          empty: 'no proposal waits for review.',
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'memory.apply',
    cli: { positional: ['proposal'] },
    render: {
      _tag: 'Text',
      lines: [
        'applied {applied}, not applied because the note changed since {stale}',
        { each: 'proposal.items', lines: ['  {id}\t{state}\t{action}\t{reason}'] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'memory.dismiss',
    cli: { positional: ['proposal'] },
    render: { _tag: 'Text', lines: ['{title}', { each: 'items', lines: ['  {id}\t{state}\t{action}\t{reason}'] }] },
  },
  { _tag: 'Tool', operation: 'prompts.list' },
  { _tag: 'Tool', operation: 'prompts.save' },
  { _tag: 'Tool', operation: 'prompts.remove', destructive: true },
  { _tag: 'Tool', operation: 'whiteboard.list' },
  { _tag: 'Tool', operation: 'whiteboard.read' },
  { _tag: 'Tool', operation: 'whiteboard.create' },
  { _tag: 'Tool', operation: 'whiteboard.update' },
  { _tag: 'Tool', operation: 'whiteboard.draw' },
  { _tag: 'Tool', operation: 'whiteboard.export' },
  { _tag: 'Tool', operation: 'whiteboard.remove', destructive: true },
  { _tag: 'Tool', operation: 'whiteboard.restore' },
  { _tag: 'Tool', operation: 'instructions.list' },
  { _tag: 'Tool', operation: 'instructions.resolve' },

  // Settings.
  { _tag: 'Tool', operation: 'config.get' },
  { _tag: 'Tool', operation: 'config.set' },
  { _tag: 'Tool', operation: 'config.unset' },
  { _tag: 'Tool', operation: 'config.undo' },
  {
    _tag: 'Tool',
    operation: 'config.revert',
    cli: { positional: ['id'] },
    render: { _tag: 'Text', lines: ['{reverted.key} = {reverted.value|default:(unset)}  [{reverted.scope}]', { status: '{hint}' }] },
  },
  {
    _tag: 'Tool',
    operation: 'config.history',
    cli: { positional: ['key'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: [
            '{at|time}\t{key}\t{before|default:(unset)} → {after|default:(unset)}\t{scope}[[ {profile}]]\t{via} by {by.kind} {by.id}[[\treverted by {revertedBy}]]',
            '\t{id}',
          ],
          empty: 'no settings change is remembered yet: `mao config set <key> <value>` makes one.',
        },
      ],
    },
  },
  { _tag: 'Tool', operation: 'config.diff' },
  { _tag: 'Tool', operation: 'config.search' },
  { _tag: 'Tool', operation: 'config.schema' },
  { _tag: 'Tool', operation: 'config.export' },
  { _tag: 'Tool', operation: 'config.import' },
  {
    _tag: 'Tool',
    operation: 'config.location',
    // Where the scope's settings live and what the file holds: a key/value block a person reads, the document itself
    // through `--json` (and `mao config export`, whose document is data). The path stays whole on its own line.
    render: {
      _tag: 'Text',
      lines: ['scope  {scope}', 'file   {location}', 'next: mao config get — every setting, its value and where it comes from'],
    },
  },

  // Workspaces, checkpoints, processes, code.
  {
    _tag: 'Tool',
    operation: 'workspaces.list',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: ['{thread}\t{base}\t{path}'],
          empty: 'no thread workspaces yet; `mao chat new "<text>" --workspace` creates one with its thread.',
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'workspaces.project',
    cli: { capabilities: ['tools', 'workspace'], positional: ['project'] },
    render: {
      _tag: 'Text',
      lines: [
        '{kind}\t{source}\t{root}',
        { each: 'repos', lines: ['{name}\t{vcs}\t{role}\t{project}[[\tbase {base}]]'], empty: 'no repository found.' },
        { each: 'skipped', lines: [{ status: 'skipped {.} (not a repository)' }] },
      ],
    },
  },
  { _tag: 'Tool', operation: 'workspaces.create' },
  // The directory alone, so `cd "$(mao workspaces path <thread>)"` works.
  {
    _tag: 'Tool',
    operation: 'workspaces.get',
    cli: { capabilities: ['tools', 'workspace'], path: ['workspaces', 'path'], aliases: [['workspaces', 'get']], positional: [threadArgument('thread')] },
    render: { _tag: 'Text', lines: ['{path}'] },
  },
  {
    _tag: 'Tool',
    operation: 'workspaces.status',
    cli: { capabilities: ['tools', 'workspace'], positional: [threadArgument('thread')] },
    render: {
      _tag: 'Text',
      lines: [
        '{workspace.path} · base {workspace.base}',
        '{status|chomp}',
        { when: '{revisions|count|unless:0}', lines: ['revisions above {workspace.base}:'] },
        { when: '{repos}', lines: [{ each: 'repos', lines: ['## {name}\t{vcs}\t{path}'] }] },
        {
          each: 'revisions',
          lines: ['{changeId}\t{description|firstLine|default:(no description)}{conflicted|yes:\tconflicted}{empty|yes:\tempty}'],
          empty: 'no revisions above the base.',
        },
      ],
    },
  },
  // The pull request family (workspace-jj; off until `workspace.pullRequests.secret` names a token): what a forge would
  // publish, the repository's pull requests, and opening one. Opening publishes to everyone with repository access, so
  // it is destructive and takes the input's own `confirm: true`.
  {
    _tag: 'Tool',
    operation: 'workspaces.startOptions',
    cli: { capabilities: ['tools', 'workspace'], path: ['workspaces', 'start-options'], flags: { project: 'project' } },
    render: {
      _tag: 'Text',
      lines: [
        '{project|default:(no workspace root)}\t{vcs|default:not a repository}\tnew threads: {mode}\tdefault base {base|default:none}',
        { each: 'bases', lines: ['{base}\t[[{date|time}\t]]{author}\t{description|brief:72}'], empty: 'no bases: threads work in the folder' },
        { each: 'workspaces', lines: ['workspace {name}\t{path}\t{description|brief:72}'] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'workspaces.startDefault',
    cli: {
      capabilities: ['tools', 'workspace'],
      path: ['workspaces', 'start-default'],
      positional: [{ field: 'mode' }],
      flags: { project: 'project', base: 'base' },
    },
    render: { _tag: 'Text', lines: [{ status: 'new threads in {project}: {mode}[[ from {base}]].' }] },
  },
  {
    _tag: 'Tool',
    operation: 'workspaces.startThread',
    cli: { capabilities: ['tools', 'workspace'], path: ['workspaces', 'start'], positional: [{ field: 'title' }], flags: { project: 'project', base: 'base' } },
    render: { _tag: 'Text', lines: ['{thread.id}\t{thread.title}', 'workspace {workspace.path} · base {workspace.base}'] },
  },
  {
    _tag: 'Tool',
    operation: 'workspaces.forgeInspection',
    cli: { capabilities: ['tools', 'workspace'], path: ['workspaces', 'forge'], positional: [threadArgument('thread')] },
    render: {
      _tag: 'Text',
      lines: [
        {
          when: '{supported|yes:1}',
          lines: ['{owner}/{repo}\tbranch {branch|default:(no single bookmark)}\t{clean|yes:clean,no:uncommitted changes}\tbase {base}'],
        },
        {
          when: '{supported|no:1}',
          lines: [{ status: 'this workspace spans several repositories: there is no single branch to publish.' }],
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'thread.pullRequest.list',
    cli: { capabilities: ['tools', 'workspace'], path: ['workspaces', 'pr', 'list'], positional: [threadArgument('thread')] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'pullRequests',
          lines: ['#{number}\t{state}\t{head} → {base}\t{title}\t{url}'],
          empty: 'no pull request matches; `mao workspaces pr open <thread> --title "<title>"` opens one.',
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'thread.pullRequest.open',
    destructive: true,
    cli: { capabilities: ['tools', 'workspace'], path: ['workspaces', 'pr', 'open'], positional: [threadArgument('thread')] },
    render: { _tag: 'Text', lines: ['#{number}\t{state}\t{head} → {base}\t{title}\t{url}'] },
  },
  { _tag: 'Tool', operation: 'workspaces.diff' },
  {
    _tag: 'Tool',
    operation: 'workspaces.snapshot',
    cli: { capabilities: ['tools', 'workspace'], flags: { message: { name: 'message', aliases: ['m'] } }, positional: [threadArgument('thread')] },
    render: { _tag: 'Text', lines: ['{changeId}\t{description}'] },
  },
  {
    _tag: 'Tool',
    operation: 'workspaces.integrate',
    cli: { capabilities: ['tools', 'workspace'], positional: [threadArgument('thread')] },
    render: {
      _tag: 'Text',
      lines: [
        {
          when: '{baseAdvanced|yes:1}',
          lines: [
            'integrated {revisions|count} revision(s) of thread {thread}[[ across {repos|count|unless:0} repositories]]: {base} → {revisions|first|pick:changeId|head:12}',
          ],
        },
        {
          when: '{upToDate|yes:1}',
          lines: [{ when: '{baseAdvanced|no:1}', lines: ['thread {thread}: nothing to integrate into {base}[[ across {repos|count|unless:0} repositories]]'] }],
        },
        {
          when: '{baseAdvanced|no:1}',
          lines: [
            {
              when: '{upToDate|no:1}',
              lines: [
                'rebased {revisions|count} revision(s) of thread {thread} onto {base}[[ across {repos|count|unless:0} repositories]]; {base} was not moved',
              ],
            },
          ],
        },
        {
          each: 'repos',
          lines: [
            { when: '{baseAdvanced|yes:1}', lines: ['{name}\t{vcs}\tintegrated'] },
            { when: '{upToDate|yes:1}', lines: [{ when: '{baseAdvanced|no:1}', lines: ['{name}\t{vcs}\tup to date'] }] },
            { when: '{upToDate|no:1}', lines: [{ when: '{baseAdvanced|no:1}', lines: ['{name}\t{vcs}\tnot moved'] }] },
          ],
        },
        // The caller's own working copy stays where it was: say how to build on the result.
        { when: '{baseAdvanced|yes:1}', lines: [{ status: '`jj new {base}` starts on it; `mao workspaces remove {thread}` drops the workspace.' }] },
        { status: '{note}' },
        {
          when: '{conflicts|count|unless:0}',
          lines: [{ status: '{conflicts|count} conflicted revision(s); resolve them in the workspace, then run this again.' }],
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'workspaces.remove',
    destructive: true,
    cli: { capabilities: ['tools', 'workspace'], positional: [threadArgument('thread')] },
    render: {
      _tag: 'Text',
      lines: ['removed {name}\t{path}', { status: '`mao workspaces create {thread}` makes a fresh one.' }],
    },
  },
  { _tag: 'Tool', operation: 'workspaces.recipe' },
  // A repository's history (workspace-jj, the Version control panel): the revision graph and one revision are reads;
  // fetching and undoing write the repository, and pushing publishes to the remote, so it is destructive and takes the
  // input's own `confirm: true`.
  {
    _tag: 'Tool',
    operation: 'vcs.log',
    cli: { capabilities: ['tools', 'workspace'] },
    render: {
      _tag: 'Text',
      lines: [
        '{vcs}  {root}  ({revset})',
        {
          each: 'revisions',
          lines: ['{shortId}\t{timestamp|time}\t{description|default:(no description)}{empty|yes:\t(empty)}{workingCopy|yes:\t@}{conflict|yes:\tconflicted}'],
          empty: 'no revision in this view; `mao vcs log --revset <revset>` reads another.',
        },
        { when: '{truncated|yes:1}', lines: [{ status: 'more revisions match; raise --limit or narrow --revset.' }] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'vcs.show',
    cli: { capabilities: ['tools', 'workspace'], positional: ['revision'] },
    render: {
      _tag: 'Text',
      lines: [
        '{changeId}  {commitId}',
        '{description|chomp|default:(no description)}',
        {
          each: 'files',
          lines: ['{status|map:added=A,modified=M,deleted=D,renamed=R,copied=C}  {path}[[  +{additions} -{deletions}]]'],
          empty: 'no file changed.',
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'vcs.diff',
    cli: { capabilities: ['tools', 'workspace'], positional: ['revision'] },
    render: {
      _tag: 'Text',
      lines: ['{patch|chomp|default:no change.}', { when: '{truncated|yes:1}', lines: [{ status: 'cut at 512 KB; pass --path to read one file.' }] }],
    },
  },
  { _tag: 'Tool', operation: 'vcs.fetch', cli: { capabilities: ['tools', 'workspace'] }, render: { _tag: 'Text', lines: ['{output|chomp|default:fetched.}'] } },
  {
    _tag: 'Tool',
    operation: 'vcs.push',
    destructive: true,
    cli: { capabilities: ['tools', 'workspace'] },
    render: { _tag: 'Text', lines: ['{output|chomp|default:pushed.}'] },
  },
  { _tag: 'Tool', operation: 'vcs.describe', cli: { capabilities: ['tools', 'workspace'] }, render: { _tag: 'Text', lines: ['{output|chomp|default:done.}'] } },
  { _tag: 'Tool', operation: 'vcs.edit', cli: { capabilities: ['tools', 'workspace'] }, render: { _tag: 'Text', lines: ['{output|chomp|default:done.}'] } },
  { _tag: 'Tool', operation: 'vcs.new', cli: { capabilities: ['tools', 'workspace'] }, render: { _tag: 'Text', lines: ['{output|chomp|default:done.}'] } },
  {
    _tag: 'Tool',
    operation: 'vcs.duplicate',
    cli: { capabilities: ['tools', 'workspace'] },
    render: { _tag: 'Text', lines: ['{output|chomp|default:done.}'] },
  },
  { _tag: 'Tool', operation: 'vcs.revert', cli: { capabilities: ['tools', 'workspace'] }, render: { _tag: 'Text', lines: ['{output|chomp|default:done.}'] } },
  { _tag: 'Tool', operation: 'vcs.rebase', cli: { capabilities: ['tools', 'workspace'] }, render: { _tag: 'Text', lines: ['{output|chomp|default:done.}'] } },
  {
    _tag: 'Tool',
    operation: 'vcs.bookmark.set',
    cli: { capabilities: ['tools', 'workspace'] },
    render: { _tag: 'Text', lines: ['{output|chomp|default:done.}'] },
  },
  { _tag: 'Tool', operation: 'vcs.tag.set', cli: { capabilities: ['tools', 'workspace'] }, render: { _tag: 'Text', lines: ['{output|chomp|default:done.}'] } },
  {
    _tag: 'Tool',
    operation: 'vcs.abandon',
    destructive: true,
    cli: { capabilities: ['tools', 'workspace'] },
    render: { _tag: 'Text', lines: ['{output|chomp|default:done.}'] },
  },
  { _tag: 'Tool', operation: 'vcs.undo', cli: { capabilities: ['tools', 'workspace'] }, render: { _tag: 'Text', lines: ['{output|chomp|default:undone.}'] } },
  { _tag: 'Tool', operation: 'checkpoints.create' },
  {
    _tag: 'Tool',
    operation: 'checkpoints.list',
    cli: { capabilities: ['tools', 'workspace', 'checkpoints'], flags: { threadId: 'thread' }, positional: [threadArgument('threadId')] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: [
            '{id}\t{createdAt|time}\tseq {messageSeq}\t[[{kind|map:jj=1,*=|guard}jj {jjChangeId|head:12}]][[{kind|map:jj=,*=1|guard}{fileCount} files]][[{kind|map:jj=,*=1|guard}{truncated|yes: (truncated)}]][[\t{label}]]',
          ],
          empty: 'no checkpoints yet; one is taken at the start of every agent turn.',
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'checkpoints.diff',
    cli: {
      capabilities: ['tools', 'workspace', 'checkpoints'],
      flags: { checkpointId: 'checkpoint', 'since.message': 'since-message', 'since.turn': 'since-turn', threadId: 'thread' },
      positional: [threadArgument('threadId')],
    },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'files',
          lines: ['{change|pad:9}{path|pad:32}\t+{additions|default:?}\t-{deletions|default:?}'],
          empty: 'no file changed since this checkpoint.',
        },
        { status: '{truncated|yes:more files changed than one page shows.}' },
        { status: '{patchTruncated|yes:the patch hit the maxBytes bound; raise --max-bytes or narrow the range.}' },
        '{patch}',
        '{conversation.newMessages}{conversation.truncated|yes:+} message(s) after seq {messageSeq}',
      ],
    },
  },
  { _tag: 'Tool', operation: 'checkpoints.rewind', destructive: true },
  {
    _tag: 'Tool',
    operation: 'processes.list',
    cli: { capabilities: ['tools', 'processes'], aliases: [['ps']] },
    render: {
      _tag: 'Text',
      lines: [{ each: '', lines: [processLine], empty: 'no processes yet; `mao processes start <name> "<command>"` starts one.' }],
    },
  },
  {
    _tag: 'Tool',
    operation: 'processes.count',
    cli: { capabilities: ['tools', 'processes'] },
    render: { _tag: 'Text', lines: ['running  {running}', 'failed   {failed}'] },
  },
  { _tag: 'Tool', operation: 'processes.logs' },
  {
    _tag: 'Tool',
    operation: 'processes.probe',
    cli: { capabilities: ['tools', 'processes'], positional: ['url'] },
    render: { _tag: 'Text', lines: ['{verdict}  {url}', { status: '{detail}' }] },
  },
  {
    _tag: 'Tool',
    operation: 'processes.start',
    cli: { capabilities: ['tools', 'processes'], positional: ['name', 'command'] },
    render: {
      _tag: 'Text',
      lines: [processLine, { status: 'logs: mao processes logs {name} -f' }],
    },
  },
  {
    _tag: 'Tool',
    operation: 'processes.stop',
    cli: { capabilities: ['tools', 'processes'], positional: ['name'] },
    render: { _tag: 'Text', lines: [processLine] },
  },
  {
    _tag: 'Tool',
    operation: 'processes.restart',
    cli: { capabilities: ['tools', 'processes'], positional: ['name'] },
    render: { _tag: 'Text', lines: [processLine] },
  },
  { _tag: 'Tool', operation: 'processes.shutdown', destructive: true },
  {
    _tag: 'Tool',
    operation: 'processes.input',
    cli: { capabilities: ['tools', 'processes'], positional: ['name', 'data'] },
  },
  {
    _tag: 'Tool',
    operation: 'processes.resize',
    cli: { capabilities: ['tools', 'processes'], positional: ['name'] },
  },
  // A terminal panel's shell: owner only (the plugin refuses anyone else).
  {
    _tag: 'Tool',
    operation: 'terminal.list',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: ['{name}\t{status}\t{pid|default:-}\t{cwd}'],
          empty: 'no terminals yet; open one from the palette (Terminal) or `mao terminal open`.',
        },
      ],
    },
  },
  { _tag: 'Tool', operation: 'terminal.open', render: { _tag: 'Text', lines: ['{name}\t{status}\t{pid|default:-}\t{cwd}'] } },
  { _tag: 'Tool', operation: 'terminal.input', cli: { positional: ['name', 'data'] } },
  { _tag: 'Tool', operation: 'terminal.resize', cli: { positional: ['name'] } },
  { _tag: 'Tool', operation: 'terminal.close', cli: { positional: ['name'] }, render: { _tag: 'Text', lines: ['{name}\t{status}'] } },
  {
    _tag: 'Tool',
    operation: 'code.diagnostics',
    cli: { capabilities: ['tools', 'code-intel'], flags: { paths: 'file' }, positional: ['paths'] },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'diagnostics', lines: ['{file}:{line}:{col}\t{severity}\t{message}'] },
        '[[{diagnostics|count|map:0=1,*=|guard}{checked|count|unless:0|guard}no diagnostics in {checked|count} file(s).]]',
        { status: '{truncated|yes:more diagnostics than the cap; fix these first.}' },
        { each: 'unchecked', lines: [{ status: 'unchecked {file}: {reason}' }] },
      ],
    },
  },
  { _tag: 'Tool', operation: 'code.symbols' },
  { _tag: 'Tool', operation: 'code.renamePreview' },
  { _tag: 'Tool', operation: 'code.rename' },
  { _tag: 'Tool', operation: 'code.actions' },
  { _tag: 'Tool', operation: 'code.applyAction' },

  // Session archive.
  {
    _tag: 'Tool',
    operation: 'sessions.sources',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'sources',
          lines: [
            '{source}\t{enabled|yes:enabled}{enabled|no:disabled}\t{sessions} sessions\t{lastIndexedAt|time|default:never indexed}',
            { each: 'roots', lines: ['\t{.}'] },
            { status: '  {hint}' },
          ],
        },
      ],
    },
  },
  { _tag: 'Tool', operation: 'sessions.enable' },
  { _tag: 'Tool', operation: 'sessions.importRecent' },
  {
    _tag: 'Tool',
    operation: 'sessions.index',
    render: {
      _tag: 'Text',
      lines: [
        'scanned {scanned} · indexed {indexed} · unchanged {unchanged} · removed {removed} · unsupported {unsupported} · failed {failed|count}',
        { each: 'failed', lines: [{ status: 'failed {path}: {reason}' }] },
        { status: '{unsupported|yes:compressed Codex rollouts (.jsonl.zst) are not read; decompress them to index them.}' },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'sessions.search',
    cli: { positional: ['query'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'hits',
          lines: ['{session.id}\t{session.updatedAt|time}\t{session.title}', '\t{snippet}'],
          empty: 'no sessions matched. `mao sessions sources` shows what is indexed.',
        },
        { status: '{indexing|yes:an index pass is still running; results may grow.}' },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'sessions.show',
    render: {
      _tag: 'Text',
      lines: [
        '{session.title}',
        '{session.id} · {session.messages} messages · {session.cwd|default:(no directory)} · {session.path|default:maocode thread}',
        { each: 'messages', lines: ['\n[{seq}] {role}[[ · {at|time}]]\n{text}'] },
        { status: '[[more: `mao sessions show {session.id} --offset {next}`]]' },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'sessions.import',
    render: {
      _tag: 'Text',
      lines: ['imported {@input.id} as thread {id}: {title}', { status: 'continue it with `mao repl --resume {id}`' }],
    },
  },
  {
    _tag: 'Tool',
    operation: 'sessions.dshList',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'sessions',
          lines: ['{thread}\t{updatedAt|time}\t{working|yes:working · }{title}', '\t{cwd|default:(no folder)}'],
          empty: 'no DSH sessions on this machine.',
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'sessions.dshGet',
    render: { _tag: 'Text', lines: ['{title}', '{thread} · {cwd|default:(no folder)}{working|yes: · working}', '{link}'] },
  },
  { _tag: 'Internal', operation: 'sessions.dshWatch', reason: 'subscription: the thread list’s DSH group follows it; tools call sessions.dshList' },
  {
    _tag: 'Tool',
    operation: 'sessions.settings.preview',
    render: {
      _tag: 'Text',
      lines: [
        '{source} settings: {items|count} item(s); `sessions.settings.apply` imports the new ones.',
        { each: 'items', lines: ['{status}\t{kind}\t{name}\t{summary}[[\tsecrets: {secrets|join:, }]]', { status: '{reason}' }] },
        { each: 'files', lines: [{ status: '{path}: {status}[[ — {reason}]]' }] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'sessions.settings.apply',
    destructive: true,
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'applied',
          lines: ['{ok|yes:applied}{ok|no:failed}\t{id}[[\t{error}]]'],
          empty: 'nothing was applied.',
        },
        { each: 'skipped', lines: [{ status: 'skipped {id}: {reason}' }] },
      ],
    },
  },

  // Skills (the skills plugin marks them; this adds the rendering).
  {
    _tag: 'Tool',
    operation: 'skills.list',
    cli: { positional: ['query'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: ['{name}  ({origin}[[, pack {pack}]])  {description}'],
          empty: 'no skills; install some with a pack (mao packs install <folder>) or add .agents/skills/<name>/SKILL.md',
        },
      ],
    },
  },

  // The board (the backlog plugin marks its operations; these add the renderings and completions).
  {
    _tag: 'Tool',
    operation: 'backlog.list',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'columns',
          lines: [
            '{name} ({id})',
            {
              each: 'items',
              where: { field: 'status', equals: '{id}' },
              lines: [
                '  b:{id}\t{priority|unless:none|default:-}\t{claim.holder.id|default:-}\t[[!{attention|unless:none}]]{attention|unless:none|missing:-}\t{title}',
              ],
              empty: '  -',
            },
          ],
        },
        { status: '{items|count} item(s); `mao backlog get <id>` shows one, `mao backlog move <id> --status <column>` moves it.' },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'backlog.get',
    complete: { id: { list: 'backlog.list', rows: 'items' } },
    render: {
      _tag: 'Text',
      lines: [
        'b:{item.id}  {item.title}',
        '{item.status} · {item.priority|unless:none|default:no priority} · {item.claim.holder.id|default:unclaimed}[[ · ! {item.attention|unless:none}[[: {item.attentionNote}]]]][[ · tags {item.tags|join}]]',
        'spent {spent.costMicros|dollars} · {spent.calls} calls · {spent.tokens} tokens[[ · last: {activity|last|pick:kind} {activity|last|pick:at|time}]]',
        '[[children {children|join}]]',
        '[[\n{item.body}]]',
        { each: 'comments', lines: ['', '{author.id} · {at|time}', '{body}'] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'backlog.move',
    complete: { id: { list: 'backlog.list', rows: 'items' }, status: { list: 'backlog.list', rows: 'columns' } },
    render: { _tag: 'Text', lines: ['b:{id} → {status}[[ (revision {revision})]]'] },
  },
  {
    _tag: 'Tool',
    operation: 'backlog.capture',
    render: { _tag: 'Text', lines: [{ each: '', lines: ['b:{id}\t{status}\t{title}'] }] },
  },
  {
    _tag: 'Tool',
    operation: 'backlog.triage',
    complete: { ids: { list: 'backlog.list', rows: 'items' } },
    render: { _tag: 'Text', lines: [{ each: '', lines: ['b:{id}\t{outcome}\t{reason}'], empty: 'the inbox is empty' }] },
  },
  {
    _tag: 'Tool',
    operation: 'backlog.reorder',
    complete: { ids: { list: 'backlog.list', rows: 'items' }, after: { list: 'backlog.list', rows: 'items' } },
    render: { _tag: 'Text', lines: [{ each: '', lines: ['b:{id}\t{status}\t{title}'], empty: 'already in that order' }] },
  },
  {
    _tag: 'Tool',
    operation: 'backlog.sync',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: [
            '{source}\timported {imported|count} · updated {updated|count} · pushed {pushed|count} · flagged {flagged|count}[[ · error: {error}]]',
            { each: 'flagged', lines: ['  b:{id}\t{reason}'] },
          ],
          empty: 'no tracker configured; add one under plugins.builtin.backlog.config.sources.',
        },
      ],
    },
  },
  // Dogfooding (plans/21-dogfood.md): these printed the whole item as JSON, and `start` named no next step.
  { _tag: 'Tool', operation: 'backlog.create', render: { _tag: 'Text', lines: [backlogItemLine] } },
  ...['backlog.update', 'backlog.claim', 'backlog.release'].map((operation): Exposure => ({
    _tag: 'Tool',
    operation,
    complete: { id: { list: 'backlog.list', rows: 'items' } },
    render: { _tag: 'Text', lines: [backlogItemLine] },
  })),
  {
    _tag: 'Tool',
    operation: 'backlog.comment',
    complete: { id: { list: 'backlog.list', rows: 'items' } },
    render: { _tag: 'Text', lines: ['commented on b:{item} as {author.id}'] },
  },
  {
    _tag: 'Tool',
    operation: 'backlog.start',
    complete: { id: { list: 'backlog.list', rows: 'items' } },
    render: {
      _tag: 'Text',
      lines: [
        'b:{item.id} {item.status}: run {runId} on thread {threadId}',
        '[[workspace {workspace}]]',
        { status: 'next: `mao runs show {runId}` (a parked run: `mao runs approve {runId}`), then `mao review list` (review gate: {reviewMode})' },
      ],
    },
  },
  { _tag: 'Tool', operation: 'backlog.remove', complete: { id: { list: 'backlog.list', rows: 'items' } } },

  // MCP servers and events: `mao mcp list|refresh` are the names people know; `mao mcp servers …` stays an alias.
  {
    _tag: 'Tool',
    operation: 'mcp.servers.list',
    cli: { capabilities: [], path: ['mcp', 'list'], aliases: [['mcp', 'servers', 'list']] },
    // A header and one server a row: the tab-joined line this replaced had no header, and the failure reason — the
    // longest cell — ran off an 80-column terminal. A table gives the prose column the room it has and cuts it there,
    // while `--json` keeps every character. The state and its reason are what this view is for; what a server runs is
    // `mao mcp servers config`'s, which is where a command line stays whole.
    render: {
      _tag: 'Table',
      columns: [
        { label: 'SERVER', value: '{name}' },
        { label: 'TRANSPORT', value: '{transport}' },
        { label: 'STATE', value: '{state}' },
        { label: 'ERROR', value: '{error}' },
      ],
      empty: mcpNoServers,
    },
  },
  { _tag: 'Tool', operation: 'mcp.servers.add' },
  // `mao mcp login <name>` runs both halves with a loopback redirect; the generated `mao mcp servers login|loginComplete`
  // are the halves for a client that brings its own redirect.
  {
    _tag: 'Tool',
    operation: 'mcp.servers.login',
    render: { _tag: 'Text', lines: ['open {authorizationUrl} to sign in to {name}; then: mao mcp servers login-complete --state {state} --code <code>'] },
  },
  { _tag: 'Tool', operation: 'mcp.servers.loginComplete', render: { _tag: 'Text', lines: ['signed in to {name}: {state}'] } },
  {
    _tag: 'Tool',
    operation: 'mcp.servers.logout',
    destructive: true,
    cli: { capabilities: [], path: ['mcp', 'logout'], aliases: [['mcp', 'servers', 'logout']], positional: ['name'] },
    render: { _tag: 'Text', lines: ['{signedOut|map:true=signed out of,*=no sign-in stored for} {name}; sign in: mao mcp login {name}'] },
  },
  {
    _tag: 'Tool',
    operation: 'mcp.servers.remove',
    destructive: true,
    cli: { capabilities: [], path: ['mcp', 'remove'], aliases: [['mcp', 'servers', 'remove']], positional: ['name'] },
    render: { _tag: 'Text', lines: ['removed {name}; next: mao mcp add {name} -- <command>'] },
  },
  // The switch beside each server in the composer's MCP servers panel: off keeps its configuration, on connects it again.
  {
    _tag: 'Tool',
    operation: 'mcp.servers.disable',
    cli: { capabilities: [], path: ['mcp', 'disable'], aliases: [['mcp', 'servers', 'disable']], positional: ['name'] },
    render: { _tag: 'Text', lines: ['{name} is off: its tools are gone, its configuration stays; next: mao mcp enable {name}'] },
  },
  {
    _tag: 'Tool',
    operation: 'mcp.servers.enable',
    cli: { capabilities: [], path: ['mcp', 'enable'], aliases: [['mcp', 'servers', 'enable']], positional: ['name'] },
    render: { _tag: 'Text', lines: ['{name} is on: {state}'] },
  },
  {
    _tag: 'Tool',
    operation: 'mcp.servers.refresh',
    cli: { capabilities: [], path: ['mcp', 'refresh'], aliases: [['mcp', 'servers', 'refresh']], positional: ['name'] },
    // A refresh that reconnected nothing printed nothing, so a person could not tell it ran. The count says it
    // happened, each server says how it came back, and the last line names where the reason and the retry are.
    render: {
      _tag: 'Text',
      lines: [
        { when: '{@count|map:0=,*=ok}', lines: ['✓ refreshed {@count} server{@count|map:1=,*=s}'] },
        { each: '', lines: ['{name}: {state}'], empty: mcpNoServers },
        {
          when: '{@count|map:0=,*=ok}',
          lines: ['mao mcp list says why a server failed; mao mcp refresh <name> retries one'],
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'mcp.servers.config',
    // The stored configuration as a table rather than the pretty JSON a terminal was printing. `state` is what the
    // configuration itself says: a stored entry, so `configured`. Whether it connects is `mcp.servers.list`'s answer —
    // this operation never contacts a server. The target is the command or the URL alone: arguments are `--json`'s, so
    // every cell here is one word and a terminal has no reason to cut one.
    render: {
      _tag: 'Table',
      columns: [
        { label: 'SERVER', value: '{server.name}' },
        { label: 'TRANSPORT', value: '{server.transport._tag|map:Stdio=stdio,Http=http}' },
        { label: 'TARGET', value: '{server.transport.command}{server.transport.url}' },
        { label: 'STATE', value: 'configured' },
      ],
      empty: mcpNoServers,
    },
  },
  {
    _tag: 'Tool',
    operation: 'mcp.approvals.list',
    cli: { capabilities: [], path: ['mcp', 'approvals'] },
    render: {
      _tag: 'Table',
      columns: [
        { label: 'CLIENT', value: '{client}' },
        { label: 'OPERATIONS', value: '{operations}' },
        { label: 'GRANTED BY', value: '{grantedBy}' },
        { label: 'ID', value: '{id}' },
      ],
      empty: 'no standing approvals; next: mao mcp approvals grant <client> <operation or prefix.*>',
    },
  },
  {
    _tag: 'Tool',
    operation: 'mcp.approvals.grant',
    cli: { capabilities: [], path: ['mcp', 'approvals', 'grant'], positional: ['client', 'operations'] },
    render: {
      _tag: 'Text',
      lines: ['✓ {client} runs {operations} without asking; destructive calls still ask; undo: mao mcp approvals revoke {id}'],
    },
  },
  {
    _tag: 'Tool',
    operation: 'mcp.approvals.revoke',
    cli: { capabilities: [], path: ['mcp', 'approvals', 'revoke'], positional: ['id'] },
    render: { _tag: 'Text', lines: ['{revoked|map:true=revoked,*=no such approval} {id}; list: mao mcp approvals'] },
  },
  { _tag: 'Tool', operation: 'events.publish' },
  {
    _tag: 'Tool',
    operation: 'events.recent',
    render: {
      _tag: 'Table',
      rows: '',
      columns: [
        { label: 'SEQ', value: '{seq}' },
        { label: 'SOURCE', value: '{source}' },
        { label: 'TYPE', value: '{type}' },
        { label: 'SUBJECT', value: '{subject}' },
      ],
      // The payload is the reader's (`--json`): a terminal shows what happened, not the frame an automation replays.
      empty: 'no events retained; next: mao events publish --source demo --type demo.ping',
    },
  },

  // Federation, fleet and tests.
  { _tag: 'Tool', operation: 'installation.info' },
  { _tag: 'Tool', operation: 'capabilities.list' },
  { _tag: 'Tool', operation: 'capabilities.grant' },
  { _tag: 'Tool', operation: 'capabilities.accept' },
  { _tag: 'Tool', operation: 'capabilities.revoke', destructive: true },
  { _tag: 'Tool', operation: 'hosting.export', destructive: true },
  { _tag: 'Tool', operation: 'hosting.import' },
  { _tag: 'Tool', operation: 'fleet.workers' },
  { _tag: 'Tool', operation: 'fleet.enroll' },
  { _tag: 'Tool', operation: 'fleet.run' },
  { _tag: 'Tool', operation: 'tests.plan' },
  { _tag: 'Tool', operation: 'tests.run' },

  // Review reads besides the decisions the reviews plugin marks.
  {
    _tag: 'Tool',
    operation: 'reviews.changes',
    cli: { flags: { threadId: 'thread', runId: 'run' } },
    render: {
      _tag: 'Text',
      lines: [
        'changes ({source|map:jj=the thread workspace,none=nothing to review,tool-calls=the files its tool calls wrote}): {files|count} {files|count|map:1=file,*=files}{truncated|yes: (truncated)}',
        { each: 'files', lines: ['{status|map:added=A,modified=M,deleted=D,renamed=R}  [[{oldPath} → ]]{path}  +{additions} -{deletions}'] },
        { when: '{files|count|map:0=1,*=}', lines: ['no file changed; `mao threads changes <thread>` reads a workspace diff.'] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'reviews.mode',
    cli: { flags: { runId: 'run', threadId: 'thread' } },
    render: {
      _tag: 'Text',
      lines: [
        '{mode|map:off=off: the run ends without a review,human=a person reviews it,agent=a reviewer agent reads it first,agent-then-human=a reviewer agent reads it and a person decides}',
        'next: `mao config set plugins.builtin.reviews.config.mode <mode>`',
      ],
    },
  },

  // Watchtower.
  {
    _tag: 'Tool',
    operation: 'watchtower.sources',
    render: {
      _tag: 'Table',
      rows: '',
      columns: [
        { label: 'SOURCE', value: '{source.id}' },
        { label: 'NAME', value: '{source.name}' },
        { label: 'COHORT', value: '{source.cohort|default:default}' },
        { label: 'LAST SCAN', value: '{lastScanAt|time|head:10|default:never}' },
        { label: 'HEAD', value: '{lastHead|head:12|default:none}' },
      ],
      empty: 'no watched projects; next: mao watchtower scan --offline',
    },
  },
  {
    _tag: 'Tool',
    operation: 'watchtower.scan',
    cli: { capabilities: ['watchtower', 'models'], flags: { sources: 'source' } },
    render: {
      _tag: 'Text',
      lines: [
        'scan {scanId}',
        {
          each: 'sources',
          lines: [
            '{sourceId}\t{head|head:12|default:no git head}\t{commits|count} new commit(s)\t+{featuresAdded|count}/-{featuresRemoved|count} features\t{signalCount} signals',
            { each: 'featuresAdded', lines: ['  + {.}'] },
            { each: 'featuresRemoved', lines: ['  - {.}'] },
          ],
        },
        { each: 'sources', lines: [{ each: 'warnings', lines: [{ status: '{sourceId}: {.}' }] }] },
      ],
    },
  },
  { _tag: 'Tool', operation: 'watchtower.featuremap' },
  {
    _tag: 'Tool',
    operation: 'watchtower.report',
    cli: { capabilities: ['watchtower'], flags: { writeTo: 'write' } },
    render: {
      _tag: 'Text',
      lines: [
        { when: '{written|missing:1}', lines: ['{markdown|chomp}'] },
        '{written}',
        { status: 'report {reportId} recorded; `mao watchtower diff` compares the next scans against it.' },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'watchtower.diff',
    cli: { capabilities: ['watchtower'] },
    render: {
      _tag: 'Text',
      lines: [
        '{sinceReportId|missing:no report recorded yet: everything scanned counts as new.}[[since report {sinceReportId}]]',
        {
          each: 'sources',
          lines: [
            '{sourceId}\t{commits|count} commit(s)\t+{featuresAdded|count}/-{featuresRemoved|count} features',
            { each: 'commits', take: 5, lines: ['  {hash|head:12} {subject}'] },
          ],
        },
        { each: 'statusChanges', lines: ['{featureId}\t{projectId}\t{before} → {after}'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'watchtower.runs',
    cli: { capabilities: ['watchtower'] },
    render: {
      _tag: 'Table',
      columns: [
        { label: 'STARTED', value: '{startedAt|time}' },
        { label: 'FINISHED', value: '{finishedAt|time|default:still running}' },
        { label: 'SOURCES', value: '{sourcesScanned}' },
        { label: 'NEW', value: '{newItems}' },
        { label: 'ERROR', value: '{error|firstLine|brief:60|default:}' },
      ],
      empty: 'no run recorded yet; `mao watchtower scan` scans now, and an installation with the weekly schedule enabled records one per firing.',
    },
  },

  // Internal: subscriptions (tools are unary calls; views and `mao … tail`/`watch` follow them).
  { _tag: 'Internal', operation: 'threads.watch', reason: 'subscription: the thread list and `mao threads tail` follow it; tools are unary calls' },
  { _tag: 'Internal', operation: 'messages.watch', reason: 'subscription: the thread view and `mao threads tail` follow it; tools are unary calls' },
  { _tag: 'Internal', operation: 'runs.watch', reason: 'subscription: `mao runs watch` and the run views follow it; tools are unary calls' },
  { _tag: 'Internal', operation: 'inbox.watch', reason: 'subscription: the inbox views follow it; inbox.list is the exposed read' },
  { _tag: 'Internal', operation: 'backlog.watch', reason: 'subscription: the board follows it; backlog.list is the exposed read' },
  {
    _tag: 'Internal',
    operation: 'events.watch',
    reason: 'subscription: automations and MCP resource subscribers follow it; events.recent is the exposed read',
  },
  { _tag: 'Internal', operation: 'agent.events', reason: 'subscription: turn progress the REPL, TUI and web views draw; runs.get is the exposed read' },
  {
    _tag: 'Internal',
    operation: 'agent.stopCheck',
    reason: 'seam: the agent loop asks it before a turn stops; Stop hooks and policies answer it with a finalize',
  },
  { _tag: 'Internal', operation: 'terminal.follow', reason: 'subscription: the terminal panel streams its screen; processes.logs is the exposed read' },
  { _tag: 'Internal', operation: 'processes.follow', reason: 'subscription: `mao processes logs --follow` streams it; processes.logs is the exposed read' },
  { _tag: 'Internal', operation: 'config.changes', reason: 'subscription: live views and live-applying plugins follow it; config.diff is the exposed read' },
  { _tag: 'Internal', operation: 'triggers.run', reason: 'subscription: the trigger supervisor `mao serve` holds; triggers.history is the exposed read' },
  { _tag: 'Internal', operation: 'triggers.source', reason: 'subscription internal to the triggers plugin: one source’s events from its cursor' },
  { _tag: 'Internal', operation: 'relay.serve', reason: 'stream the server profile holds for the relay connection; relay.status is the exposed read' },
  { _tag: 'Internal', operation: 'models.invoke', reason: 'stream that spends money per call: people reach models through chat, agents through agent.run' },

  // Internal: seams and steps other operations drive.
  { _tag: 'Internal', operation: 'tools.exposed', reason: 'the raw exposure marks; tools.list resolves them against the registry and is the exposed read' },
  {
    _tag: 'Internal',
    operation: 'agent.run',
    reason: 'starts a model turn on pending messages: chat, -p, the REPL and the web composer call it after messages.send',
  },
  {
    _tag: 'Internal',
    operation: 'agent.external.account',
    reason: 'agent runtimes report the account of a wrapped official CLI; accounts.status is the exposed read',
  },
  {
    _tag: 'Internal',
    operation: 'agent.external.rateLimits',
    reason: 'agent runtimes report rate limits of a wrapped official CLI; accounts.quota is the exposed read',
  },
  { _tag: 'Internal', operation: 'agent.external.accountFailed', reason: 'agent runtimes report a refused account; accounts.status is the exposed read' },
  { _tag: 'Internal', operation: 'accounts.markRefused', reason: 'model routing seam: a provider adapter marks an account refused' },
  { _tag: 'Internal', operation: 'accounts.observeRateLimits', reason: 'model routing seam: provider adapters feed observed rate limits' },
  { _tag: 'Internal', operation: 'accounts.rank', reason: 'model routing seam: ranks accounts for one call' },
  { _tag: 'Internal', operation: 'models.payers', reason: 'model routing seam: the accounts a route may try, read through models.routes' },
  { _tag: 'Internal', operation: 'accounts.select', reason: 'model routing seam: picks the account a call runs as' },
  { _tag: 'Internal', operation: 'models.account', reason: 'model routing seam: which account pays for one call (references only)' },
  { _tag: 'Internal', operation: 'usage.record', reason: 'model adapters record each call; usage.report is the exposed read' },
  { _tag: 'Internal', operation: 'health.report', reason: 'plugins report their own background failures; health.list is the exposed read' },
  { _tag: 'Internal', operation: 'memory.digest', reason: 'prompt assembly for the agent loop; memory.search and memory.list are the exposed reads' },
  { _tag: 'Internal', operation: 'config.write', reason: 'the `mao config edit` editor flow; config.set, config.unset and config.import change settings' },
  { _tag: 'Internal', operation: 'backlog.tracker.fetch', reason: 'tracker adapter seam a tracker plugin implements; backlog.sync drives it' },
  { _tag: 'Internal', operation: 'backlog.tracker.push', reason: 'tracker adapter seam a tracker plugin implements; backlog.sync drives it' },
  { _tag: 'Internal', operation: 'delegation.report', reason: 'the trigger agent.delegate creates calls it to wake the coordinator' },
  { _tag: 'Internal', operation: 'identities.ensure', reason: 'key management step capabilities.grant and capabilities.accept run' },
  { _tag: 'Internal', operation: 'resources.announce', reason: 'federation peer protocol: the owner pushes host records' },
  { _tag: 'Internal', operation: 'resources.resolve', reason: 'federation peer routing lookup the remote thread client runs' },
  { _tag: 'Internal', operation: 'revocations.accept', reason: 'federation peer protocol: the owner pushes revocations to the host' },
  {
    _tag: 'Internal',
    operation: 'inbox.readCommitted',
    reason: 'internal to the inbox plugin: the reads it committed, settled by finalize taps; inbox.markRead is the exposed write',
  },
  { _tag: 'Internal', operation: 'notifications.deliver', reason: 'internal to the inbox plugin: delivery channels observe it' },
  { _tag: 'Internal', operation: 'notifications.terminal', reason: 'tool and process output carries terminal notifications into it' },
  { _tag: 'Internal', operation: 'notify.act', reason: 'delivery seam: applies a notification action as the local event recipient' },
  { _tag: 'Internal', operation: 'notify.publish', reason: 'producer seam: plugins publish their notification events through Notify.publish' },
  { _tag: 'Internal', operation: 'notify.resolve', reason: 'producer seam: plugins close the notifications they published through Notify' },
  { _tag: 'Internal', operation: 'notify.reconcile', reason: 'producer seam: plugins page a snapshot of their open notifications through Notify' },
  { _tag: 'Internal', operation: 'reviews.open', reason: 'called by a run body when its agent stops' },
  { _tag: 'Internal', operation: 'reviews.decision', reason: 'the held run reads its stored decision after the event' },
  { _tag: 'Internal', operation: 'envelopes.invoke', reason: 'runs an asking call admitted by an active envelope; envelopes.create is the exposed write' },
  { _tag: 'Internal', operation: 'runs.recover', reason: 'boot step: the runtime resumes stranded runs at start' },
  { _tag: 'Internal', operation: 'runs.drive', reason: 'the durable run engine drives a run step by step' },
  { _tag: 'Internal', operation: 'runs.forkInput', reason: 'registry: runs.fork asks the run kind for the forked input; callers use runs.fork' },
  { _tag: 'Internal', operation: 'runs.body', reason: 'the seam each run kind implements' },
  { _tag: 'Internal', operation: 'triggers.admit', reason: 'guard seam: budgets refuse a trigger fire here' },
  { _tag: 'Internal', operation: 'triggers.check', reason: 'internal to the triggers plugin: decodes a source config' },
  { _tag: 'Internal', operation: 'triggers.webhook', reason: 'one HTTP delivery to a webhook trigger, verified by its signature' },

  // Internal: agent tools scoped to a thread workspace (a person uses their own editor and shell).
  { _tag: 'Internal', operation: 'workspace.root', reason: 'agent tool: the thread workspace every file and shell tool resolves against' },
  { _tag: 'Internal', operation: 'fs.read', reason: 'agent tool scoped to a thread workspace; a person uses their editor' },
  { _tag: 'Internal', operation: 'fs.readImage', reason: 'the timeline image preview (base64 a page draws); agents read files with fs.read' },
  { _tag: 'Internal', operation: 'fs.write', reason: 'agent tool scoped to a thread workspace; a person uses their editor' },
  { _tag: 'Internal', operation: 'fs.edit', reason: 'agent tool scoped to a thread workspace; a person uses their editor' },
  { _tag: 'Internal', operation: 'fs.applyPatch', reason: 'agent tool scoped to a thread workspace; a person uses their editor' },
  { _tag: 'Internal', operation: 'fs.glob', reason: 'agent tool scoped to a thread workspace; a person uses their shell' },
  { _tag: 'Internal', operation: 'fs.grep', reason: 'agent tool scoped to a thread workspace; a person uses their shell' },
  // Not a tool: a source for the composer's `@` completion list, which a full client asks for (`@ui`). An agent that
  // wants paths already has fs.glob, and a person at a shell has completion of their own.
  { _tag: 'Internal', operation: 'fs.mentions', reason: 'composer completion source; agents use fs.glob' },
  { _tag: 'Internal', operation: 'fs.list', reason: 'the Files panel tree (one folder a page draws); agents list with fs.glob' },
  { _tag: 'Internal', operation: 'fs.readText', reason: 'the Files panel viewer (one whole file a page shows); agents read with fs.read' },
  { _tag: 'Internal', operation: 'fs.watch', reason: 'the Files panel live refresh (a file or folder a page shows); agents re-read with fs.read' },
  // A file reference's Show in Finder, and `mao fs reveal <path>` at the machine's own shell; any other caller is refused.
  {
    _tag: 'Tool',
    operation: 'fs.reveal',
    title: 'Show a workspace file in Finder',
    cli: { positional: ['path'], capabilities: [] },
    render: { _tag: 'Text', lines: [{ status: 'shown {path}' }] },
  },
  {
    _tag: 'Internal',
    operation: 'shell.run',
    reason: 'agent tool scoped to a thread workspace; a person uses their shell (`mao processes start` for long-running ones)',
  },
  { _tag: 'Internal', operation: 'shell.output', reason: 'agent tool: reads a background job shell.run started' },
  { _tag: 'Internal', operation: 'shell.kill', reason: 'agent tool: stops a background job shell.run started' },
  { _tag: 'Internal', operation: 'code.run', reason: 'codemode agent tool: runs agent-written TypeScript in a sandbox' },
  { _tag: 'Internal', operation: 'code.api', reason: 'codemode agent tool: the typed API code.run scripts call' },
]
