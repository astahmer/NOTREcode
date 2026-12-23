import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream, type Schema } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { exposedOf, type Registry, type Setting } from '../src/collect.ts'
import { ReferencePages } from '../src/reference.ts'
import { Site } from '../src/site.ts'
import { type PathKind, type SitePage, Starlight } from '../src/starlight.ts'

const input = (properties: { readonly [key: string]: Schema.Json }, required: ReadonlyArray<string>): Schema.Json => ({ type: 'object', properties, required })

const registry: Registry = {
  operations: [
    { id: 'notes.remove', kind: 'mutation', description: 'Removes a note. Runs only when the user asked.' },
    { id: 'notes.list', kind: 'query', description: 'Lists notes | with a pipe.' },
    { id: 'notes.watch', kind: 'subscription', description: 'Follows notes.' },
    { id: 'notes.compact', kind: 'mutation', description: 'Compacts. Runs only when the user asked.' },
  ],
  exposures: [
    { _tag: 'Tool', operation: 'notes.list' },
    { _tag: 'Internal', operation: 'notes.compact', reason: 'a boot step' },
    { _tag: 'Resource', read: 'notes.list', watch: 'notes.watch' },
  ],
  all: {
    tools: [
      {
        operation: 'notes.list',
        kind: 'query',
        description: 'Lists notes | with a pipe.',
        readOnly: true,
        destructive: false,
        inputSchema: input({ limit: { type: 'integer', description: 'At most this many.' } }, []),
        outputSchema: { type: 'array' },
        render: { _tag: 'Table', columns: [{ label: 'id', value: '{id}' }] },
      },
      {
        operation: 'notes.remove',
        kind: 'mutation',
        description: 'Removes a note. Runs only when the user asked.',
        readOnly: false,
        destructive: true,
        inputSchema: input({ id: { type: 'string' }, confirm: { type: 'boolean', enum: [true] } }, ['id', 'confirm']),
        outputSchema: { type: 'object' },
      },
      {
        operation: 'notes.compact',
        kind: 'mutation',
        description: 'Compacts. Runs only when the user asked.',
        readOnly: false,
        destructive: false,
        inputSchema: input({}, []),
        outputSchema: { type: 'null' },
      },
    ],
    resources: [],
  },
  exposed: { tools: [], resources: [] },
  commands: [
    { path: 'notes list', summary: 'Lists notes.', target: { kind: 'operations', operations: ['notes.list'] }, json: 'Note[]', generated: true },
    { path: 'notes rm', summary: 'Removes a note.', target: { kind: 'operations', operations: ['notes.remove'] }, json: 'the output' },
    { path: 'guide', summary: 'Read the guide.', target: { kind: 'local', action: 'print a chapter' }, json: '{chapter, text}' },
  ],
  config: {
    plugins: [
      {
        id: 'notes',
        description: 'Notes.',
        settings: [
          {
            key: 'notes.max',
            path: ['plugins', 'builtin', 'notes', 'config', 'max'],
            description: 'Keep at most this many.',
            scopes: ['installation', 'project'],
            apply: 'live',
            secret: false,
            hasDefault: true,
            default: 100,
            env: null,
            jsonSchema: { type: 'integer' },
          },
          {
            key: 'notes.mode',
            path: ['plugins', 'builtin', 'notes', 'config', 'mode'],
            description: 'How.',
            scopes: ['installation'],
            apply: 'restart',
            secret: false,
            hasDefault: false,
            env: 'NOTES_MODE',
            jsonSchema: { type: 'string', enum: ['a', 'b'] },
          },
        ],
      },
    ],
  },
}

const withExposed: Registry = { ...registry, exposed: { tools: registry.all.tools.filter(tool => tool.operation !== 'notes.compact'), resources: [] } }

