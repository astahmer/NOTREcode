import { assert, describe, it } from '@effect/vitest'
import { Mentions } from '@notrecode/runtime-contracts/mention-tokens'
import type { MentionSource } from '@notrecode/runtime-contracts/ui'
import { MentionCompletion } from '@notrecode/threads/web/mention-composer'
import { MentionRows } from '@notrecode/threads/web/mention-rows'
import { projectsMentionSource, threadsMentionSource } from '@notrecode/threads/ui-metadata'

/**
 * VISION 4.14: the thread composer's `@` offers the workspace's files, the other threads and the agents a delegation can
 * name, and picking one inserts the typed token the loop resolves (`@notrecode/runtime-contracts/mention-tokens`). The rows come
 * from `fs.mentions` / `threads.list` / `agents.list`; the completion's keys, its list in the DOM and its screenshots are
 * the real browser test (`mentions.system.test.ts`), and its chunk the page's bundle budget.
 */

const mention = (kind: 'file' | 'thread' | 'agent', target: string) => ({
  key: `mention:${kind}:${target}`,
  kind,
  group: kind,
  icon: kind,
  label: target,
  handle: '',
  detail: kind,
  run: null,
  target,
  token: kind,
})

/** The built-in sources as their plugins contribute them (tools-core, threads, agent-loop, skills, backlog). */
const builtin = {
  file: {
    _tag: 'MentionSource',
    plugin: 'tools-core',
    id: 'tools-core.files',
    kind: 'file',
    alias: 'f',
    title: 'Threads and files',
    icon: 'file',
    rank: 30,
    operation: 'fs.mentions',
    input: { query: '{query}', limit: '{limit}' },
    list: 'paths',
    layout: 'paths',
    needsThread: true,
  },
  thread: {
    _tag: 'MentionSource',
    plugin: 'threads',
    id: 'threads.threads',
    kind: 'thread',
    alias: 't',
    title: 'Threads and files',
    icon: 'chat',
    rank: 20,
    operation: 'threads.list',
    input: { limit: 100 },
    list: 'threads',
    target: 'id',
    label: ['{title}'],
    detail: ['{project|tail}', '{updatedAt|ago}'],
    needsThread: true,
  },
  agent: {
    _tag: 'MentionSource',
    plugin: 'agent-loop',
    id: 'agent-loop.agents',
    kind: 'agent',
    title: 'Agents',
    icon: 'bot',
    iconField: 'glyph',
    rank: 40,
    operation: 'agents.list',
    input: {},
    target: 'id',
    label: ['{name}', '{id}'],
    handle: ['@{id}'],
    detail: ['{description}'],
    search: ['{id} {name} {description}'],
    skip: [
      { field: 'enabled', equals: false },
      { field: 'available', equals: false },
    ],
  },
  skill: {
    _tag: 'MentionSource',
    plugin: 'skills',
    id: 'skills.skills',
    kind: 'skill',
    title: 'Skills',
    icon: 'skill',
    rank: 10,
    bare: 3,
    operation: 'skills.list',
    input: {},
    target: 'name',
    detail: ['{description}'],
    search: ['{name}'],
  },
  backlog: {
    _tag: 'MentionSource',
    plugin: 'backlog',
    id: 'backlog.items',
    kind: 'backlog',
    alias: 'b',
    title: 'Backlog',
    icon: 'backlog',
    rank: 50,
    bare: 3,
    operation: 'backlog.list',
    input: { search: '{query}', limit: '{limit}' },
    list: 'items',
    target: 'id',
    label: ['{title}'],
    handle: ['b:{id}'],
    detail: ['{status|words}'],
    search: ['{id} {title}'],
  },
} satisfies Readonly<Record<string, MentionSource>>

const now = Date.UTC(2100, 0, 1)

