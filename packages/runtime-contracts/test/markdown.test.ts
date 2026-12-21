import { assert, describe, it } from '@effect/vitest'
import { parseBlocks } from '../src/markdown.ts'

/** The one block parser both surfaces draw from: the web's tables and list-item blocks, the TUI's rows (plans/17 MD1). */
describe('markdown blocks', () => {
  it('parses a GFM table into its header, alignment and rows', () => {
    assert.deepStrictEqual(parseBlocks('| Name | Count |\n| :--- | ---: |\n| `a` | 1 |\n| b | 2 |'), [
      {
        _tag: 'Table',
        header: ['Name', 'Count'],
        align: ['left', 'right'],
        rows: [
          ['`a`', '1'],
          ['b', '2'],
        ],
      },
    ])
  })

  it('keeps a table a list item indented under it as that item’s blocks', () => {
    const blocks = parseBlocks('- summary\n  | Name | Count |\n  | --- | --- |\n  | a | 1 |\n- next')
    const list = blocks[0]
    assert.strictEqual(list?._tag, 'List')
    if (list?._tag !== 'List') throw new Error('expected a list')
    const first = list.items[0]
    assert.deepStrictEqual(first?.blocks, [
      { _tag: 'Paragraph', text: 'summary' },
      { _tag: 'Table', header: ['Name', 'Count'], align: ['left', 'left'], rows: [['a', '1']] },
    ])
    assert.deepStrictEqual(first?.nested, [])
  })

  it('keeps nested lists as their own lists under their item, each level counting from its own first number', () => {
    assert.deepStrictEqual(parseBlocks('- a\n  1. one\n  2. two\n- b'), [
      {
        _tag: 'List',
        ordered: false,
        items: [
          {
            text: 'a',
            nested: [
              {
                _tag: 'List',
                ordered: true,
                items: [
                  { text: 'one', nested: [] },
                  { text: 'two', nested: [] },
                ],
              },
            ],
          },
          { text: 'b', nested: [] },
        ],
      },
    ])
  })

  it('marks an unclosed fence open, so a diagram waits for its closing fence', () => {
    assert.deepStrictEqual(parseBlocks('```sh\necho hi'), [{ _tag: 'Code', language: 'sh', text: 'echo hi', open: true }])
  })

  it('parses a named HTML comment into its name and body, apart from the prose around it', () => {
    assert.deepStrictEqual(parseBlocks('Here is the view.\n<!--BetterUI\ncard "Hi"\n  text "x"\n-->\nAfter.'), [
      { _tag: 'Paragraph', text: 'Here is the view.' },
      { _tag: 'Comment', name: 'betterui', text: 'card "Hi"\n  text "x"' },
      { _tag: 'Paragraph', text: 'After.' },
    ])
    assert.deepStrictEqual(parseBlocks('<!--note keep this --> then text'), [
      { _tag: 'Comment', name: 'note', text: 'keep this' },
      { _tag: 'Paragraph', text: ' then text' },
    ])
  })

  it('ends a named comment at its first -->, as HTML does', () => {
    assert.deepStrictEqual(parseBlocks('<!--betterui\ntext "x --> y"\n-->'), [
      { _tag: 'Comment', name: 'betterui', text: 'text "x' },
      { _tag: 'Paragraph', text: ' y"\n-->' },
    ])
  })

  it('marks a named comment still streaming open, its body so far as its text', () => {
    assert.deepStrictEqual(parseBlocks('Intro\n\n<!--betterui\ncard "Hi"\n'), [
      { _tag: 'Paragraph', text: 'Intro' },
      { _tag: 'Comment', name: 'betterui', text: 'card "Hi"', open: true },
    ])
    assert.deepStrictEqual(parseBlocks('<!--betterui'), [{ _tag: 'Comment', name: 'betterui', text: '', open: true }])
  })

  it('keeps an unnamed or inline comment the text it was', () => {
    assert.deepStrictEqual(parseBlocks('<!-- note -->'), [{ _tag: 'Paragraph', text: '<!-- note -->' }])
    assert.deepStrictEqual(parseBlocks('<!---->'), [{ _tag: 'Paragraph', text: '<!---->' }])
    assert.deepStrictEqual(parseBlocks('See <!--betterui x --> here'), [{ _tag: 'Paragraph', text: 'See <!--betterui x --> here' }])
    assert.deepStrictEqual(parseBlocks('```html\n<!--betterui x -->\n```'), [{ _tag: 'Code', language: 'html', text: '<!--betterui x -->' }])
  })
})
