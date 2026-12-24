import { assert, describe, it } from '@effect/vitest'
import { ImportScan } from '../rules/imports.ts'
import { islandParams, sharedReaders } from '../rules/island-params.ts'
import { WebScan } from '../rules/web.ts'
import { TreeVerdicts } from '../verdicts.ts'

const command = (name: string, reads: string) =>
  `export class ${name} extends Command.Service<${name}>()('x/${name}', { args: {}, success: M }) {
  static readonly layer = this.toLayer(Effect.gen(function* () { ${reads}; return () => Effect.void }))
}\n`

const titleCallsIn = (text: string) => WebScan.titleCalls({ path: 'fixture.ts', text })

describe('panel params are read per instance', () => {
  it('flags a shared provide of a params reader, in the module or through a relative import, and nothing else', () => {
    const reader = command('ReadOpening', `const thread = (yield* IslandParams).thread`)
    const plain = command('LoadBoard', `const client = yield* KernelClient`)
    const files = new Map([
      ['p/ui/shared.ts', `${reader}${plain}export const A = X.pipe(Component.provide([ReadOpening.layer, LoadBoard.layer]))`],
      ['p/ui/local.ts', `${reader}export const A = X.pipe(Component.provide([ReadOpening.layer], { local: true }))`],
      ['p/ui/plain.ts', `${plain}export const A = X.pipe(Component.provide([LoadBoard.layer]))`],
      ['p/ui/helper.ts', `${command('ReadTwo', `const p = yield* islandParams(ThreadParams)`)}`],
      ['p/ui/imported.ts', `import { ReadTwo } from './helper.ts'\nexport const A = X.pipe(Component.provide(ReadTwo.layer))`],
      ['p/ui/spread.ts', `${reader}const layers = [ReadOpening.layer]\nexport const A = X.pipe(Component.provide([...layers]))`],
      ['p/ui/host.ts', `export const A = X.pipe(Component.provide([Layer.succeed(IslandParams, IslandParams.of(params))]))`],
      ['p/ui/props.ts', `${reader}export const A = X.pipe(Component.provide(() => ReadOpening.layer))`],
      ['p/ui/direct.ts', `${reader}export const A = Component.provide(X, ReadOpening.layer)`],
      [
        'p/ui/api.js',
        `const load = Layer.effect(Load, Effect.map(IslandParams, params => params))\nexport default api => ({ component: X.pipe(api.ui.Component.provide([load])) })`,
      ],
    ])
    const facts = new Map(
      [...files].flatMap(([path, text]) => {
        const fact = islandParams.scan({ path, text })
        return fact === undefined ? [] : [[path, fact] as const]
      }),
    )
    assert.deepStrictEqual(sharedReaders(facts), ['p/ui/shared.ts:7', 'p/ui/imported.ts:2', 'p/ui/spread.ts:5', 'p/ui/direct.ts:4', 'p/ui/api.js:2'])
  })
})

describe('tooltips on the page', () => {
  it('reads a title set through attr and attrs, and nothing else', () => {
    assert.strictEqual(titleCallsIn(`h.button.attr('title', 'Copy').attr('data-tip', 'Copy')`).length, 1)
    assert.strictEqual(titleCallsIn(`h.dd.attrs({ id: 'x', title: name })`).length, 1)
    assert.strictEqual(titleCallsIn(`button.setAttribute('title', words)`).length, 1)
    assert.strictEqual(titleCallsIn(`h.button.attr(compact ? 'data-tip' : 'title', words)`).length, 1)
    assert.strictEqual(titleCallsIn(`h.dd.attrs({ id: 'x' }).attr('aria-label', 'title')`).length, 0)
  })
})

describe('YumCSS style bindings', () => {
  it('catches aliases, exported declarations and later exports, not private constants', () => {
    const source = `import { style as row } from './styles.ts'
export const seat = {}
const local = {}, other = {}
css(row); css.class(local, seat); css.class(other); css.class({})
export { other }`
    assert.deepStrictEqual(WebScan.missedBindings({ path: 'view.ts', text: source }), ['view.ts:4 row', 'view.ts:4 seat', 'view.ts:4 other'])
  })
})