/** What each source answered, keyed by kind; `files` replaces the walk's paths. */
const answered = (input: { readonly files?: ReadonlyArray<string> } = {}) => [
  { source: builtin.file, rows: input.files ?? ['src/main.ts', 'README.md'] },
  {
    source: builtin.thread,
    rows: [
      { id: 't1', title: 'here', project: null, updatedAt: now },
      { id: 't2', title: 'the other one', project: '/home/mine/dev/notrecode', updatedAt: now - 3 * 3_600_000 },
    ],
  },
  {
    source: builtin.agent,
    rows: [
      { id: 'reviewer', name: 'Code reviewer', description: 'Reviews a diff', glyph: 'shield' },
      { id: 'retired', description: 'Turned off', enabled: false },
      { id: 'vibe', description: 'Mistral Vibe through its CLI', external: true, available: false },
    ],
  },
  { source: builtin.skill, rows: [{ name: 'release-notes', description: 'Write release notes by area.' }] },
  { source: builtin.backlog, rows: [{ id: 'k3f9', title: 'Ship the strip', status: 'todo' }] },
]

const sources = { threadId: 't1', now, sources: answered() }

describe('the mentions the composer offers', () => {
  it("a bare @ offers DSH's sections: skills, threads, folders and files together, agents, backlog; never the thread it is typed in", () => {
    const rows = MentionRows.rank({ ...sources, query: '' })
    assert.deepStrictEqual(
      rows.map(row => row.kind),
      ['skill', 'thread', 'folder', 'file', 'file', 'agent', 'backlog'],
    )
    assert.deepStrictEqual(
      rows.map(row => row.target),
      ['release-notes', 't2', 'src/', 'src/main.ts', 'README.md', 'reviewer', 'k3f9'],
    )
    assert.deepStrictEqual(
      rows.map(row => row.group),
      ['Skills', 'Threads and files', 'Threads and files', 'Threads and files', 'Threads and files', 'Agents', 'Backlog'],
    )
    // DSH's muted caption: a thread's project and age, a folder's name with its slash, a file's folder beside its name,
    // a backlog item's ref and column.
    assert.strictEqual(rows[1]?.detail, 'dev/notrecode · 3h')
    assert.deepStrictEqual([rows[2]?.label, rows[2]?.detail], ['src/', ''])
    assert.deepStrictEqual([rows[3]?.label, rows[3]?.detail], ['main.ts', 'src'])
    assert.deepStrictEqual([rows[6]?.label, rows[6]?.handle, rows[6]?.detail], ['Ship the strip', 'b:k3f9', 'Todo'])
    // An agent turned off in the Agents panel is left out: mentions do not reach it. So is a CLI agent whose CLI this
    // machine lacks (r35-img13), which the Agents panel leaves out too.
    assert.notInclude(
      rows.map(row => row.target),
      'retired',
    )
    assert.notInclude(
      rows.map(row => row.target),
      'vibe',
    )
    // Each agent wears its own glyph (r35-img13 drew one robot for all of them).
    assert.strictEqual(rows[5]?.icon, 'shield')
  })

  it('a bare @ in a busy installation still offers every section: the backlog is not cut after the agents (owner: "missing @ backlog ref")', () => {
    const many = <Row>(count: number, row: (index: number) => Row) => Array.from({ length: count }, (_, index) => row(index))
    const busy = [
      { source: builtin.skill, rows: many(5, index => ({ name: `skill-${index}`, description: 'A skill.' })) },
      { source: builtin.thread, rows: many(10, index => ({ id: `t${index + 2}`, title: `thread ${index}`, project: null, updatedAt: now })) },
      { source: builtin.file, rows: many(20, index => `dir-${index % 5}/file-${index}.ts`) },
      { source: builtin.agent, rows: many(10, index => ({ id: `agent-${index}`, description: 'An agent.' })) },
      { source: builtin.backlog, rows: [{ id: 'k3f9', title: 'Ship the strip', status: 'todo' }] },
    ]
    const rows = MentionRows.rank({ threadId: 't1', now, query: '', sources: busy })
    assert.strictEqual(rows.at(-1)?.target, 'k3f9')
    assert.deepStrictEqual([...new Set(rows.map(row => row.group))], ['Skills', 'Threads and files', 'Agents', 'Backlog'])
  })

  it('an agent row reads as the Agents panel row: its name, its @handle, and its glyph or else its initial (r35-img13)', () => {
    const rows = MentionRows.rank({
      threadId: 't1',
      now,
      query: 'agent:',
      sources: [
        {
          source: builtin.agent,
          rows: [
            { id: 'reviewer', name: 'Code reviewer', description: 'Reviews a diff', glyph: 'shield' },
            { id: 'default', name: 'notrecode', description: 'The default coding agent.', glyph: '' },
          ],
        },
      ],
    })
    assert.deepStrictEqual(
      rows.map(row => [row.label, row.handle, row.icon, row.target]),
      [
        ['Code reviewer', '@reviewer', 'shield', 'reviewer'],
        ['notrecode', '@default', 'letter', 'default'],
      ],
    )
  })

  it("DSH's short prefixes narrow the list, and a folder target lists what it holds", () => {
    assert.deepStrictEqual(
      MentionRows.rank({ ...sources, query: 't:oth' }).map(row => row.target),
      ['t2'],
    )
    assert.deepStrictEqual(
      MentionRows.rank({ ...sources, query: 'b:ship' }).map(row => row.target),
      ['k3f9'],
    )
    assert.deepStrictEqual(
      MentionRows.rank({ ...sources, query: 'skill:rel' }).map(row => row.target),
      ['release-notes'],
    )
    const nested = { ...sources, sources: answered({ files: ['tooling/lead/test/a.ts', 'tooling/lead/lock.ts', 'tooling/other.ts'] }) }
    const inside = MentionRows.rank({ ...nested, query: 'f:tooling/lead/' })
    assert.deepStrictEqual(
      inside.map(row => [row.kind, row.label]),
      [
        ['folder', 'test/'],
        ['file', 'lock.ts'],
      ],
    )
    // A folder pick steps into it: the mention stays open on the folder, with no space after it.
    assert.strictEqual(MentionRows.insert({ draft: 'see @lea', kind: 'folder', token: 'file', target: 'tooling/lead/' }), 'see @file:tooling/lead/')
    assert.strictEqual(MentionRows.insert({ draft: '@rel', kind: 'skill', token: 'skill', target: 'release-notes' }), '@skill:release-notes ')
    assert.strictEqual(MentionRows.insert({ draft: 'fix @b:sh', kind: 'backlog', token: 'backlog', target: 'k3f9' }), 'fix @backlog:k3f9 ')
  })

  it('the slash menu lists This thread, Commands and MCP servers in that order, then skills; a new thread gets no thread command', () => {
    const command = (id: string, section: 'thread' | 'commands' | 'mcp', needsThread: boolean) => ({
      _tag: 'ComposerCommand' as const,
      plugin: 'p',
      id,
      slash: id,
      title: id,
      icon: 'command',
      section,
      run: { _tag: 'Page' as const, command: `page.${id}`, input: {} },
      needsThread,
    })
    const commands = [
      command('mcp-servers', 'mcp', false),
      command('plan', 'commands', true),
      command('btw', 'thread', true),
      command('file', 'commands', false),
    ]
    const skills = [{ name: 'review', description: 'Reviews a diff' }]
    const rows = MentionRows.commandRows({ query: '', threadId: 't1', commands, skills })
    assert.deepStrictEqual(
      rows.map(row => [row.group, row.handle || row.label]),
      [
        ['This thread', '/btw'],
        ['Commands', '/plan'],
        ['Commands', '/file'],
        ['MCP servers', '/mcp-servers'],
        ['Skills', 'review'],
      ],
    )
    assert.deepStrictEqual(
      MentionRows.commandRows({ query: '', threadId: '', commands, skills }).map(row => row.target),
      ['file', 'mcp-servers', 'review'],
    )
    // A command leaves the draft without its `/query`; a skill writes its `/name` in front of the rest.
    assert.strictEqual(MentionRows.insert({ draft: '/pl', kind: 'command', token: '', target: 'plan' }), '')
    assert.strictEqual(MentionRows.insert({ draft: 'fix it', kind: 'slash', token: '', target: 'review' }), '/review fix it')
  })

  it('a typed kind lists that kind only, and a target nothing matches lists nothing', () => {
    assert.deepStrictEqual(
      MentionRows.rank({ ...sources, query: 'thread:oth' }).map(row => row.kind),
      ['thread'],
    )
    assert.deepStrictEqual(
      MentionRows.rank({ ...sources, query: 'agent:rev' }).map(row => row.target),
      ['reviewer'],
    )
    assert.deepStrictEqual(MentionRows.rank({ ...sources, query: 'file:zzz' }), [])
  })

  it("a plugin's own source joins the list at its rank, its prefix narrows to it, and a pick writes its kind's token", () => {
    const notes = {
      _tag: 'MentionSource',
      plugin: 'fixture-notes',
      id: 'fixture-notes.notes',
      kind: 'note',
      alias: 'n',
      title: 'Notes',
      icon: 'file',
      rank: 45,
      operation: 'notes.search',
      input: { q: '{query}' },
      list: 'found',
      target: 'slug',
      label: ['{heading}'],
      detail: ['{folder}'],
    } satisfies MentionSource
    const withNotes = {
      ...sources,
      sources: [...answered(), { source: notes, rows: [{ slug: 'deploy', heading: 'How we deploy', folder: 'ops' }, { heading: 'no slug' }] }],
    }
    assert.deepStrictEqual(
      MentionRows.rank({ ...withNotes, query: '' }).map(row => row.kind),
      ['skill', 'thread', 'folder', 'file', 'file', 'agent', 'note', 'backlog'],
    )
    const narrowed = MentionRows.rank({ ...withNotes, query: 'n:dep' })
    assert.deepStrictEqual(
      narrowed.map(row => [row.group, row.label, row.detail]),
      [['Notes', 'How we deploy', 'ops']],
    )
    const picked = MentionRows.insert({ draft: 'see @n:dep', kind: 'note', token: 'note', target: 'deploy' })
    assert.strictEqual(picked, 'see @note:deploy ')
    // The grammar is open: the plugin that owns `note` reads its token back from the sent text.
    assert.deepStrictEqual(Mentions.parse(picked), [{ kind: 'note', target: 'deploy' }])
    // With its plugin off the source is gone from `ui.contributions`, and so is its prefix.
    assert.deepStrictEqual(MentionRows.rank({ ...sources, query: 'n:dep' }), [])
  })

  it('a picked mention replaces what was being typed, and keeps the rest of the draft', () => {
    assert.strictEqual(MentionRows.insert({ draft: 'read @src/ma', kind: 'file', token: 'file', target: 'src/main.ts' }), 'read @file:src/main.ts ')
    assert.strictEqual(MentionRows.insert({ draft: '@', kind: 'agent', token: 'agent', target: 'reviewer' }), '@agent:reviewer ')
    // A space inside a target travels escaped, so the token still ends where the mention does.
    assert.strictEqual(MentionRows.insert({ draft: '@', kind: 'file', token: 'file', target: 'my notes.md' }), '@file:my%20notes.md ')
  })
})

