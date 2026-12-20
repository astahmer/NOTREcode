import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { ToolExposure } from '@notrecode/runtime-contracts/exposure'
import { catalogEntries as agentLoopRows } from '../../agent-loop/src/exposures.ts'
import { entries as backlogRows } from '../../backlog/src/exposures.ts'
import { entries as modelsRows } from '../../models/src/exposures.ts'
import { entries as inboxRows } from '../../inbox/src/exposures.ts'
import { entries as memoryRows } from '../../memory/src/exposures.ts'
import { entries as mcpRows } from '../src/exposures.ts'
import { catalogEntries as pluginManagerRows } from '../../plugin-manager/src/exposures.ts'
import { entries as decisionsRows } from '../../observability/src/decisions-exposures.ts'
import { entries as secretStoreRows } from '../../secret-stores/src/exposures.ts'
import type { RenderSpec } from '@notrecode/runtime-contracts/exposure-presentation'
import { renderOutput, TableLayout } from '@notrecode/runtime-contracts/render'

const text = (spec: RenderSpec, output: Schema.Json, input?: Schema.Json) =>
  (renderOutput({ spec, output, input })?.lines ?? []).map(line => `${line.status ? '! ' : ''}${line.text}`)

/** Terminal columns a line takes: the wide (CJK) characters below are two columns each, everything else one. */
/** Every row a plugin moved out of the mcp catalog (composition wave 6c): the catalog is gone, so this merges the owners the render writes for. */
const catalog = [
  ...mcpRows,
  ...agentLoopRows,
  ...backlogRows,
  ...inboxRows,
  ...memoryRows,
  ...modelsRows,
  ...pluginManagerRows,
  ...decisionsRows,
  ...secretStoreRows,
]

const columnsOf = (line: string) => [...line].reduce((sum, char) => sum + ((char.codePointAt(0) ?? 0) >= 0x2e80 ? 2 : 1), 0)

