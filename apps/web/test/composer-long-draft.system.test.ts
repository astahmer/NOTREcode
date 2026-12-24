import { assert, describe, it } from '@effect/vitest'
import { launchBrowser } from '@notrecode/web-testing'
import { Effect } from 'effect'
import { build } from 'vite'

/**
 * A long draft is drawn in blocks of lines, so a key lays out its own block and not the whole draft
 * (`composer-editor.ts`, `blocksFrom`). What a person types, deletes, selects and undoes across two blocks is the text it
 * would be in one: real keys in a real browser, which is where two blocks would be joined another way.
 */

const editorScript = Effect.promise(async () => {
  const built = await build({
    configFile: false,
    logLevel: 'error',
    build: {
      write: false,
      lib: { entry: new URL('../../../plugins/threads/src/ui/composer-editor.ts', import.meta.url).pathname, formats: ['iife'], name: 'composer' },
    },
  })
  return (Array.isArray(built) ? built : 'output' in built ? [built] : [])
    .flatMap(each => each.output)
    .flatMap(file => (file.type === 'chunk' ? [file.code] : []))
    .join('\n')
})

/** 2,400 numbered lines of ten characters: every line says where it stands. */
const draft = Array.from({ length: 2400 }, (_, index) => `line ${String(index).padStart(4, '0')}\n`).join('')

const page = Effect.gen(function* () {
  const script = yield* editorScript
  const browser = yield* launchBrowser()
  return yield* Effect.promise(async () => {
    const tab = await browser.newPage({ viewport: { width: 900, height: 600 } })
    // The wrapping is the product's (`field`, `@notrecode/web-plugin/composer`): WebKit draws a line break as a space without it.
    const look = 'display:block;width:700px;max-height:160px;overflow-y:auto;font:14px/20px monospace;white-space:pre-wrap;overflow-wrap:anywhere'
    await tab.setContent(`<style>notre-composer-editor{${look}}</style>`)
    await tab.addScriptTag({ content: script })
    await tab.evaluate(`
      composer.defineComposerEditor()
      window.field = document.body.appendChild(document.createElement('notre-composer-editor'))
      window.drafted = null
      field.addEventListener(composer.ComposerEditor.drafted, event => { window.drafted = event.detail.value })
      window.put = value => { field.value = value; field.focus() }
      // The offset in the draft where the second block starts.
      window.edge = () => field.firstElementChild?.textContent.length ?? 0
    `)
    const read = () =>
      tab.evaluate<{ value: string; drafted: string; start: number; end: number; blocks: number; edge: number }>(
        `({ value: field.value, drafted: window.drafted, start: field.selectionStart, end: field.selectionEnd, blocks: field.querySelectorAll(':scope > [data-block]').length, edge: edge() })`,
      )
    return {
      read,
      put: (value: string) => tab.evaluate(`put(${JSON.stringify(value)})`),
      select: (start: number, end = start) => tab.evaluate(`field.setSelectionRange(${String(start)}, ${String(end)})`),
      press: (key: string) => tab.keyboard.press(key),
      type: (text: string) => tab.keyboard.type(text),
      run: <A>(source: string) => tab.evaluate<A>(source),
    }
  })
})