describe('the threads and projects a composer mentions', () => {
  const threads = [
    { id: 't1', title: 'here', project: null, updatedAt: now },
    { id: 't2', title: 'the other one', project: '/home/mine/dev/notrecode', updatedAt: now - 3 * 3_600_000 },
  ]
  const projects = [{ path: '/home/mine/dev/notrecode', name: 'notrecode', addedAt: null, lastUsedAt: now, threads: 3, position: null }]
  const declared = [
    { source: threadsMentionSource, rows: threads },
    { source: projectsMentionSource, rows: projects },
  ]

  it("a new thread's @ offers the threads and the projects, by name", () => {
    const rows = MentionRows.rank({ threadId: '', now, query: '', sources: declared })
    assert.deepStrictEqual(
      rows.map(row => `${row.kind}:${row.target}`),
      ['thread:t1', 'thread:t2', 'project:/home/mine/dev/notrecode'],
    )
    const project = rows.find(row => row.kind === 'project')
    assert.deepStrictEqual([project?.label, project?.group], ['notrecode', 'Projects'])
    assert.strictEqual(
      MentionRows.insert({ draft: 'compare with @not', kind: 'project', token: 'project', target: '/home/mine/dev/notrecode' }),
      'compare with @project:/home/mine/dev/notrecode ',
    )
  })

  it('a thread never offers itself, and @p: narrows to the projects', () => {
    assert.notInclude(
      MentionRows.rank({ threadId: 't1', now, query: '', sources: declared }).map(row => row.target),
      't1',
    )
    assert.deepStrictEqual(
      MentionRows.rank({ threadId: 't1', now, query: 'p:notre', sources: declared }).map(row => row.kind),
      ['project'],
    )
  })
})

