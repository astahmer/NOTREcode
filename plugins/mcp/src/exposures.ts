import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** What every `notre mcp …` read and `refresh` say when the installation holds no server: the one command that adds one. */
const mcpNoServers = 'no MCP servers; next: notre mcp add <name> -- <command>'

/** The harness catalog’s mcp rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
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

  {
    _tag: 'Tool',
    operation: 'mcp.servers.list',
    cli: { capabilities: [], path: ['mcp', 'list'], aliases: [['mcp', 'servers', 'list']] },
    // A header and one server a row: the tab-joined line this replaced had no header, and the failure reason — the
    // longest cell — ran off an 80-column terminal. A table gives the prose column the room it has and cuts it there,
    // while `--json` keeps every character. The state and its reason are what this view is for; what a server runs is
    // `notre mcp servers config`'s, which is where a command line stays whole.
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

  {
    _tag: 'Tool',
    operation: 'mcp.servers.signIn',
    render: { _tag: 'Text', lines: ['open {authorizationUrl} to sign in to {name}; then: notre mcp servers sign-in-complete --state {state} --code <code>'] },
  },

  { _tag: 'Tool', operation: 'mcp.servers.signInComplete', render: { _tag: 'Text', lines: ['signed in to {name}: {state}'] } },

  {
    _tag: 'Tool',
    operation: 'mcp.servers.signOut',
    destructive: true,
    cli: { capabilities: [], path: ['mcp', 'sign-out'], aliases: [['mcp', 'servers', 'sign-out']], positional: ['name'] },
    render: { _tag: 'Text', lines: ['{signedOut|map:true=signed out of,*=no sign-in stored for} {name}; sign in: notre mcp sign-in {name}'] },
  },

  {
    _tag: 'Tool',
    operation: 'mcp.servers.remove',
    destructive: true,
    cli: { capabilities: [], path: ['mcp', 'remove'], aliases: [['mcp', 'servers', 'remove']], positional: ['name'] },
    render: { _tag: 'Text', lines: ['removed {name}; next: notre mcp add {name} -- <command>'] },
  },

  {
    _tag: 'Tool',
    operation: 'mcp.servers.restore',
    cli: { capabilities: [], path: ['mcp', 'restore'], aliases: [['mcp', 'servers', 'restore']], positional: ['name'] },
    render: {
      _tag: 'Text',
      lines: [
        { when: '{restored|map:true=1,*=}', lines: ['{name} has its earlier settings again: {changes|join:, |default:nothing changed}'] },
        {
          when: '{restored|map:true=,*=1}',
          lines: ['{name} would get its earlier settings again: {changes|join:, |default:nothing changes}; next: notre mcp restore {name} --confirm'],
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'mcp.servers.disable',
    cli: { capabilities: [], path: ['mcp', 'disable'], aliases: [['mcp', 'servers', 'disable']], positional: ['name'] },
    render: { _tag: 'Text', lines: ['{name} is off: its tools are gone, its settings stay; next: notre mcp enable {name}'] },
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
          lines: ['notre mcp list says why a server failed; notre mcp refresh <name> retries one'],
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
      empty: 'no standing approvals; next: notre mcp approvals grant <client> <operation or prefix.*>',
    },
  },

  {
    _tag: 'Tool',
    operation: 'mcp.approvals.grant',
    cli: { capabilities: [], path: ['mcp', 'approvals', 'grant'], positional: ['client', 'operations'] },
    render: {
      _tag: 'Text',
      lines: ['✓ {client} runs {operations} without asking; destructive calls still ask; undo: notre mcp approvals revoke {id}'],
    },
  },

  {
    _tag: 'Tool',
    operation: 'mcp.approvals.revoke',
    cli: { capabilities: [], path: ['mcp', 'approvals', 'revoke'], positional: ['id'] },
    render: { _tag: 'Text', lines: ['{revoked|map:true=revoked,*=no such approval} {id}; list: notre mcp approvals'] },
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
      empty: 'no events retained; next: notre events publish --source demo --type demo.ping',
    },
  },

  {
    _tag: 'Internal',
    operation: 'events.watch',
    reason: 'subscription: triggers and MCP resource subscribers follow it; events.recent is the exposed read',
  },

  { _tag: 'Internal', operation: 'tools.exposed', reason: 'the raw exposure marks; tools.list resolves them against the registry and is the exposed read' },
]
