import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { Highlight, highlightLimits } from '../src/highlight.ts'
import { toneClasses } from '../src/highlight-tones.ts'

/**
 * The one syntax highlighter every web view draws code with (the timeline's fenced blocks, the Files viewer): shiki with
 * the JavaScript regex engine and a grammar loaded on demand, its colours read from the page's tokens. Unknown languages
 * and oversized code stay plain, as does anything the highlighter refuses.
 */
describe('Highlight', () => {
  it('names a grammar from a fence or a file path, and none for what it does not know', () => {
    assert.strictEqual(Highlight.languageOf('ts'), 'typescript')
    assert.strictEqual(Highlight.languageOf('TSX'), 'tsx')
    assert.strictEqual(Highlight.languageOf('src/web/app.mjs'), 'typescript')
    assert.strictEqual(Highlight.languageOf('flake.nix'), 'nix')
    assert.strictEqual(Highlight.languageOf('docker/Dockerfile'), 'docker')
    assert.strictEqual(Highlight.languageOf('bash'), 'shellscript')
    assert.strictEqual(Highlight.languageOf('notes.txt'), undefined)
    assert.strictEqual(Highlight.languageOf(''), undefined)
  })

  it.effect('splits code into lines of tokens, each with the tone the page colours it with', () =>
    Effect.gen(function* () {
      const lines = yield* Highlight.lines({ code: 'const a = "x" // note\nfunction f() { return 1 }\n', language: 'ts' })
      assert.isNotNull(lines)
      assert.deepStrictEqual(
        lines?.map(line => line.map(token => token.text).join('')),
        ['const a = "x" // note', 'function f() { return 1 }', ''],
      )
      const tones = new Map(lines?.flat().map(token => [token.text.trim(), token.tone]))
      assert.strictEqual(tones.get('const'), 'keyword')
      assert.strictEqual(tones.get('return'), 'keyword')
      assert.strictEqual(tones.get('1'), 'constant')
      assert.strictEqual(tones.get('// note'), 'comment')
      assert.strictEqual(tones.get('"x"'), 'string')
      assert.strictEqual(tones.get('f'), 'function')
    }),
  )

  it.effect('leaves an unknown language and code over the size limits plain', () =>
    Effect.gen(function* () {
      assert.isNull(yield* Highlight.lines({ code: 'hello', language: 'klingon' }))
      assert.isNull(yield* Highlight.lines({ code: 'x\n'.repeat(highlightLimits.lines + 1), language: 'ts' }))
      assert.isNull(yield* Highlight.lines({ code: 'x'.repeat(highlightLimits.bytes + 1), language: 'ts' }))
    }),
  )

  it('colours every tone from the page tokens, one class each', () => {
    const classes = Object.values(toneClasses)
    assert.strictEqual(new Set(classes).size, classes.length)
    for (const name of classes) assert.isAbove(name.length, 0)
  })
})

/** Golden rule 15: one highlighter. Only this module loads shiki, and both views that draw code go through it. */
describe('one highlighter', () => {
  it.effect('shiki is imported by highlight.ts alone, and the timeline and the Files viewer both draw code with it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const repo = path.resolve(import.meta.dirname, '../../..')
      const sources = (yield* Effect.forEach(['apps', 'packages', 'plugins'], group =>
        Effect.flatMap(fs.readDirectory(path.join(repo, group)), names =>
          Effect.forEach(names, name => {
            const src = path.join(repo, group, name, 'src')
            return fs.exists(src).pipe(
              Effect.flatMap(exists => (exists ? fs.readDirectory(src, { recursive: true }) : Effect.succeed([]))),
              Effect.map(files => files.filter(file => file.endsWith('.ts')).map(file => path.join(src, file))),
            )
          }),
        ),
      )).flat(2)
      const importers = yield* Effect.filter(sources, file =>
        Effect.map(fs.readFileString(file), text => /from '(shiki|@shikijs)\//u.test(text) || /import\('(shiki|@shikijs)\//u.test(text)),
      )
      assert.deepStrictEqual(
        importers.map(file => path.relative(repo, file)),
        ['packages/web-plugin/src/highlight.ts'],
      )
      for (const view of ['packages/web-plugin/src/markdown.ts', 'plugins/tools-core/src/ui/files.ts'])
        assert.match(yield* fs.readFileString(path.join(repo, view)), /Highlight\.lines/u, `${view} draws code with the one highlighter`)
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
