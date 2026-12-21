import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { type Argument, type Expression, parseSync, Visitor } from 'oxc-parser'

/**
 * One word per concept (owner 2026-12-18: "ensure we always use the same vocabulary/terminology for the same
 * concepts/features; should be a golden rule"). The words come from `PRINCIPLES.md` § One word per concept: every term
 * in backticks in its **Never** column is refused in what a person or an agent reads — a `children` text, a label
 * attribute, an announcement, and the value of a `title`, `label`, `description`, `text`, `body`, `placeholder`,
 * `summary`, `reason`, `hint` or `message` key, which covers panel and card titles and operation and field
 * descriptions alike. `keywords` is not read: search may list a synonym so the other word still finds the feature. A
 * span in backticks is a field or command name, the contract's word rather than the label's, and is not read either.
 */
const labelKeys = new Set(['title', 'label', 'description', 'text', 'body', 'placeholder', 'summary', 'reason', 'hint', 'message'])
const labelAttributes = new Set(['aria-label', 'title', 'data-tip', 'placeholder', 'alt'])

/** Text a person authored in a fixture, not a label the product draws: the file and the exact text. */
const authored: ReadonlyArray<readonly [string, string]> = [['plugins/workstream/ui/scenes.ts', 'Diffs: a folder tree or a flat list']]

const textOf = (node: Argument | Expression | null | undefined): string | undefined => {
  if (node === undefined || node === null) return undefined
  if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : undefined
  if (node.type === 'TemplateLiteral') return node.quasis.map(quasi => quasi.value.cooked ?? quasi.value.raw).join(' ')
  if (node.type === 'ArrayExpression') return node.elements.map(element => (element?.type === 'SpreadElement' ? undefined : textOf(element)) ?? '').join(' ')
  return undefined
}

const labelsOf = (file: string, source: string): ReadonlyArray<string> => {
  const labels: Array<string> = []
  const push = (text: string | undefined) => {
    if (text !== undefined && text.trim() !== '') labels.push(text)
  }
  new Visitor({
    CallExpression(node) {
      const callee = node.callee
      const name = callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier' ? callee.property.name : undefined
      if (name === 'children') for (const argument of node.arguments) push(textOf(argument))
      if (name === 'attr' && labelAttributes.has(textOf(node.arguments[0]) ?? '')) push(textOf(node.arguments[1]))
      if (callee.type === 'Identifier' && callee.name === 'announce') push(textOf(node.arguments[0]))
    },
    Property(node) {
      const key = node.key.type === 'Identifier' ? node.key.name : node.key.type === 'Literal' ? String(node.key.value) : undefined
      const value = node.value
      const isText = value.type === 'Literal' || value.type === 'TemplateLiteral' || value.type === 'ArrayExpression'
      if (key !== undefined && labelKeys.has(key) && isText) push(textOf(value))
    },
  }).visit(parseSync(file, source).program)

  return labels
}

const bannedWords = (principles: string): ReadonlyArray<string> => {
  const section = principles.split('### One word per concept')[1]?.split('\n## ')[0] ?? ''
  const rows = section.split('\n').filter(line => line.startsWith('|') && !line.startsWith('| --'))

  return rows.slice(1).flatMap(row => [...(row.split('|')[3] ?? '').matchAll(/`([^`]+)`/gu)].map(match => match[1] ?? ''))
}

describe('one word per concept', () => {
  it.effect(
    'no label or description says a word PRINCIPLES.md bans',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(import.meta.dirname, '..', '..', '..')
        const banned = bannedWords(yield* fs.readFileString(path.join(root, 'PRINCIPLES.md')))
        assert.includeMembers([...banned], ['conversation', 'diffs', 'change set'], 'the glossary table still parses')
        const pattern = new RegExp(`\\b(${banned.map(word => word.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|')})\\b`, 'iu')
        const walk = (directory: string): Effect.Effect<ReadonlyArray<string>, unknown, FileSystem.FileSystem> =>
          Effect.gen(function* () {
            if (!(yield* fs.exists(directory))) return []
            const entries = yield* fs.readDirectory(directory)
            const nested = yield* Effect.forEach(entries, entry =>
              Effect.gen(function* () {
                const full = path.join(directory, entry)
                const stat = yield* fs.stat(full)
                if (stat.type === 'Directory') return entry === 'node_modules' ? [] : yield* walk(full)

                return entry.endsWith('.ts') && !/\.(test|gen|d)\.ts$/u.test(entry) ? [full] : []
              }),
            )

            return nested.flat()
          })
        const plugins = yield* fs.readDirectory(path.join(root, 'plugins'))
        const packages = yield* fs.readDirectory(path.join(root, 'packages'))
        const roots = [
          path.join(root, 'apps/web/src'),
          ...packages.map(name => path.join(root, 'packages', name, 'src')),
          ...plugins.flatMap(name => [path.join(root, 'plugins', name, 'src'), path.join(root, 'plugins', name, 'ui')]),
        ]
        const files = (yield* Effect.forEach(roots, walk)).flat()
        const offenders: Array<string> = []
        for (const file of files)
          for (const label of labelsOf(file, yield* fs.readFileString(file))) {
            const relative = path.relative(root, file)
            if (authored.some(([where, text]) => where === relative && text === label)) continue
            const word = pattern.exec(label.replaceAll(/`[^`]*`/gu, ''))?.[1]
            if (word !== undefined) offenders.push(`${relative}: "${word}" in ${JSON.stringify(label.slice(0, 120))}`)
          }
        assert.deepStrictEqual(offenders, [], 'say the canonical word from PRINCIPLES.md § One word per concept')
      }).pipe(Effect.provide(NodeServices.layer)),
    // Parses every source file of apps/web, packages and plugins.
    30_000,
  )
})
