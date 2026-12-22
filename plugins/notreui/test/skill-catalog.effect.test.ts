import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem } from 'effect'
import { iconClass, toneOf } from '../src/ui/components/content-rich.ts'
import { Catalog } from '../src/ui/registry.ts'

/**
 * The skill's Catalog section and the registry are one list written twice: the signatures are prose, because a renderer
 * reads its arguments leniently and declares none. These claims keep the two equal, in both directions.
 */
const catalogSection = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const skill = yield* fs.readFileString(decodeURIComponent(new URL('../skill/notreui/SKILL.md', import.meta.url).pathname))

  return skill.slice(skill.indexOf('\n## Catalog\n'), skill.indexOf('\n## Card actions'))
})

const lineOf = (section: string, start: string) => section.split('\n').find(line => line.startsWith(start)) ?? ''
const codeWords = (line: string) => [...line.matchAll(/`([^`]+)`/gu)].map(match => match[1] ?? '')

describe('the catalog the skill teaches', () => {
  it.effect('shows a signature for every component the registry draws, and for nothing else', () =>
    Effect.gen(function* () {
      const section = yield* catalogSection
      // Quoted text first: a label such as "Ana (Design)" is an example value, never a component.
      const signatures = new Set([...section.replace(/"[^"\n]*"/gu, '""').matchAll(/\b([A-Z][A-Za-z]+)\(/gu)].map(match => match[1] ?? ''))
      const drawn = Catalog.names().filter(name => !Catalog.aliases.has(name))
      assert.deepStrictEqual(
        drawn.filter(name => !signatures.has(name)),
        [],
        'registered, but the skill shows no signature',
      )
      assert.deepStrictEqual(
        [...signatures].filter(name => Catalog.canonicalName(name) === null),
        [],
        'taught, but the registry draws nothing for it',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('names every alias with the component it draws', () =>
    Effect.gen(function* () {
      const section = yield* catalogSection
      const taught = new Map(
        [...lineOf(section, '- Aliases:').matchAll(/((?:`\w+`\/)*`\w+`) = ((?:`\w+`\/)*`\w+`)/gu)].flatMap(match => {
          const targets = codeWords(match[2] ?? '')
          return codeWords(match[1] ?? '').map((alias, index) => [alias, targets[index] ?? targets[0] ?? ''] as const)
        }),
      )
      // The Layout and Content lines teach these four next to the component they stand for.
      const inline = ['Surface', 'Title', 'Heading', 'Caption']
      for (const name of inline) assert.include(section, `\`${name}(`)
      assert.deepStrictEqual([...taught].sort(), [...Catalog.aliases].filter(([alias]) => !inline.includes(alias)).sort())
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('names what was left out, and only tones and icons that draw', () =>
    Effect.gen(function* () {
      const section = yield* catalogSection
      const leftOut = codeWords(lineOf(section, 'Not in the catalog:').split('. ')[0] ?? '')
      assert.deepStrictEqual([...leftOut].sort(), [...Catalog.notPorted].sort())
      const tones = codeWords(lineOf(section, 'Tones:'))
      const icons = codeWords(lineOf(section, 'Icons'))
      assert.isAbove(tones.length, 5)
      assert.isAbove(icons.length, 5)
      assert.deepStrictEqual(
        tones.filter(tone => toneOf(tone) === null),
        [],
      )
      assert.deepStrictEqual(
        icons.filter(icon => iconClass(icon) === null),
        [],
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