describe('reference pages', () => {
  it('exposed tools: only the operations marked as a tool, never an internal one, a resource read or an unmarked one', () => {
    const marked = exposedOf({ exposures: registry.exposures, all: registry.all })
    assert.deepStrictEqual(
      marked.tools.map(tool => tool.operation),
      ['notes.list'],
    )
    const resourceOnly = exposedOf({ exposures: registry.exposures.filter(entry => entry._tag !== 'Tool'), all: registry.all })
    assert.deepStrictEqual(resourceOnly.tools, [])
  })

  it('operations: classification, destructive flag, CLI path, render kind, input flags and schema links come from the registry', () => {
    const page = ReferencePages.operations(withExposed)
    // No aggregate count: a line every stack rewrote is a conflict every stack had to resolve by hand.
    assert.notInclude(page, '4 operations;')
    assert.include(page, "Each one's full input and output JSON Schema: `notre ops describe <id>`")
    assert.include(page, 'mutation · exposed · **destructive** · `notre notes rm`')
    assert.include(page, 'query · exposed · `notre notes list` · render: Table')
    assert.include(page, 'mutation · internal: a boot step')
    assert.include(page, 'subscription · resource')
    assert.include(page, '| `confirm` | `--yes` | boolean | yes | Set by --yes. |')
    assert.include(page, '| `limit` | `--limit` | integer |  | At most this many. |')
    assert.include(page, 'Lists notes \\| with a pipe.')
    assert.include(page, '[input](schemas/notes.remove.input.json)')
    assert.notInclude(page.split('### `notes.watch`')[1] ?? '', 'Schemas:', 'a stream has no tool schema')
  })

  it('commands: generated commands are marked and what each one calls is listed', () => {
    const page = ReferencePages.commands(registry)
    assert.notInclude(page, '3 commands,')
    assert.include(page, '`notre <command> --help` shows the flags')
    // The Alias column sits between the command and its summary; this row declares no shorthand.
    assert.include(page, '| `notre notes list` (generated) |  | Lists notes. | `notes.list` | Note[] |')
    assert.include(page, '| `notre guide` |  | Read the guide. | print a chapter |')
  })

  it('config: type, default, scopes, apply mode and environment variable per setting', () => {
    const page = ReferencePages.config(registry)
    assert.notInclude(page, 'settings in')
    assert.include(page, '`notre config set <key> <value> [--scope project | --scope thread --thread <id>]`')
    assert.include(page, '| `notes.max` | integer | `100` | installation, project | live |  | Keep at most this many. |')
    assert.include(page, '| `notes.mode` | "a" \\| "b" |  | installation | restart | `NOTES_MODE` | How. |')
  })

  it('is byte-stable: input order does not change the output', () => {
    const shuffled: Registry = { ...withExposed, operations: [...withExposed.operations].reverse(), commands: [...withExposed.commands].reverse() }
    assert.deepStrictEqual(ReferencePages.all(shuffled), ReferencePages.all(withExposed))
    assert.deepStrictEqual(
      ReferencePages.schemaFiles(registry).map(([file]) => file),
      [
        'notes.list.input.json',
        'notes.list.output.json',
        'notes.remove.input.json',
        'notes.remove.output.json',
        'notes.compact.input.json',
        'notes.compact.output.json',
      ],
    )
  })
})

