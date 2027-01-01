import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** A thread id argument that falls back to the thread of the agent turn the command runs in. */
const threadArgument = (field: string) => ({ field, env: 'NOTRE_THREAD_ID' })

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

/** The harness catalog’s threads rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'threads.list',
    cli: { capabilities: [], flags: { includeArchived: 'all' }, server: { orHere: true } },
    completes: { fields: ['threadId', 'thread'], rows: 'threads', label: 'title' },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'threads',
          lines: ['{id}\t{updatedAt|time}\t{title}'],
          empty: 'no threads yet; create one with `notre threads new "<title>"`, and `notre threads list --all` shows the archived ones.',
        },
        { status: '[[more threads: notre threads list --cursor {next}]]' },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'threads.search',
    cli: { capabilities: [], positional: ['query'], flags: { includeArchived: 'all' }, server: { orHere: true } },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'hits',
          lines: [
            '{thread.id}\t{thread.title}\t{matches} match(es)\t{snippet}[[\tarchived {thread.archivedAt|time}]]',
            { each: 'messages', lines: ['  {id}\t{at|time}\t{author.id}\t{snippet}'] },
            { each: 'outputs', lines: ['  {id}\t{at|time}\ttool {kind}[[ {tool}]]\t{snippet}'] },
          ],
          empty: 'nothing matched.',
        },
        { each: 'notSearched', lines: ['not searched: {.}'] },
        { when: '{note}', lines: ['{note}'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'threads.rename',
    cli: { capabilities: ['sessions'], positional: [threadArgument('thread'), 'title'], server: {} },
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
    cli: { capabilities: [], positional: [threadArgument('thread')], server: {} },
    render: { _tag: 'Text', lines: ['archived {id}[[ since {archivedAt|time}]]\t{title}'] },
  },

  {
    _tag: 'Tool',
    operation: 'threads.unarchive',
    cli: { capabilities: [], positional: [threadArgument('thread')], server: {} },
    render: { _tag: 'Text', lines: ['unarchived {id}\t{title}'] },
  },

  {
    _tag: 'Tool',
    operation: 'threads.mark',
    cli: { capabilities: [], positional: [threadArgument('thread')], server: {} },
    render: {
      _tag: 'Text',
      lines: ['{thread}\tpinned {pinned|yes:yes}{pinned|no:no}\tdone {done|yes:yes}{done|no:no}[[\tsnoozed until {snoozedUntil|time}]]'],
    },
  },

  {
    _tag: 'Tool',
    operation: 'threads.markAllRead',
    cli: { capabilities: [], server: {} },
    render: { _tag: 'Text', lines: ['marked {marked} read'] },
  },

  {
    _tag: 'Tool',
    operation: 'threads.facts',
    cli: { capabilities: ['processes', 'ai-accounts'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'facts',
          lines: ['{thread}\t{state}{pinned|yes:\tpinned}{done|yes:\tdone}{unread|yes:\tunread}[[\t{snoozedUntil|time}]]'],
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'threads.counts',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: ['all {all} · archived {archived} · pinned {pinned} · done {done} · unread {unread} · working {working} · attention {attention}'],
    },
  },

  {
    _tag: 'Tool',
    operation: 'threads.seen',
    cli: { capabilities: [], positional: [threadArgument('thread')] },
    render: { _tag: 'Text', lines: ['{thread}\t{seq}[[\t{at|time}]]'] },
  },

  {
    _tag: 'Tool',
    operation: 'threads.seenMany',
    cli: { capabilities: [] },
    render: { _tag: 'Text', lines: [{ each: 'seen', lines: ['{thread}\t{seq}[[\t{at|time}]]'] }] },
  },

  {
    _tag: 'Tool',
    operation: 'threads.see',
    cli: { capabilities: [], positional: [threadArgument('thread'), 'seq'], server: {} },
    render: { _tag: 'Text', lines: ['{thread}\t{seq}[[\t{at|time}]]'] },
  },

  {
    _tag: 'Tool',
    operation: 'threads.deletable',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'threads',
          lines: ['{thread.id}\t{thread.archivedAt|time}\t{messages} msg\t{forks} fork(s)\t{thread.title}'],
          empty: 'nothing archived long enough; archive first with notre threads archive',
        },
        { when: '{warning}', lines: ['{warning}'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'threads.delete',
    cli: { capabilities: ['sessions'], positional: ['threads'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'preview',
          lines: [
            'would purge {thread}\t{messages} msg\t{title}',
            { when: '{forkCount|unless:0}', lines: ['  {forkCount} fork(s) keep every message they show; delete one too with --forks <id>:'] },
            { each: 'forks', lines: ['  {thread}\t{kind|default:fork}\t{title}'] },
          ],
        },
        { when: '{purged|count|unless:0}', lines: ['purged {purged|count}'] },
        { each: 'skipped', lines: ['skipped {thread}: {reason}'] },
        { when: '{warning}', lines: ['{warning}'] },
      ],
    },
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

  {
    _tag: 'Tool',
    operation: 'projects.list',
    cli: { capabilities: [], flags: { includeArchived: 'all' } },
    render: {
      _tag: 'Text',
      lines: [{ each: 'projects', lines: ['{path}\t{threads} open\t{lastUsedAt|time}'], empty: 'no projects yet; next: notre projects add <dir>' }],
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
    render: { _tag: 'Text', lines: ['added {path}; next: notre threads new --project {path}'] },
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

  {
    _tag: 'Tool',
    operation: 'projects.pin',
    cli: { capabilities: [], positional: ['path'] },
    render: { _tag: 'Text', lines: ['{path}\tpinned {pinnedAt|present:yes}[[ since {pinnedAt|time}]]'] },
  },

  {
    _tag: 'Tool',
    operation: 'projects.archive',
    cli: { capabilities: [], positional: ['path'] },
    render: { _tag: 'Text', lines: ['{path}\tarchived {archivedAt|present:yes}[[ since {archivedAt|time}]]'] },
  },

  {
    _tag: 'Tool',
    operation: 'projects.setImage',
    // The picture is a data URL: `--image "data:image/png;base64,$(base64 -w0 logo.png)"`; `--image null` clears it.
    cli: { capabilities: [], path: ['projects', 'set-image'], positional: ['path'] },
    render: { _tag: 'Text', lines: ["updated {path}'s picture; the project bubbles show it, or its initials once cleared"] },
  },

  {
    _tag: 'Tool',
    operation: 'projects.detectedImage',
    cli: { capabilities: [], path: ['projects', 'detected-image'], positional: ['path'] },
    render: { _tag: 'Text', lines: ['{path}\t{image|default:no detected picture}'] },
  },

  {
    _tag: 'Tool',
    operation: 'threads.folders.list',
    cli: { capabilities: [], path: ['threads', 'folders', 'list'] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'folders',
          lines: ['{id}\t{path}\t{threads} thread(s)'],
          empty: 'no thread folders yet; create one with `notre threads folders create "<name>"`.',
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'threads.folders.create',
    cli: { capabilities: [], path: ['threads', 'folders', 'create'], positional: ['name'] },
    render: { _tag: 'Text', lines: ['created {path}\t{id}; next: notre threads folders place <thread> {id}'] },
  },

  {
    _tag: 'Tool',
    operation: 'threads.folders.rename',
    cli: { capabilities: [], path: ['threads', 'folders', 'rename'], positional: ['folder', 'name'] },
    render: { _tag: 'Text', lines: ['renamed {id}: {path}'] },
  },

  {
    _tag: 'Tool',
    operation: 'threads.folders.move',
    // Without a parent it goes to the top level.
    cli: { capabilities: [], path: ['threads', 'folders', 'move'], positional: ['folder', 'parent'] },
    render: { _tag: 'Text', lines: ['moved {id}: {path}'] },
  },

  {
    _tag: 'Tool',
    operation: 'threads.folders.delete',
    cli: { capabilities: [], path: ['threads', 'folders', 'delete'], positional: ['folder'] },
    render: {
      _tag: 'Text',
      lines: [
        '{deleted|yes:deleted}{deleted|no:would delete} {name}: {threads} thread(s) and {folders} folder(s) in it go to {parent|default:the top level}',
        { when: '{deleted|no:preview}', lines: ['no thread is deleted; run it with --yes'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'threads.folders.place',
    // The thread is typed, not taken from the agent's turn: filing the wrong thread is easy to miss. Without a folder it goes back to the top level.
    cli: { capabilities: [], path: ['threads', 'folders', 'place'], positional: ['thread', 'folder'] },
    render: { _tag: 'Text', lines: ['{thread} is in {folder|default:no folder}'] },
  },

  {
    _tag: 'Internal',
    operation: 'threads.folders.changes',
    reason: 'subscription: the thread list reads the folders again when they changed in another window',
  },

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
    operation: 'threads.turns',
    cli: { capabilities: [], positional: [threadArgument('thread')] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'turns',
          lines: ['{at|time}\t#{seq}\t{state}[[\t{failed|yes:failed}]]\t{label}'],
          empty: 'no turns to show; a turn starts with a message a person sends.',
        },
        '[[older messages are still being added: turns before #{missingBefore} may be missing; ask again in a while]]',
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'messages.find',
    cli: { capabilities: [], positional: [threadArgument('thread'), 'query'], flags: { kinds: 'kind' } },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'found',
          lines: ['#{seq}\t{id}\t{count} match(es)[[\ttool call {callId}]]'],
          empty: 'nothing matched.',
        },
        '[[{toolsHidden|guard}tool calls hidden: you may not approve them]]',
        '[[more messages older than seq #{searchedTo}: pass --before {searchedTo}]]',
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

  {
    _tag: 'Tool',
    operation: 'threads.titles',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'threads',
          lines: ['{ref}\t{id}\t{updatedAt|time}\t{title}'],
          empty: 'no thread matched.',
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'threads.archiveMessages',
    cli: { capabilities: [] },
    render: { _tag: 'Text', lines: ['{threads} threads · {messages} messages · {bytes} bytes → segments {segmentBytes} bytes'] },
  },

  {
    _tag: 'Internal',
    operation: 'threads.messagesAway',
    reason: 'asked by a reader of many old threads, so it restores none of them; threads.archiveMessages is the exposed way to move them',
  },

  {
    _tag: 'Internal',
    operation: 'threads.adopt',
    reason: 'hosting seam: a server move takes an exported thread over keeping its ids; threads.import is the copy a person uses',
  },

  {
    _tag: 'Internal',
    operation: 'threads.countsWatch',
    reason: 'subscription: the thread list and sidebar follow the counts live; threads.counts is the exposed read',
  },

  {
    _tag: 'Internal',
    operation: 'threads.countsChanges',
    reason: 'subscription: internal to threads.countsWatch, which merges the changes that move the counts',
  },

  {
    _tag: 'Internal',
    operation: 'threads.personWaits',
    reason: 'subscription: the thread list moves a row at once when a plugin’s question holds its turn; threads.facts is the exposed read',
  },

  {
    _tag: 'Internal',
    operation: 'threads.factsNotify',
    reason: 'seam: a plugin whose state fills threads.facts (reviews) tells live lists that a thread’s facts moved',
  },

  {
    _tag: 'Internal',
    operation: 'threads.factsChanges',
    reason: 'subscription: the thread list reads the drawn rows’ facts again when a review opened or was decided',
  },

  { _tag: 'Internal', operation: 'threads.link', reason: 'lineage seam: delegation and handoff record a thread’s parent; threads.tree is the exposed read' },

  {
    _tag: 'Internal',
    operation: 'threads.unlistedKinds',
    reason: 'Internal to the thread lists, which ask it for the kinds they leave out; threads.list with linkKind is the exposed read',
  },

  {
    _tag: 'Internal',
    operation: 'threads.createTemporary',
    reason: 'Internal to the agent loop: one isolated CLI turn creates its hidden temporary thread here; threads.create is the public create',
  },

  {
    _tag: 'Internal',
    operation: 'threads.ancestry',
    reason: 'Internal to the approval mode and to only reads, which a thread takes from the threads above it; threads.tree is the exposed read',
  },

  {
    _tag: 'Internal',
    operation: 'threads.keepForForks',
    reason:
      'Internal to `threads.delete`: each plugin copies what the forks still need before a message goes; threads.deletable is the exposed read of what they would lose',
  },

  {
    _tag: 'Internal',
    operation: 'threads.deleted',
    reason: 'Internal to the reads of a fork, which follow a deleted thread to where it began; threads.get on the fork is the exposed read',
  },

  {
    _tag: 'Internal',
    operation: 'threads.placementFacts',
    reason:
      'Internal to `threads.counts`: every unarchived thread’s placement facts in one read per plugin; threads.counts and threads.facts are the exposed reads',
  },

  {
    _tag: 'Internal',
    operation: 'threads.readable',
    reason: 'Internal to the counts of threads: which of these ids the caller may read; threads.list is the exposed read',
  },

  {
    _tag: 'Internal',
    operation: 'threads.atWork',
    reason: 'the rows of the status bar’s list; threads.counts, threads.facts and notre status are the exposed reads',
  },

  {
    _tag: 'Internal',
    operation: 'threads.many',
    reason: 'Internal to the thread list: the Active section reads the named threads it holds none of in one call; threads.get is the exposed read',
  },

  {
    _tag: 'Internal',
    operation: 'presence.get',
    reason: 'process-local subset the inbox reads; presence.list (presence plugin) is the public answer and merges it',
  },

  { _tag: 'Internal', operation: 'threads.watch', reason: 'subscription: the thread list and `notre threads tail` follow it; tools are unary calls' },

  { _tag: 'Internal', operation: 'messages.watch', reason: 'subscription: the thread view and `notre threads tail` follow it; tools are unary calls' },
]