describe('the composer @ list', () => {
  it('asks for rows only while the draft ends in a mention being typed', () => {
    assert.strictEqual(MentionCompletion.asked('read @src/ma'), 'src/ma')
    assert.strictEqual(MentionCompletion.asked('@'), '')
    assert.strictEqual(MentionCompletion.asked('@agent:rev'), 'agent:rev')
    // A space after a complete token ends the mention, and text that mentions nothing asks for nothing.
    assert.strictEqual(MentionCompletion.asked('read @file:src/main.ts '), null)
    assert.strictEqual(MentionCompletion.asked('read the file'), null)
  })

  it('asks for the mention at the caret, wherever it stands in the draft', () => {
    const asked = (value: string, caret: number) => MentionCompletion.asked(MentionCompletion.typing({ value, caret }))
    // At the start, mid-line, after a line break, before other text: the `@` the caret follows opens the list.
    assert.strictEqual(asked('@ then more', 1), '')
    assert.strictEqual(asked('first @ line', 7), '')
    assert.strictEqual(asked('first line\n@ag', 14), 'ag')
    assert.strictEqual(asked('see @src/ma and the rest', 11), 'src/ma')
    assert.strictEqual(asked('one\ntwo @\nthree', 9), '')
    // A caret away from any `@` asks for nothing, even when the draft ends in one.
    assert.strictEqual(asked('first line @', 5), null)
    assert.strictEqual(asked('mail a@b.c now', 8), null)
  })

  it('a pick replaces the mention at the caret, keeps the text after it, and puts the caret after the token', () => {
    const list = { query: '', rows: [mention('agent', 'reviewer')], active: 0, error: '' }
    const pick = (value: string, caret: number) => {
      const head = MentionCompletion.picked({ draft: MentionCompletion.typing({ value, caret }), list, index: 0 })
      return head === null ? null : MentionCompletion.placed({ value, caret, head })
    }
    assert.deepStrictEqual(pick('ask @ about it', 5), { value: 'ask @agent:reviewer about it', caret: 20 })
    assert.deepStrictEqual(pick('ask @rev\nnext line', 8), { value: 'ask @agent:reviewer \nnext line', caret: 20 })
    assert.deepStrictEqual(pick('@', 1), { value: '@agent:reviewer ', caret: 16 })
    // Text glued to the caret keeps the token's space, so the token still ends where the mention does.
    assert.deepStrictEqual(pick('ask @rest', 5), { value: 'ask @agent:reviewer rest', caret: 20 })
  })

  it('an @ opens the list on its keystroke, searching, and each source that answers fills it while the others are out', () => {
    assert.deepStrictEqual(MentionCompletion.opening('ask @'), { query: '', rows: [], active: 0, error: '', loading: true })
    assert.strictEqual(MentionCompletion.opening('ask nobody'), null)
    // The quick sources' rows show while the workspace walk is still out; the last answer ends the search.
    const partial = MentionCompletion.arrived({ draft: 'ask @', answer: { query: '', rows: [mention('agent', 'reviewer')], error: '', loading: true } })
    assert.deepStrictEqual([partial?.rows.length, partial?.loading], [1, true])
    const whole = MentionCompletion.arrived({ draft: 'ask @', answer: { query: '', rows: [mention('agent', 'reviewer')], error: '', loading: false } })
    assert.strictEqual(whole?.loading, false)
  })

  it('a later source keeps the row the keys moved to, and an unmoved list keeps its first row active', () => {
    const early = { query: '', rows: [mention('thread', 't2'), mention('agent', 'reviewer')], active: 0, error: '', loading: true }
    const late = { query: '', rows: [mention('file', 'src/main.ts'), mention('thread', 't2'), mention('agent', 'reviewer')], active: 0, error: '' }
    // Nobody moved: the top row of the fuller list is the one Enter takes, not the row that happened to answer first.
    assert.strictEqual(MentionCompletion.refilled({ shown: early, next: late }).active, 0)
    // The keys moved to the agent: it stays active where the new rows put it.
    assert.strictEqual(MentionCompletion.refilled({ shown: { ...early, active: 1 }, next: late }).active, 2)
    // Rows that answered an earlier draft carry no choice into this one.
    assert.strictEqual(MentionCompletion.refilled({ shown: null, next: late }).active, 0)
  })

  it('a read answers for the draft it started on, and a newer draft owns the list', () => {
    const answer = { query: 'sr', rows: [mention('file', 'src/main.ts')], error: '' }
    assert.deepStrictEqual(
      MentionCompletion.arrived({ draft: 'read @sr', answer })?.rows.map(row => row.target),
      ['src/main.ts'],
    )
    // The same read, after the draft moved on: it is not what the person is typing, so nothing is drawn from it.
    assert.strictEqual(MentionCompletion.arrived({ draft: 'read @srx', answer }), null)
    // A read answering `null` says the draft holds no mention to complete: the list is gone with it.
    assert.strictEqual(MentionCompletion.arrived({ draft: 'read @src ', answer: { query: null, rows: [], error: '' } }), null)
  })

  it('a source that could not be listed keeps its meaning on the list', () => {
    const answer = { query: 'sr', rows: [mention('file', 'src/main.ts')], error: 'files: unreachable' }
    const list = MentionCompletion.arrived({ draft: '@sr', answer })
    assert.strictEqual(list?.error, 'files: unreachable')
    assert.strictEqual(list?.rows.length, 1)
  })

  it('picking a row inserts its token instead of sending the message', () => {
    const list = { query: 'src', rows: [mention('file', 'src/main.ts'), mention('agent', 'reviewer')], active: 1, error: '' }
    assert.strictEqual(MentionCompletion.picked({ draft: 'read @src', list, index: 1 }), 'read @agent:reviewer ')
    assert.strictEqual(MentionCompletion.picked({ draft: 'read @src', list, index: 0 }), 'read @file:src/main.ts ')
    assert.strictEqual(MentionCompletion.picked({ draft: 'read @src', list, index: 9 }), null)
  })

  it('the arrows move the active row within the list and stop at its ends', () => {
    assert.strictEqual(MentionCompletion.moved({ active: 0, count: 2, delta: 1 }), 1)
    assert.strictEqual(MentionCompletion.moved({ active: 1, count: 2, delta: 1 }), 1)
    assert.strictEqual(MentionCompletion.moved({ active: 0, count: 2, delta: -1 }), 0)
    assert.strictEqual(MentionCompletion.moved({ active: 0, count: 0, delta: 1 }), 0)
  })
})