describe('render specs', () => {
  it('fills placeholders from the row, then the enclosing rows, with formats', () => {
    const spec: RenderSpec = {
      _tag: 'Text',
      lines: [{ each: 'items', lines: ['{@index}/{@count} {name} {price|dollars} {at|time} {tags|join:+} {score|fixed:2} {owner}'] }],
    }
    assert.deepStrictEqual(text(spec, { owner: 'me', items: [{ name: 'a', price: 1_500_000, at: 0, tags: ['x', 'y'], score: 0.5 }] }), [
      '1/1 a $1.50 1970-01-01T00:00:00.000Z x+y 0.50 me',
    ])
  })

  it('bytes reads a byte count in binary units, as a system monitor does', () => {
    const spec: RenderSpec = { _tag: 'Text', lines: ['{a|bytes} {b|bytes} {c|bytes} {d|bytes} {e|bytes}'] }
    assert.deepStrictEqual(text(spec, { a: 512, b: 1536, c: 5 * 1024 ** 2, d: 17.5 * 1024 ** 3, e: 'n/a' }), ['512 B 1.5 KiB 5.0 MiB 17.5 GiB n/a'])
  })

  it('an optional group prints only when every placeholder in it has a value; nested groups are independent', () => {
    const spec: RenderSpec = { _tag: 'Text', lines: ['{name}[[ ({pack}[[, {extra}]])]]!'] }
    assert.deepStrictEqual(text(spec, { name: 'n', pack: null }), ['n!'])
    assert.deepStrictEqual(text(spec, { name: 'n', pack: 'p' }), ['n (p)!'])
    assert.deepStrictEqual(text(spec, { name: 'n', pack: 'p', extra: 'e' }), ['n (p, e)!'])
  })

  it('a line that renders to nothing is dropped, a literal empty line stays, status lines are marked', () => {
    const spec: RenderSpec = { _tag: 'Text', lines: ['{missing}', '', { status: '{flag|yes:careful}' }, { status: '{off|yes:never}' }] }
    assert.deepStrictEqual(text(spec, { flag: true, off: false }), ['', '! careful'])
  })

  it('an empty list prints its `empty` line, which may read the input', () => {
    const spec: RenderSpec = {
      _tag: 'Text',
      lines: [{ each: '', lines: ['{id}'], empty: '[[none from {@input.provider}]]{@input.provider|missing:none at all}' }],
    }
    assert.deepStrictEqual(text(spec, [], { provider: 'x' }), ['none from x'])
    assert.deepStrictEqual(text(spec, [], {}), ['none at all'])
    assert.deepStrictEqual(text(spec, [{ id: 'a' }, { id: 'b' }]), ['a', 'b'])
  })

  it('formats: pad, padStart, head, firstLine, chomp, map with a default, and guard (a condition that prints nothing)', () => {
    const spec: RenderSpec = {
      _tag: 'Text',
      lines: [
        '[{change|pad:9}][{line|padStart:4}][{hash|head:4}][{body|firstLine}][{log|chomp}]',
        '{kind|map:add=+,delete=-,*= }{fires|map:1=,*=s}',
        '[[{gone|guard}never]][[{here|guard}shown]][[{off|guard}not for false]]',
      ],
    }
    assert.deepStrictEqual(
      text(spec, { change: 'added', line: 7, hash: 'abcdef', body: 'one\ntwo', log: 'x\n', kind: 'context', fires: 2, here: 'yes', off: false }),
      ['[added    ][   7][abcd][one][x]', ' s', 'shown'],
    )
    assert.deepStrictEqual(text({ _tag: 'Text', lines: ['{kind|map:add=+,delete=-,*= }{fires|map:1=,*=s}.'] }, { kind: 'add', fires: 1 }), ['+.'])
  })

  it('when blocks, sorted and cut lists, object entries, and blocks nested four deep', () => {
    const spec: RenderSpec = {
      _tag: 'Text',
      lines: [
        { when: '{commands|count|unless:0}', lines: ['commands:', { each: 'commands', sort: 'name', take: 2, lines: ['  {name}'] }] },
        { each: 'ports', lines: ['port {key}={value}'] },
        {
          each: 'files',
          lines: ['{path}', { each: 'hunks', lines: ['  {header}', { each: 'lines', lines: ['    {text}', { each: 'notes', lines: ['      {.}'] }] }] }],
        },
      ],
    }
    const output = {
      commands: [{ name: 'c' }, { name: 'a' }, { name: 'b' }],
      ports: { web: 3000, api: 3001 },
      files: [{ path: 'a.ts', hunks: [{ header: '@@ -1 +1 @@', lines: [{ text: '+x', notes: ['deep'] }] }] }],
    }
    assert.deepStrictEqual(text(spec, output), ['commands:', '  a', '  b', 'port web=3000', 'port api=3001', 'a.ts', '  @@ -1 +1 @@', '    +x', '      deep'])
    assert.deepStrictEqual(text(spec, { commands: [], ports: {}, files: [] }), [])
  })

  it('a table pads its columns under the labels and keeps the cells for a page', () => {
    const spec: RenderSpec = {
      _tag: 'Table',
      columns: [
        { label: 'run', value: '{runId}' },
        { label: 'state', value: '{state}' },
      ],
      empty: 'no runs',
      after: ['{@count} run(s)'],
    }
    const rendered = renderOutput({ spec, output: [{ runId: 'r-1', state: 'completed' }] })
    assert.deepStrictEqual(
      rendered?.lines.map(line => line.text),
      ['run  state', 'r-1  completed', '1 run(s)'],
    )
    assert.deepStrictEqual(rendered?.table, { columns: ['run', 'state'], rows: [['r-1', 'completed']] })
    assert.deepStrictEqual(text(spec, []), ['no runs', '0 run(s)'])
  })

  it('a table keeps its framing lines apart from its rows, so a channel can lay the table out again', () => {
    const spec: RenderSpec = {
      _tag: 'Table',
      columns: [{ label: 'id', value: '{id}' }],
      after: ['{@count} row(s)', { status: 'next: `notre runs show <id>`' }],
    }
    const rendered = renderOutput({ spec, output: [{ id: 'a' }] })
    // The footer survives a channel that redraws the rows: it is not part of them.
    assert.deepStrictEqual(rendered?.after, [
      { status: false, text: '1 row(s)' },
      { status: true, text: 'next: `notre runs show <id>`' },
    ])
    assert.deepStrictEqual(rendered?.table, { columns: ['id'], rows: [['a']] })
    assert.deepStrictEqual(renderOutput({ spec: { _tag: 'Text', lines: ['{id}'] }, output: { id: 'a' } })?.after, [])
  })

  it('a table laid out for a terminal shortens its prose column, never an id, and keeps the footer', () => {
    const spec: RenderSpec = {
      _tag: 'Table',
      rows: 'entries',
      columns: [
        { label: 'id', value: '{id}' },
        { label: 'title', value: '{title}' },
      ],
      after: ['{@count} in this ledger'],
    }
    const title = `家計簿: ${'とても長い題名、'.repeat(6)}and the last line of the ledger`
    const rendered = renderOutput({ spec, output: { entries: [{ id: 'ledger-1', title }] } })
    if (rendered?.table === undefined) return assert.fail('a Table spec renders a table')
    // The rows keep their natural widths, for a page that draws its own cells.
    assert.isAbove(columnsOf(rendered.lines[1]?.text ?? ''), 80)

    const lines = TableLayout.lines({ table: rendered.table, after: rendered.after, width: 80 })
    for (const line of lines.slice(0, -1)) assert.isAtMost(columnsOf(line.text), 80, line.text)
    assert.deepStrictEqual(lines.at(-1), { status: false, text: '1 in this ledger' })
    assert.include(lines[1]?.text ?? '', 'ledger-1', 'the id is whole: a shortened one names nothing')
    assert.isTrue(lines[1]?.text.endsWith('…'), 'the prose column is cut, and the cut is marked')

    // The footer is prose (often a command to copy), so it is never cut, even where the terminal cannot hold it.
    const narrow = TableLayout.lines({ table: rendered.table, after: rendered.after, width: 12 })
    for (const line of narrow.slice(0, -1)) assert.isAtMost(columnsOf(line.text), 12, line.text)
    assert.deepStrictEqual(narrow.at(-1), { status: false, text: '1 in this ledger' })

    // A table whose every column is a machine value (a run id, a state, a timestamp) is drawn whole: shortening one
    // would print a value nobody can use, and the terminal wrapping the row keeps it recoverable.
    const runs: RenderSpec = {
      _tag: 'Table',
      columns: [
        { label: 'run', value: '{runId}' },
        { label: 'updated', value: '{updatedAt}' },
      ],
      after: ['next: `notre runs list --limit 1`'],
    }
    const run = { runId: '1698e938-21e0-4b6a-9e0d-3c1f0a2b4d5e', updatedAt: '2026-11-29T17:40:00.000Z' }
    const wide = renderOutput({ spec: runs, output: [run] })
    if (wide?.table === undefined) return assert.fail('a Table spec renders a table')
    assert.deepStrictEqual(
      TableLayout.lines({ table: wide.table, after: wide.after, width: 80 }).map(line => line.text),
      [wide.lines[0]?.text, wide.lines[1]?.text, 'next: `notre runs list --limit 1`'],
    )
  })

  it('a formatter spec is the caller’s to run', () => {
    assert.isUndefined(renderOutput({ spec: { _tag: 'Formatter', operation: 'fmt.run' }, output: {} }))
  })

  it('backlog create and start read as one item line and the next step, not the whole item as JSON (dogfooding)', () => {
    const specOf = (operation: string) => {
      const entry = catalog.find(each => each._tag === 'Tool' && each.operation === operation)
      return entry?._tag === 'Tool' ? entry.render : undefined
    }
    const created = specOf('backlog.create')
    const started = specOf('backlog.start')
    if (created === undefined || started === undefined) return assert.fail('backlog.create and backlog.start declare a render spec')
    const item = { id: 'k3f9', title: 'Record T6', status: 'inbox', priority: 'medium', claim: null }
    assert.deepStrictEqual(text(created, item), ['b:k3f9\tinbox\tmedium\t-\tRecord T6'])
    assert.deepStrictEqual(text(started, { item: { ...item, status: 'doing' }, runId: 'r1', threadId: 't1', workspace: null, reviewMode: 'human' }), [
      'b:k3f9 doing: run r1 on thread t1',
      '! next: `notre runs show r1` (a parked run: `notre runs approve r1`), then `notre review list` (review gate: human)',
    ])
  })

  it('brief:N cuts at a word boundary and marks the cut, so a long failure keeps the columns beside it readable', () => {
    const spec: RenderSpec = { _tag: 'Text', lines: ['{a|brief:40}', '{b|brief:20}', '{c|brief:20}'] }
    const [wordBoundary = '', short = '', packed = ''] = text(spec, {
      a: 'installed-hello/hello.plugin.ts: boom: this plugin is broken on purpose, at node:internal/main',
      b: 'short',
      c: 'nonwordpackedtokenxxxxxxxxxxxxxxxxxx',
    })
    assert.strictEqual(wordBoundary, 'installed-hello/hello.plugin.ts: boom:…', 'the last space before the limit wins')
    assert.strictEqual(short, 'short', 'a value under the limit is untouched')
    assert.strictEqual(packed, 'nonwordpackedtokenxx…', 'no space in range: a plain cut, still marked')
  })

  it('plugins history keeps the reason short and puts the recovery after every row, once per status', () => {
    const entry = catalog.find(each => each._tag === 'Tool' && each.operation === 'plugins.history')
    const spec = entry?._tag === 'Tool' ? entry.render : undefined
    if (spec === undefined) return assert.fail('plugins.history declares a render spec')
    const reason = `installed-hello/hello.plugin.ts: IsolatedPluginFault: isolated plugin hello: its process exited with code 1: ${'at node:internal/main/run_main_module '.repeat(8)}code: 'MODULE_NOT_FOUND'`
    const rejected = { id: 5, at: 0, status: 'rejected', changed: ['installed-hello/hello.plugin.ts'], reason }
    const reverted = { id: 7, at: 0, status: 'reverted', changed: ['installed-greeter/greeter.plugin.ts'], reason: 'version 7 threw during probation' }
    const rendered = text(spec, [rejected, { ...rejected, id: 6 }, reverted, { id: 8, at: 0, status: 'active' }])
    const [first = '', second = '', third = '', good = '', ...footer] = rendered
    // Every row first: one line each, and no advice inside any of them.
    assert.strictEqual(rendered.filter(line => line.startsWith('#')).length, 4, rendered.join('\n'))
    assert.isFalse(
      rendered.slice(0, 4).some(line => line.includes('notre plugins')),
      'a row carries no recovery',
    )
    assert.include(first, '#5\t1970-01-01T00:00:00.000Z\trejected (changed files: installed-hello/hello.plugin.ts) — ')
    assert.include(first, 'IsolatedPluginFault')
    assert.isTrue(first.endsWith('…'), 'the cut is marked')
    assert.isBelow(first.length, 200, 'the fields beside the reason stay on screen')
    assert.isBelow(reason.length, 500, 'the fixture is the same long failure the QA report saw')
    // `changed` lists files, not one owner: two rows name their own file.
    assert.include(second, '(changed files: installed-hello/hello.plugin.ts)')
    assert.include(third, '(changed files: installed-greeter/greeter.plugin.ts)')
    assert.strictEqual(good, '#8\t1970-01-01T00:00:00.000Z\tactive')
    // Then the footer: a blank line and one copy of each command that acts on what the rows above showed.
    assert.deepStrictEqual(footer, [
      '',
      '`notre plugins history --json` has the whole reason; `notre plugins forget` drops the versions that never served',
      '',
      '`notre plugins history --json` has the whole reason; `notre plugins revert <id>` serves an earlier version again',
    ])
    assert.strictEqual(rendered.filter(line => line.includes('notre plugins forget')).length, 1, 'one copy, not one per rejected version')
    assert.strictEqual(rendered.filter(line => line.includes('notre plugins revert')).length, 1)
    // A list with nothing to recover from has no footer at all.
    assert.deepStrictEqual(text(spec, [{ id: 3, at: 0, status: 'active' }]), ['#3\t1970-01-01T00:00:00.000Z\tactive'])
    // An empty log still says why it is empty, and stays footer-free.
    assert.deepStrictEqual(text(spec, []), ['no plugin files have been loaded yet.'])
  })

  it('plugins revert names the version that serves now, and says what kept serving when the version did not load', () => {
    const entry = catalog.find(each => each._tag === 'Tool' && each.operation === 'plugins.revert')
    const spec = entry?._tag === 'Tool' ? entry.render : undefined
    if (spec === undefined) return assert.fail('plugins.revert declares a render spec')
    assert.deepStrictEqual(
      text(spec, { _tag: 'Reverted', from: 5, target: 4, entry: 6, generation: 3, reason: 'reverted to version 4 on request', plugins: ['hello'] }),
      ['reverted to version 4 (now version 6, generation 3): hello'],
    )
    assert.deepStrictEqual(
      text(spec, { _tag: 'Reverted', entry: 7, generation: 3, reason: 'a version threw during probation', plugins: ['hello', 'greeter'] }),
      ['reverted (now version 7, generation 3): hello, greeter'],
    )
    assert.deepStrictEqual(text(spec, { _tag: 'Kept', entry: 5, generation: 3, reason: 'version 3 is already serving' }), ['! version 3 is already serving'])
  })

  it('decisions print the verdict label with its reason, and say so when nothing was recorded', () => {
    const entry = catalog.find(each => each._tag === 'Tool' && each.operation === 'decisions.recent')
    const spec = entry?._tag === 'Tool' ? entry.render : undefined
    if (spec === undefined) return assert.fail('decisions.recent declares a render spec')
    const row = { sequence: 1, at: 0, operationId: 'fs.write', contribution: 'approvals', correlationId: 'c1' }
    assert.deepStrictEqual(text(spec, { entries: [{ ...row, verdict: { _tag: 'Allow' } }] }), ['1970-01-01T00:00:00.000Z\tAllow\tfs.write\tapprovals\tc1'])
    assert.deepStrictEqual(text(spec, { entries: [{ ...row, verdict: { _tag: 'Ask', reason: 'outside the envelope' } }] }), [
      '1970-01-01T00:00:00.000Z\tAsk: outside the envelope\tfs.write\tapprovals\tc1',
    ])
    assert.deepStrictEqual(text(spec, { entries: [] }), [
      'no guard verdicts yet; one is recorded whenever a call is asked, deferred or denied, by any notre process on this installation.',
    ])
  })

  it('secrets backends keeps a gap between the id and the writes column, however long the id is', () => {
    const entry = catalog.find(each => each._tag === 'Tool' && each.operation === 'secrets.backends')
    const spec = entry?._tag === 'Tool' ? entry.render : undefined
    if (spec === undefined) return assert.fail('secrets.backends declares a render spec')
    const row = (id: string, next: string | null = null) => ({
      id,
      label: id,
      kind: 'file' as const,
      state: 'ready' as const,
      writable: true,
      location: `/home/me/.notrecode/secrets/${id}.json`,
      next,
      order: 1,
    })
    const rendered = text(spec, {
      order: ['file'],
      writeTo: 'secret-service',
      backends: [row('file'), row('secret-service', 'run notre secrets set --for openai'), row('long-backend-name')],
    })
    const report = rendered.join('\n')
    // `pad:13` stops padding once an id reaches the column, so a 14-character id used to run into the writes cell and the
    // remote transcript read `secret-serviceyes`: the column gap is a literal space, not the padding.
    assert.match(report, /^secret-service +yes\b/m)
    assert.match(report, /^long-backend-name +yes\b/m)
    assert.match(report, /^file +yes\b/m)
    // A long id is printed whole, never cut to fit the column, and its own line still carries state and location.
    assert.include(report, 'long-backend-name')
    assert.match(report, /^long-backend-name +yes +ready +\S/m)
    // The header keeps the same one-column gap and the rest of the report is unchanged.
    assert.match(report, /^BACKEND +WRITES +STATE +WHERE$/m)
    assert.include(report, '  next: run notre secrets set --for openai')
    assert.include(report, 'a new key is written to secret-service')
  })

  it('every built-in exposure entry decodes, and an operation is never both a tool and internal', () => {
    for (const entry of catalog) if (entry._tag === 'Tool') Schema.decodeUnknownSync(ToolExposure)(entry)
    const tools = new Set(catalog.flatMap(entry => (entry._tag === 'Tool' ? [entry.operation] : [])))
    const internal = catalog.flatMap(entry => (entry._tag === 'Internal' ? [entry.operation] : []))
    assert.deepStrictEqual(
      internal.filter(id => tools.has(id)),
      [],
    )
  })
})
