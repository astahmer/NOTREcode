import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { type Argument, parseSync, Visitor } from 'oxc-parser'

/**
 * One tooltip system on the page: a hint is `data-tip` (`src/web/shell/tips.ts`), which shows after macOS's and VS Code's
 * 650 ms rest and at once while the pointer moves between tipped controls. A native `title` waits the browser's own
 * second or so, draws the operating system's bubble and doubles a `data-tip` bubble where both are set.
 */
const titleCalls = (text: string): ReadonlyArray<number> => {
  const found: Array<number> = []
  const isTitle = (node: Argument | undefined): boolean =>
    (node?.type === 'Literal' && node.value === 'title') || (node?.type === 'ConditionalExpression' && (isTitle(node.consequent) || isTitle(node.alternate)))
  new Visitor({
    CallExpression: node => {
      const callee = node.callee
      if (callee.type !== 'MemberExpression' || callee.computed || callee.property.type !== 'Identifier') return
      const name = callee.property.name
      if ((name === 'attr' || name === 'setAttribute') && isTitle(node.arguments[0])) found.push(node.start)
      const first = node.arguments[0]
      if (name === 'attrs' && first?.type === 'ObjectExpression')
        for (const property of first.properties)
          if (property.type === 'Property' && !property.computed && property.key.type === 'Identifier' && property.key.name === 'title')
            found.push(property.start)
    },
  }).visit(parseSync('native-title-guard.ts', text).program)
  return found
}

/** Every module drawn inside the shell, whose tip host shows `data-tip`: the page's own, and each plugin's views. */
const fixedRoots: ReadonlyArray<string> = ['apps/web/src/web', 'plugins/docklayout/src', 'packages/web-plugin/src']

const inShell = (file: string) => (file.endsWith('.ts') || file.endsWith('.js')) && !file.endsWith('.gen.ts')

describe('tooltips on the page', () => {
  it('reads a title set through attr and attrs, and nothing else', () => {
    assert.strictEqual(titleCalls(`h.button.attr('title', 'Copy').attr('data-tip', 'Copy')`).length, 1)
    assert.strictEqual(titleCalls(`h.dd.attrs({ id: 'x', title: name })`).length, 1)
    assert.strictEqual(titleCalls(`button.setAttribute('title', words)`).length, 1)
    assert.strictEqual(titleCalls(`h.button.attr(compact ? 'data-tip' : 'title', words)`).length, 1)
    assert.strictEqual(titleCalls(`h.dd.attrs({ id: 'x' }).attr('aria-label', 'title')`).length, 0)
  })

  it.effect('uses data-tip, never a native title, inside the shell', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const repository = path.resolve(import.meta.dirname, '../../..')
      const plugins = yield* fs.readDirectory(path.join(repository, 'plugins'))
      const pluginRoots = yield* Effect.filter(
        plugins.flatMap(name => [`plugins/${name}/src/ui`, `plugins/${name}/ui`]),
        root => fs.exists(path.join(repository, root)),
      )
      const offenders: Array<string> = []
      for (const root of [...fixedRoots, ...pluginRoots]) {
        const files = yield* fs.readDirectory(path.join(repository, root), { recursive: true })
        for (const relative of files) {
          const file = path.join(root, relative)
          if (!inShell(file)) continue
          const text = yield* fs.readFileString(path.join(repository, file))
          if (!text.includes('title')) continue
          for (const at of titleCalls(text)) offenders.push(`${file}:${text.slice(0, at).split('\n').length}`)
        }
      }
      assert.deepStrictEqual(offenders, [])
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