describe('what a file imports', () => {
  const read = (text: string) =>
    ImportScan.of({ path: 'fixture.ts', text }).map(
      found => `${found.specifier}:${found.line}/${found.statement}${found.typeOnly ? ' type' : ''}${found.dynamic ? ' lazy' : ''}`,
    )

  it('tells a type-only clause from a value one', () => {
    assert.deepStrictEqual(read(`import type { A } from 'a'`), ['a:1/1 type'])
    assert.deepStrictEqual(read(`import { type A, type B } from 'a'`), ['a:1/1 type'])
    assert.deepStrictEqual(read(`import D, { type A } from 'a'`), ['a:1/1'])
    assert.deepStrictEqual(read(`import type from 'a'`), ['a:1/1'])
    assert.deepStrictEqual(read(`import type {} from 'a'`), ['a:1/1 type'])
    assert.deepStrictEqual(read(`import 'a'`), ['a:1/1'])
    assert.deepStrictEqual(read(`export type * from 'a'`), ['a:1/1 type'])
    assert.deepStrictEqual(read(`export { type A } from 'a'`), ['a:1/1 type'])
    assert.deepStrictEqual(read(`export { default } from 'a'`), ['a:1/1'])
  })

  it('counts an import that is exported again once, in document order, with both lines', () => {
    assert.deepStrictEqual(read(`import { a } from 'a'\nconst b = () => import('b')\nexport {\n  c,\n} from 'c'\nexport { a }`), [
      'a:1/1',
      'b:2/2 lazy',
      'c:5/3',
    ])
  })

  it('reads a lazy import only where its path is known without running the code', () => {
    assert.deepStrictEqual(read(`import(/* why */ 'a')\nimport('b', { with: {} })\nimport(name)\nimport('c' + name + 'd')`), ['a:1/1 lazy', 'b:2/2 lazy'])
    assert.deepStrictEqual(read('import(`a`)\nimport(`b/${name}`)'), ['a:1/1 lazy'])
    assert.deepStrictEqual(read(String.raw`import('it\'s')` + '\nimport(`\\x61`)'), ["it's:1/1 lazy", 'a:2/2 lazy'])
  })

  it('reads the clauses that name nothing', () => {
    assert.deepStrictEqual(
      read(`export {} from 'a'\nexport type {} from 'b'\nexport { /* none */ } from 'c'\nimport {} from 'd'\nexport {}\nexport /* why */ {} from 'e'`),
      ['a:1/1', 'b:2/2 type', 'c:3/3', 'd:4/4', 'e:6/6'],
    )
  })

  it('takes no import from text that only looks like one', () => {
    assert.deepStrictEqual(
      read(
        [
          `// import a from 'no'`,
          `/* export * from 'no' */`,
          `const text = "import a from 'no'"`,
          'const template = `import a from \'no\' ${`import("no")`}`',
          `const pattern = /import 'no'|export \\* from "no"/u`,
          `const key = { import: 'no', from: 'no' }.import`,
          `import a from 'yes'`,
        ].join('\n'),
      ),
      ['yes:7/7'],
    )
    const view = ImportScan.of({ path: 'view.tsx', text: `const view = <p>import a from 'no' {import('yes')} don't export from "no"</p>` })
    assert.deepStrictEqual(
      view.map(found => found.specifier),
      ['yes'],
    )
  })

  it('reads a type position as a type-only import, beside a lazy import and look-alikes', () => {
    assert.deepStrictEqual(read(`type A = import('a').A\ntype B = typeof import(\n  'b'\n)\nconst c = () => import('c') // import('no')`), [
      'a:1/1 type',
      'b:3/2 type',
      'c:5/5 lazy',
    ])
  })

  // The compiler refuses `import a = require()` here (`erasableSyntaxOnly`).
  it('leaves out a require call and import = require', () => {
    assert.deepStrictEqual(read(`const c = require('no')\nimport d = require('no')`), [])
  })
})

describe('the words a person reads', () => {
  const read = (text: string) => WebScan.labels({ path: 'fixture.ts', text })

  it('reads a text a condition picks, a function builds or a table holds, and a lone word only where it is shown', () => {
    assert.deepStrictEqual(read(`const line = open ? 'thread: unchanged' : \`forked into \${id}\``), ['thread: unchanged', 'forked into  '])
    assert.deepStrictEqual(read(`const words = { reviewing: 'a reviewer reads it' }`), ['a reviewer reads it'])
    assert.deepStrictEqual(read(`const id = 'thread'; h.p.children('Thread')`), ['Thread'])
  })

  it('leaves out search keywords and the names of traces', () => {
    assert.deepStrictEqual(read(`const kind = { keywords: 'conversations history' }; const load = Effect.fn('vcs change set')(function* () {})`), [])
  })
})

describe('the glossary', () => {
  const wrong = TreeVerdicts.wordingOf(
    TreeVerdicts.glossaryOf(
      ['### One word per concept', '| Concept | Say | Never |', '| ------- | --- | ----- |', '| The work | thread | `conversation` |', '## Next'].join('\n'),
    ),
  )

  it('names the word to say, and leaves names alone', () => {
    assert.include(wrong('A Conversation with an agent') ?? '', 'say "thread" (The work)')
    assert.isUndefined(wrong('var(--notre-conversation-text, 14px) and {conversation.count} and `conversation`'))
  })
})