describe('two stacks', () => {
  // A three-way merge over three pages: `git merge-file -p` prints the merged file and exits 1 on a real conflict.
  const mergeFile = (options: { readonly base: string; readonly current: string; readonly other: string }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-merge-' })
        const base = path.join(directory, 'base.md')
        const current = path.join(directory, 'current.md')
        const other = path.join(directory, 'other.md')
        yield* fs.writeFileString(base, options.base)
        yield* fs.writeFileString(current, options.current)
        yield* fs.writeFileString(other, options.other)
        const handle = yield* spawner.spawn(
          ChildProcess.make('git', ['merge-file', '-p', '--diff3', current, base, other], { cwd: directory, stdin: 'ignore' }),
        )
        const [merged, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode], { concurrency: 2 })

        return { code, merged }
      }),
    )

  const tool = (operation: string, kind: 'query' | 'mutation', description: string): Registry['all']['tools'][number] => ({
    operation,
    kind,
    description,
    readOnly: kind === 'query',
    destructive: false,
    inputSchema: { type: 'object' },
    outputSchema: { type: 'object' },
  })
  const setting = (plugin: string, key: string, fallback: number): Setting => ({
    key: `${plugin}.${key}`,
    path: ['plugins', 'builtin', plugin, 'config', key],
    description: `${key} of ${plugin}.`,
    scopes: ['installation'],
    apply: 'live',
    secret: false,
    hasDefault: true,
    default: fallback,
    env: null,
    jsonSchema: { type: 'integer' },
  })

  /** Two namespaces, so a stack's row lands far from the other stack's: the rows never overlapped, only the count did. */
  const base: Registry = {
    operations: [
      { id: 'notes.list', kind: 'query', description: 'Lists notes.' },
      { id: 'notes.remove', kind: 'mutation', description: 'Removes a note. Runs only when the user asked.' },
      { id: 'widgets.list', kind: 'query', description: 'Lists widgets.' },
    ],
    exposures: [],
    all: { tools: [], resources: [] },
    exposed: { tools: [], resources: [] },
    commands: [
      { path: 'notes list', summary: 'Lists notes.', target: { kind: 'operations', operations: ['notes.list'] }, json: 'Note[]', generated: true },
      { path: 'notes rm', summary: 'Removes a note.', target: { kind: 'operations', operations: ['notes.remove'] }, json: 'the output' },
      { path: 'widgets list', summary: 'Lists widgets.', target: { kind: 'operations', operations: ['widgets.list'] }, json: 'Widget[]', generated: true },
    ],
    config: {
      plugins: [
        { id: 'notes', description: 'Notes.', settings: [setting('notes', 'max', 100)] },
        { id: 'widgets', description: 'Widgets.', settings: [setting('widgets', 'limit', 10)] },
      ],
    },
  }

  /** Stack A adds one exposed operation (and its command) in `notes`, plus a `notes` setting. */
  const left: Registry = {
    ...base,
    operations: [...base.operations, { id: 'notes.watch', kind: 'query', description: 'Follows notes.' }],
    exposures: [{ _tag: 'Tool', operation: 'notes.watch' }],
    all: { ...base.all, tools: [tool('notes.watch', 'query', 'Follows notes.')] },
    exposed: { ...base.exposed, tools: [tool('notes.watch', 'query', 'Follows notes.')] },
    commands: [
      ...base.commands,
      { path: 'notes watch', summary: 'Follows notes.', target: { kind: 'operations', operations: ['notes.watch'] }, json: 'Note', generated: true },
    ],
    config: {
      plugins: base.config.plugins.map(plugin => (plugin.id === 'notes' ? { ...plugin, settings: [...plugin.settings, setting('notes', 'mode', 0)] } : plugin)),
    },
  }

  /** Stack B adds one unexposed operation in `widgets` and a new plugin: both counts move differently from A's. */
  const right: Registry = {
    ...base,
    operations: [...base.operations, { id: 'widgets.create', kind: 'mutation', description: 'Creates a widget. Runs only when the user asked.' }],
    config: { plugins: [...base.config.plugins, { id: 'zebra', description: 'Zebra.', settings: [setting('zebra', 'enabled', 0)] }] },
  }

  it.live('each adding one operation, command and setting do not conflict on the reference pages', () =>
    Effect.gen(function* () {
      const pages = (registry: Registry) => new Map(ReferencePages.all(registry))
      const merged = (file: string) =>
        Effect.gen(function* () {
          const result = yield* mergeFile({
            base: pages(base).get(file) ?? '',
            current: pages(left).get(file) ?? '',
            other: pages(right).get(file) ?? '',
          })

          return { file, ...result }
        })

      // The harness sees a conflict when two sides change the same line: a green merge below means something.
      const probe = yield* mergeFile({ base: 'title\na\nb\n', current: 'title\nA\nb\n', other: 'title\nB\nb\n' })
      assert.strictEqual(probe.code, 1)
      assert.include(probe.merged, '<<<<<<<')

      for (const { file, code, merged: text } of yield* Effect.forEach([...pages(base).keys()], merged)) {
        assert.strictEqual(code, 0, `${file} conflicted:\n${text}`)
        assert.notInclude(text, '<<<<<<<', file)
        // The line every two stacks rewrote is gone: a page no longer opens with an aggregate count.
        assert.isFalse(/^\d+ (?:operations;|commands,|settings in)/mu.test(pages(base).get(file) ?? ''), `${file} still opens with a count`)
      }

      const operations = yield* merged('operations.md')
      assert.include(operations.merged, 'notes.watch')
      assert.include(operations.merged, 'widgets.create')
      const config = yield* merged('config.md')
      assert.include(config.merged, 'notes.mode')
      assert.include(config.merged, 'zebra.enabled')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('site', () => {
  const pages: ReadonlyArray<SitePage> = [
    {
      route: 'packages/kernel',
      title: 'kernel',
      source: 'packages/kernel/README.md',
      markdown:
        '# Kernel\n\n## Phases and bands\n\nSee [mcp](../../plugins/mcp/README.md#use-it), [code](src/kernel.ts), [rules](../../PRINCIPLES.md), [tests](test/) and ![shot](artifacts/a.png).\n\n```md\n[not a link](src/x.ts)\n```\n\n`[nor this](src/y.ts)` and <img src="artifacts/a.png">\n\n[ref]: ../../plugins/mcp/README.md',
    },
    { route: 'plugins/mcp', title: 'mcp', source: 'plugins/mcp/README.md', markdown: '# MCP\n\n## Use it', badge: { text: 'off', variant: 'caution' } },
    {
      route: 'reference/operations',
      title: 'Operations',
      source: 'docs/reference/operations.md',
      markdown: '[input](schemas/a.input.json) [gone](missing.md)',
    },
  ]
  const kinds = new Map<string, PathKind>([
    ['packages/kernel/src/kernel.ts', 'file'],
    ['PRINCIPLES.md', 'file'],
    ['packages/kernel/test', 'directory'],
    ['packages/kernel/artifacts/a.png', 'file'],
  ])
  const generated = Starlight.generate({
    pages,
    served: new Map([['docs/reference/schemas/a.input.json', '/reference/schemas/a.input.json']]),
    kind: path => kinds.get(path),
  })
  const page = (file: string) => generated.pages.find(([name]) => name === file)?.[1] ?? ''

  it('rewrites links: rendered READMEs to their route with the anchor, served files, copied images, the rest to the forge', () => {
    const kernel = page('packages/kernel.md')
    assert.include(kernel, '[mcp](/plugins/mcp/#use-it)')
    assert.include(kernel, '[code](https://github.com/astahmer/notrecode/blob/main/packages/kernel/src/kernel.ts)')
    assert.include(kernel, '[rules](https://github.com/astahmer/notrecode/blob/main/PRINCIPLES.md)')
    assert.include(kernel, '[tests](https://github.com/astahmer/notrecode/tree/main/packages/kernel/test)')
    assert.include(kernel, '![shot](/media/packages-kernel-artifacts-a.png)')
    assert.include(kernel, '<img src="/media/packages-kernel-artifacts-a.png">')
    assert.include(kernel, '[ref]: /plugins/mcp/')
    assert.include(kernel, '[not a link](src/x.ts)', 'fenced code is left alone')
    assert.include(kernel, '`[nor this](src/y.ts)`', 'code spans are left alone')
    assert.deepStrictEqual(generated.media, [['packages/kernel/artifacts/a.png', 'packages-kernel-artifacts-a.png']])
    assert.include(page('reference/operations.md'), '[input](/reference/schemas/a.input.json)')
    assert.deepStrictEqual(generated.missing, [{ page: 'reference/operations', target: 'docs/reference/missing.md' }])
  })

  it('writes Starlight front matter and drops the page H1', () => {
    const mcp = page('plugins/mcp.md')
    assert.match(
      mcp,
      /^---\ntitle: "mcp"\nsidebar: \{"badge":\{"text":"off","variant":"caution"\}\}\neditUrl: "https:\/\/github\.com\/astahmer\/notrecode\/edit\/main\/plugins\/mcp\/README\.md"\n---\n/u,
    )
    assert.notInclude(mcp, '# MCP')
    assert.include(mcp, '## Use it')
  })

  it('is byte-stable: page order does not change the output', () => {
    const again = Starlight.generate({
      pages: [...pages].reverse(),
      served: new Map([['docs/reference/schemas/a.input.json', '/reference/schemas/a.input.json']]),
      kind: path => kinds.get(path),
    })
    assert.deepStrictEqual(again.pages, generated.pages)
    assert.deepStrictEqual(again.media, generated.media)
  })

  it('expands includes into fenced code and refuses a missing file', () => {
    const files = new Map([['hello/src/plugin.ts', 'export default 1\n']])
    assert.strictEqual(
      Site.expandIncludes('A\n<!-- include: hello/src/plugin.ts -->\nB', file => files.get(file)),
      'A\n[`hello/src/plugin.ts`](hello/src/plugin.ts)\n\n```ts\nexport default 1\n```\nB',
    )
    assert.throws(() => Site.expandIncludes('<!-- include: gone.ts -->', () => undefined), /gone\.ts/u)
  })

  it('takes the golden rules section of AGENTS.md and nothing after it', () => {
    const page = Site.goldenRules('# notrecode\n\n## Golden rules (user `MUST`s)\n\n1. **Everything is a plugin**\n\n## Writing plugins\n\nlater')
    assert.include(page, '1. **Everything is a plugin**')
    assert.notInclude(page, 'Writing plugins')
  })
})