describe('a long draft in the composer', () => {
  it.live(
    'reads the same whether an edit stays in one block of it or reaches across several',
    () =>
      Effect.gen(function* () {
        const tab = yield* page
        yield* Effect.promise(async () => {
          await tab.put(draft)
          const { edge, blocks, value } = await tab.read()
          assert.strictEqual(value, draft)
          assert.isAbove(blocks, 5)
          assert.strictEqual(draft[edge - 1], '\n', 'a block ends with a whole line')

          const edit = async (name: string, selection: readonly [number, number], act: () => Promise<void>, expected: string, caret: number) => {
            await tab.put('')
            await tab.put(draft)
            await tab.select(...selection)
            await act()
            const after = await tab.read()
            assert.isTrue(after.value === expected, `${name}: the draft`)
            assert.isTrue(after.drafted === expected, `${name}: what the page was told`)
            assert.deepStrictEqual([after.start, after.end], [caret, caret], `${name}: the caret`)
            await tab.press('ControlOrMeta+z')
            assert.isTrue((await tab.read()).value === draft, `${name}: undone`)
          }
          const swap = (start: number, end: number, text: string) => `${draft.slice(0, start)}${text}${draft.slice(end)}`

          await edit('a letter where a block starts', [edge, edge], () => tab.type('x'), swap(edge, edge, 'x'), edge + 1)
          await edit('a letter where a block ends', [edge - 1, edge - 1], () => tab.type('x'), swap(edge - 1, edge - 1, 'x'), edge)
          await edit('a word at the end of the draft', [draft.length, draft.length], () => tab.type('last'), `${draft}last`, draft.length + 4)
          await edit('Backspace where a block starts', [edge, edge], () => tab.press('Backspace'), swap(edge - 1, edge, ''), edge - 1)
          await edit('Delete where a block ends', [edge - 1, edge - 1], () => tab.press('Delete'), swap(edge - 1, edge, ''), edge - 1)
          await edit(
            'Backspace over a selection across blocks',
            [edge - 15, edge + 6000],
            () => tab.press('Backspace'),
            swap(edge - 15, edge + 6000, ''),
            edge - 15,
          )
          await edit('a letter over a selection across blocks', [edge - 15, edge + 6000], () => tab.type('x'), swap(edge - 15, edge + 6000, 'x'), edge - 14)
          await edit('a whole block selected and replaced', [0, edge], () => tab.type('x'), swap(0, edge, 'x'), 1)
          await edit('a new line where a block starts', [edge, edge], () => tab.press('Shift+Enter'), swap(edge, edge, '\n'), edge + 1)
          await edit('everything selected and replaced', [5, 5], () => tab.press('ControlOrMeta+a').then(() => tab.type('x')), 'x', 1)

          // The arrows cross from one block to the next as from one line to the next.
          await tab.put('')
          await tab.put(draft)
          await tab.select(edge - 1)
          await tab.press('ArrowRight')
          assert.strictEqual((await tab.read()).start, edge)
          await tab.press('ArrowLeft')
          assert.strictEqual((await tab.read()).start, edge - 1)
          await tab.press('ArrowDown')
          assert.strictEqual((await tab.read()).start, edge + 9)
        })
      }).pipe(Effect.scoped),
    60_000,
  )

  it.live(
    'an edit draws only the blocks it changes, and a line is as high as in one block',
    () =>
      Effect.gen(function* () {
        const tab = yield* page
        yield* Effect.promise(async () => {
          await tab.put(draft)
          const { edge } = await tab.read()
          assert.strictEqual(await tab.run<number>('field.scrollHeight'), 2401 * 20, 'no line is added between two blocks, and the empty last one shows')
          await tab.run('window.kept = [...field.children]')
          await tab.select(edge + 5)
          await tab.press('Shift+Enter')
          await tab.type('x')
          const redrawn = await tab.run<ReadonlyArray<number>>('window.kept.flatMap((block, index) => block.isConnected ? [] : [index])')
          assert.deepStrictEqual(redrawn, [1])
          // A picture's name is drawn as a reference inside its block, and goes as one.
          await tab.run(`field.imageTokens = ['@Image1']`)
          await tab.put(`${draft.slice(0, edge)}see @Image1 here\n${draft.slice(edge)}`)
          assert.strictEqual(await tab.run<string>(`field.querySelector('[data-token]').parentElement.dataset.block`), '')
          await tab.select(edge + 11)
          await tab.press('Backspace')
          assert.isTrue((await tab.read()).value === `${draft.slice(0, edge)}see  here\n${draft.slice(edge)}`)
        })
      }).pipe(Effect.scoped),
    60_000,
  )
})
