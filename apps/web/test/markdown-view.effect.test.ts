// @vitest-environment happy-dom
import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { InlineRefs } from '@notrecode/web-plugin/inline-refs'
import { type Block, parseBlocks } from '@notrecode/runtime-contracts/markdown'
import { codePath, linkTarget } from '@notrecode/web-plugin/markdown-blocks'
import { linkNodes } from '@notrecode/web-plugin/link-nodes'
import { CodeHighlight, type MarkdownRefs, markdownNodes, refNodes } from '@notrecode/web-plugin/markdown'
import { pageSlots } from '@notrecode/web-plugin/page-sources'

/** The timeline's Markdown on Effect UI (`views/markdown-view.ts`): the parser's blocks drawn as elements, never HTML. */
const Prose = Html.component({
  name: 'Prose',
  props: Schema.Struct({ source: Schema.String }),
  model: Schema.String,
  message: UiSchema.TaggedEnum({}),
}).make({
  init: $ => $.set($.props.source),
  update: {},
  view: (h, source) => h.div.children(...markdownNodes(h, source)),
})

const drawn = (source: string) => HtmlScene.make(Prose, { source })

/** An agent's answer, drawn with the timeline's `breaks`. */
const AgentProse = Html.component({
  name: 'AgentProse',
  props: Schema.Struct({ source: Schema.String }),
  model: Schema.String,
  message: UiSchema.TaggedEnum({}),
}).make({
  init: $ => $.set($.props.source),
  update: {},
  view: (h, source) => h.div.children(...markdownNodes(h, source, { token: () => null, image: (_, label) => label, breaks: true })),
})

describe('markdown on Effect UI', () => {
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

  // Owner, 2026-12-11: the same DSH answer read in NOTREcode had its nested items flattened into one list numbered 1–19,
  // and `**The rerun (`qs-1211b`)**` showed its backticks. The fixture is that answer's first section.
  const nestedAnswer = [
    'A. Daily-driver status',
    '',
    '1. ⚠ **First quality session (08:40): NO.**',
    '   1. **Blocker:** the REPL’s first prompt sometimes hung.',
    '   2. **Blocker:** the web’s first send ignored the saved model.',
    '   3. Plus 4 high and 5 medium findings.',
    '2. ✓ **All 11 are fixed and landed** (09:11–10:49), each with a test that fails first.',
    '3. ✓ **Already working in that session:**',
    '   1. A real edit turn.',
    '   2. A message sent mid-turn, delivered exactly once.',
    '      - in the web',
    '      - in the REPL',
    '4. ⏳ **The rerun (`qs-1211b`)** retests all 11.',
  ].join('\n')

  it('keeps nested lists as their own lists under their item, each level counting from its own first number', () => {
    const item = (text: string, nested: ReadonlyArray<Extract<Block, { _tag: 'List' }>> = []) => ({ text, nested })
    assert.deepStrictEqual(parseBlocks(nestedAnswer), [
      { _tag: 'Paragraph', text: 'A. Daily-driver status' },
      {
        _tag: 'List',
        ordered: true,
        items: [
          item('⚠ **First quality session (08:40): NO.**', [
            {
              _tag: 'List',
              ordered: true,
              items: [
                item('**Blocker:** the REPL’s first prompt sometimes hung.'),
                item('**Blocker:** the web’s first send ignored the saved model.'),
                item('Plus 4 high and 5 medium findings.'),
              ],
            },
          ]),
          item('✓ **All 11 are fixed and landed** (09:11–10:49), each with a test that fails first.'),
          item('✓ **Already working in that session:**', [
            {
              _tag: 'List',
              ordered: true,
              items: [
                item('A real edit turn.'),
                item('A message sent mid-turn, delivered exactly once.', [{ _tag: 'List', ordered: false, items: [item('in the web'), item('in the REPL')] }]),
              ],
            },
          ]),
          item('⏳ **The rerun (`qs-1211b`)** retests all 11.'),
        ],
      },
    ])
  })

  it.effect('draws a task list as boxes, ticked or not, and leaves other brackets alone', () =>
    Effect.gen(function* () {
      const scene = yield* drawn('- [x] Phone checked\n- [ ] Remove the flag\n- [y] not a task')
      const box = (state: string, label: string) => Locator.inside(Locator.attr('data-markdown-task', state), Locator.attr('aria-label', label))
      scene.expect(Locator.attr('data-markdown-task', 'done')).toHaveText('Phone checked')
      scene.expect(Locator.attr('data-markdown-task', 'open')).toHaveText('Remove the flag')
      scene.expect(box('done', 'Done')).toExist()
      scene.expect(box('open', 'Not done')).toExist()
      scene.expect(Locator.tag('input')).toHaveCount(2)
      scene.expect(Locator.text('[y] not a task')).toExist()
    }),
  )

  it('keeps a list going across blank lines, starts at its first number, and ends where the marker kind changes', () => {
    assert.deepStrictEqual(parseBlocks('3. three\n\n4. four\n   more of four\n- dot\n\nAfter'), [
      {
        _tag: 'List',
        ordered: true,
        start: 3,
        items: [
          { text: 'three', nested: [] },
          { text: 'four\nmore of four', nested: [] },
        ],
      },
      { _tag: 'List', ordered: false, items: [{ text: 'dot', nested: [] }] },
      { _tag: 'Paragraph', text: 'After' },
    ])
  })

  it.effect('draws a nested list inside its item, and inline code inside bold without its backticks', () =>
    Effect.gen(function* () {
      const s = yield* drawn(nestedAnswer)
      s.expect(Locator.inside(Locator.tag('li'), Locator.tag('ol'))).toHaveCount(2)
      s.expect(Locator.inside(Locator.inside(Locator.tag('li'), Locator.tag('ol')), Locator.tag('ul'))).toHaveCount(1)
      s.expect(Locator.tag('li')).toHaveCount(11)
      s.expect(Locator.inside(Locator.tag('strong'), Locator.tag('code'))).toHaveText('qs-1211b')
      s.expect(Locator.text('`qs-1211b`', { exact: false })).toBeAbsent()
    }),
  )

  // 2026-12-18: a question's `*Friday*` stayed raw stars; `snake_case`, `a * b` and a glob stay text.
  it.effect('draws *emphasis* and _emphasis_, and leaves snake_case, a spaced star and a glob as text', () =>
    Effect.gen(function* () {
      const s = yield* drawn('Ship on *Friday* or _Monday_, not foo_bar_baz, 2 * 3 * 4 or src/*.ts.')
      s.expect(Locator.tag('em')).toHaveCount(2)
      s.expect(Locator.tag('p')).toHaveText('Ship on Friday or Monday, not foo_bar_baz, 2 * 3 * 4 or src/*.ts.')
    }),
  )

  // QA 2026-12-12 #3: `QSF-WEB-1⏎alpha⏎beta` drew as `QSF-WEB-1 alpha beta` on one line.
  it.effect("draws an agent's single newlines as line breaks, and leaves code, lists and a person's Markdown as they were", () =>
    Effect.gen(function* () {
      const answer = 'QSF-WEB-1\nalpha\n**beta**\n\n- one\n- two\n\n```\na\nb\n```'
      const agent = yield* HtmlScene.make(AgentProse, { source: answer })
      agent.expect(Locator.inside(Locator.tag('p'), Locator.tag('br'))).toHaveCount(2)
      agent.expect(Locator.inside(Locator.tag('p'), Locator.tag('strong'))).toHaveText('beta')
      agent.expect(Locator.tag('li')).toHaveCount(2)
      agent.expect(Locator.tag('pre')).toHaveCount(1)
      agent.expect(Locator.inside(Locator.tag('pre'), Locator.tag('br'))).toHaveCount(0)
      const plain = yield* drawn(answer)
      plain.expect(Locator.tag('br')).toHaveCount(0)
    }),
  )

  // Owner 2026-12-12: a table indented under a numbered item drew as one paragraph of pipes.
  it.effect('draws a GFM table indented under a list item as a table inside that item, with the text after it', () =>
    Effect.gen(function* () {
      const source = [
        '1. **Council scores:**',
        '',
        '   | Round | Opus | Median |',
        '   |---|---|---|',
        '   | 1 | 6 | 6 |',
        '   | 2 | 7 | 7 |',
        '',
        '   Before building, the plan scored 7.5.',
        '2. **What it does:** a header.',
      ].join('\n')
      const s = yield* drawn(source)
      s.expect(Locator.inside(Locator.tag('li'), Locator.tag('table'))).toHaveCount(1)
      s.expect(Locator.inside(Locator.tag('table'), Locator.tag('td'))).toHaveCount(6)
      s.expect(Locator.text('|---|', { exact: false })).toBeAbsent()
      s.expect(Locator.inside(Locator.tag('li'), Locator.text('Before building, the plan scored 7.5.'))).toHaveCount(1)
      s.expect(Locator.tag('li')).toHaveCount(2)
    }),
  )

  it.effect('keeps a table inside the prose column, scrolling sideways instead of widening it', () =>
    Effect.gen(function* () {
      const s = yield* drawn('| Name | Count |\n| :--- | ---: |\n| alpha | 1 |')
      s.expect(Locator.attr('data-markdown-table', 'scroll')).toExist()
      s.expect(HtmlLocator.role('columnheader', { name: 'Name' })).toExist()
      s.expect(HtmlLocator.role('cell', { name: '1' })).toHaveAttribute('data-align', 'right')
    }),
  )

  it.effect('draws external links in a new tab without an opener, and keeps file paths out of the address bar', () =>
    Effect.gen(function* () {
      const s = yield* drawn('Read [the docs](https://example.com/a) and [main](src/web/main.ts).')
      s.expect(HtmlLocator.role('link', { name: 'the docs' })).toHaveAttribute('target', '_blank')
      s.expect(HtmlLocator.role('link', { name: 'the docs' })).toHaveAttribute('rel', 'noopener')
      s.expect(Locator.attr('href', 'src/web/main.ts')).toBeAbsent()
      s.expect(Locator.attr('data-file-path', 'src/web/main.ts')).toExist()
    }),
  )

  // An address written bare, as agents mostly write one, was plain text.
  it.effect('opens a bare http(s) address in a new tab, without the punctuation around it', () =>
    Effect.gen(function* () {
      const source =
        'Up on http://localhost:4173/?a=1&b=2, see <https://x.dev/a>, (https://x.dev/Foo_(bar)), **https://x.dev/b** and `https://x.dev/c`. Link:https://x.dev/d.'
      const s = yield* drawn(source)
      for (const href of [
        'http://localhost:4173/?a=1&b=2',
        'https://x.dev/a',
        'https://x.dev/Foo_(bar)',
        'https://x.dev/b',
        'https://x.dev/c',
        'https://x.dev/d',
      ]) {
        s.expect(Locator.attr('href', href)).toHaveText(href)
        s.expect(Locator.attr('href', href)).toHaveAttribute('target', '_blank')
        s.expect(Locator.attr('href', href)).toHaveAttribute('rel', 'noopener')
      }
      s.expect(HtmlLocator.role('link')).toHaveCount(6)
      s.expect(Locator.tag('p')).toHaveText(source.replaceAll(/[<>`]|\*\*/gu, ''))
    }),
  )

  it.effect('draws no link inside a link, and none for an address that is not whole', () =>
    Effect.gen(function* () {
      const s = yield* drawn('[https://x.dev/label](https://x.dev/target) then https://... and `curl https://x.dev/e` and ftp://x.dev/f')
      s.expect(HtmlLocator.role('link')).toHaveCount(1)
      s.expect(HtmlLocator.role('link')).toHaveAttribute('href', 'https://x.dev/target')
    }),
  )

  it.effect('opens an address with refs too: in a person’s message beside its mentions, while an image address stays its preview', () =>
    Effect.gen(function* () {
      const Message = Html.component({ name: 'Message', props: Schema.Struct({ source: Schema.String }), model: Schema.String, message: Refs }).make({
        init: $ => $.set($.props.source),
        update: {},
        view: (h, source) =>
          h.p.children(
            ...refNodes(h, source, {
              token: token => [h.span.attr('data-token', token.value).children(token.value)],
              image: (image, label) => [h.span.attr('data-image', image.uri).children(...label)],
              mention: span => h.span.attr('data-mention', span.target).children(span.target),
            }),
          ),
      })
      const s = yield* HtmlScene.make(Message, { source: 'Read https://x.dev/a?q=1 with @thread:t1, https://x.dev/shot.png?w=2 and jj:mtkz.' })
      s.expect(HtmlLocator.role('link')).toHaveCount(1)
      s.expect(Locator.attr('href', 'https://x.dev/a?q=1')).toHaveText('https://x.dev/a?q=1')
      s.expect(Locator.attr('data-mention', 't1')).toExist()
      s.expect(Locator.attr('data-image', 'https://x.dev/shot.png?w=2')).toExist()
      s.expect(Locator.attr('data-token', 'mtkz')).toExist()
      const answer = yield* HtmlScene.make(RefProse, { source: 'Open https://x.dev/a or `https://x.dev/b`.' })
      answer.expect(HtmlLocator.role('link')).toHaveCount(2)
    }),
  )

  // Owner, 2026-12-18: `trg_ae18f58e` in a message was raw text; a prefixed id a plugin can resolve reads as its chip.
  it.effect('offers a bare prefixed id (`trg_ae18f58e`) as an id token, and leaves one running into a word or inside a path as text', () =>
    Effect.gen(function* () {
      const Message = Html.component({ name: 'Message', props: Schema.Struct({ source: Schema.String }), model: Schema.String, message: Refs }).make({
        init: $ => $.set($.props.source),
        update: {},
        view: (h, source) =>
          h.p.children(
            ...refNodes(h, source, {
              token: token => (token.scheme === 'id' ? [h.span.attr('data-token', token.value).children(token.value)] : null),
              image: (_, label) => label,
            }),
          ),
      })
      const s = yield* HtmlScene.make(Message, { source: 'Trigger trg_ae18f58e fires (trg_0b6c6f9e), not trg_11111111z or a/trg_22222222.' })
      s.expect(Locator.attr('data-token', 'trg_ae18f58e')).toHaveText('trg_ae18f58e')
      s.expect(Locator.attr('data-token', 'trg_0b6c6f9e')).toExist()
      s.expect(Locator.attr('data-token')).toHaveCount(2)
      // Owner, 2026-12-18: an ask id (`ask00003`, or a plan line's anchor `^nvcqa71p`) is offered too, without the caret.
      const asks = yield* HtmlScene.make(Message, { source: 'Done ask00003 and ^nvcqa71p, not ask0003, x^nvcqa71p or ^1.2.3.' })
      asks.expect(Locator.attr('data-token', 'ask00003')).toHaveText('ask00003')
      asks.expect(Locator.attr('data-token', 'nvcqa71p')).toHaveText('nvcqa71p')
      asks.expect(Locator.attr('data-token')).toHaveCount(2)
    }),
  )

  it.effect('opens the addresses in a command’s output or its JSON, and keeps the text as written', () =>
    Effect.gen(function* () {
      const Output = Html.component({ name: 'Output', props: Schema.Struct({ source: Schema.String }), model: Schema.String, message: Refs }).make({
        init: $ => $.set($.props.source),
        update: {},
        view: (h, source) => h.pre.children(...linkNodes(h, source)),
      })
      const source = JSON.stringify({ stdout: 'Local: http://localhost:5173/\nDocs: https://x.dev/a.' })
      const s = yield* HtmlScene.make(Output, { source })
      s.expect(HtmlLocator.role('link')).toHaveCount(2)
      s.expect(Locator.attr('href', 'http://localhost:5173/')).toExist()
      s.expect(Locator.attr('href', 'https://x.dev/a')).toExist()
      s.expect(Locator.tag('pre')).toHaveText(source)
    }),
  )

  it.effect('keeps a hostile payload inert: no link, no image, no script', () =>
    Effect.gen(function* () {
      const s = yield* drawn('[click](javascript:alert(1)) <img src=x onerror=alert(2)> <script>alert(3)</script> [data](data:text/html,<b>x</b>)')
      s.expect(HtmlLocator.role('link')).toBeAbsent()
      s.expect(HtmlLocator.role('img')).toBeAbsent()
      s.expect(Locator.text('<script>alert(3)</script>', { exact: false })).toExist()
    }),
  )

  // Mermaid is the diagrams plugin's (`markdown.code:mermaid`): with no plugin drawing it, a closed fence is code.
  it.effect('keeps a closed mermaid fence as code, with its Copy, while no plugin draws diagrams', () =>
    Effect.gen(function* () {
      const s = yield* drawn('Before\n\n```mermaid\nflowchart LR\n  A --> B\n```')
      s.expect(Locator.tag('iframe')).toBeAbsent()
      s.expect(Locator.attr('data-language', 'mermaid')).toHaveText('flowchart LR A --> B')
      s.expect(Locator.attr('data-copy-code')).toExist()
    }),
  )

  // One highlighter for every view (`@notrecode/web-plugin/highlight`): a closed fence in a language it knows is coloured
  // once its text is final; a fence still streaming, or in a language it does not know, stays plain text.
  it.effect('highlights a closed fence in a language the highlighter knows, and leaves a streaming or unknown one plain', () =>
    Effect.gen(function* () {
      const closed = yield* drawn('```ts\nconst a = 1\n```')
      closed.expectMount(CodeHighlight({ code: 'const a = 1', language: 'ts' }))
      closed.expect(Locator.attr('data-language', 'ts')).toHaveText('const a = 1')
      const streaming = yield* drawn('```ts\nconst a = 1')
      streaming.expect(Locator.attr('data-language', 'ts')).toHaveText('const a = 1')
      const unknown = yield* drawn('```text\nplain words\n```')
      unknown.expect(Locator.attr('data-language', 'text')).toHaveText('plain words')
    }),
  )

  // Owner, 2026-12-15: a ```diff fence was a grey box of plain monospace, no line told added from removed. DSH draws
  // each row with its role (dsh-client-ui-primitives `markdown/diff-fence.ts`): added and removed rows tinted, the hunk
  // header and file lines muted, and the text kept byte for byte so Copy hands over the patch as written.
  it.effect('draws a diff fence as rows by role, the patch kept whole for Copy, while it streams and once it closes', () =>
    Effect.gen(function* () {
      const patch = [
        'diff --git a/src/a.ts b/src/a.ts',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1,2 +1,2 @@',
        ' const a = 1',
        '-const b = 2',
        '+const b = 3',
      ].join('\n')
      const closed = yield* drawn(`\`\`\`diff\n${patch}\n\`\`\``)
      closed.expect(Locator.attr('data-diff-row', 'add')).toHaveText('+const b = 3')
      closed.expect(Locator.attr('data-diff-row', 'del')).toHaveText('-const b = 2')
      closed.expect(Locator.attr('data-diff-row', 'hunk')).toHaveText('@@ -1,2 +1,2 @@')
      closed.expect(Locator.attr('data-diff-row', 'meta')).toHaveCount(3)
      closed.expect(Locator.attr('data-diff-row', 'context')).toHaveText('const a = 1')
      assert.strictEqual(Locator.textOf(closed.get(Locator.inside(Locator.attr('data-language', 'diff'), Locator.tag('code')))), patch)
      const streaming = yield* drawn('```patch\n@@ -1 +1 @@\n-old\n+new')
      streaming.expect(Locator.attr('data-diff-row', 'add')).toHaveText('+new')
      const text = yield* drawn('```text\n-1\n```')
      text.expect(Locator.attr('data-diff-row')).toBeAbsent()
    }),
  )
})

/**
 * What a message names beside its Markdown (`inline-refs.ts`): a `jj:` revision a plugin draws, and the images the
 * timeline previews — drawn through the refs the page passes, and plain text and code without them.
 */
const Refs = UiSchema.TaggedEnum({})
const refs: MarkdownRefs<typeof Refs.Type> = {
  token: () => null,
  image: () => [],
}
const RefProse = Html.component({
  name: 'RefProse',
  props: Schema.Struct({ source: Schema.String }),
  model: Schema.String,
  message: Refs,
}).make({
  init: $ => $.set($.props.source),
  update: {},
  view: (h, source) =>
    h.div.children(
      ...markdownNodes(h, source, {
        token: token => (token.scheme === 'jj' ? [h.mark.attr('data-token', token.value).children('revision')] : refs.token(token)),
        image: (image, label) => [
          h.span
            .attr('data-image', image.uri)
            .attr('data-name', image.name)
            .children(...label),
        ],
      }),
    ),
})

/** Every inline code span no scheme names, offered to the refs as a `code` token (`markdown.inline:code`). */
const CodeRefProse = Html.component({
  name: 'CodeRefProse',
  props: Schema.Struct({ source: Schema.String }),
  model: Schema.String,
  message: Refs,
}).make({
  init: $ => $.set($.props.source),
  update: {},
  view: (h, source) =>
    h.div.children(
      ...markdownNodes(h, source, {
        ...refs,
        token: token =>
          token.scheme === 'code' && /^[0-9a-f]{8}$/u.test(token.value) ? [h.mark.attr('data-code-ref', token.value).children('revision')] : null,
      }),
    ),
})

describe('what a message names', () => {
  // Owner, 2026-12-15: `a8c03454` in an answer was plain code; a revision a plugin can resolve should read as its chip.
  it.effect('offers an inline code span no scheme names as a code token, and keeps it code when nothing claims it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CodeRefProse, { source: 'Landed as `a8c03454`, then `cancelled`.' })
      s.expect(Locator.attr('data-code-ref', 'a8c03454')).toHaveText('revision')
      s.expect(Locator.tag('code')).toHaveText('cancelled')
    }),
  )

  it('reads revisions and images from code spans and bare text, and leaves paths, URLs and times alone', () => {
    assert.deepStrictEqual(InlineRefs.of('jj:kxqpmzvw'), { _tag: 'Token', scheme: 'jj', value: 'kxqpmzvw' })
    assert.deepStrictEqual(InlineRefs.of('shots/after.png'), { _tag: 'Image', uri: 'shots/after.png', name: 'after.png' })
    assert.deepStrictEqual(InlineRefs.of('https://example.com/a%20b.webp?x=1'), { _tag: 'Image', uri: 'https://example.com/a%20b.webp?x=1', name: 'a b.webp' })
    // A `file://` URL names a file on the server: the page asks for it by its path, under the same read rules as a tool.
    assert.deepStrictEqual(InlineRefs.of('file:///tmp/a%20b.png'), { _tag: 'Image', uri: '/tmp/a b.png', name: 'a b.png' })
    assert.strictEqual(InlineRefs.of('file://other-host/a.png'), null)
    assert.strictEqual(InlineRefs.of('src/web/main.ts'), null)
    assert.deepStrictEqual(
      InlineRefs.imagesOf(
        'See [the shot](shots/a.png), `shots/b.jpg`, artifact:0123456789ab and https://x.dev/c.gif; src/a.ts:12 at 10:30, again shots/a.png.',
      ),
      [
        { uri: 'shots/a.png', name: 'a.png' },
        { uri: 'shots/b.jpg', name: 'b.jpg' },
        { uri: 'artifact:0123456789ab', name: 'artifact:0123456789ab' },
        { uri: 'https://x.dev/c.gif', name: 'c.gif' },
      ],
    )
  })

  /** Owner round 84: a glob or brace names candidates, not a file. It is expanded against the workspace or dropped. */
  it('never reads a shell glob or brace as an image, and lists it as a pattern to expand', () => {
    assert.deepStrictEqual(InlineRefs.imagesOf('`*.png` and `shots/{01-a,02-b}.png` and [x](art/{a,b}/c.png)'), [])
    assert.deepStrictEqual(InlineRefs.imagePatternsOf('`*.png` and `shots/{01-a,02-b}.png` and [x](art/{a,b}/c.png)'), [
      '*.png',
      'shots/{01-a,02-b}.png',
      'art/{a,b}/c.png',
    ])
    // A real file, a URL with a query and an artifact uri stay images: only the wildcard makes a pattern.
    assert.deepStrictEqual(InlineRefs.imagesOf('`shots/a.png` `https://x.dev/c.gif?w=2`'), [
      { uri: 'shots/a.png', name: 'a.png' },
      { uri: 'https://x.dev/c.gif?w=2', name: 'c.gif' },
    ])
    assert.deepStrictEqual(InlineRefs.imagePatternsOf('a plate file: shots/a.png'), [])
  })

  it.effect('draws a claimed token and every image through the refs, and keeps what nobody claims as written', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RefProse, {
        source: 'Landed in `jj:kxqp` (and jj:mtkz). Look at [the shot](shots/a.png) or `docs/b.png`; `node:fs` stays code, see src/a.ts:12.',
      })
      s.expect(Locator.attr('data-token')).toHaveCount(2)
      s.expect(Locator.attr('data-token', 'mtkz')).toHaveText('revision')
      s.expect(Locator.attr('data-image', 'shots/a.png')).toHaveText('the shot')
      s.expect(Locator.attr('data-image', 'docs/b.png')).toHaveText('docs/b.png')
      s.expect(Locator.attr('data-image', 'docs/b.png')).toHaveAttribute('data-name', 'b.png')
      s.expect(Locator.text('node:fs')).toExist()
      s.expect(Locator.attr('data-file-path')).toBeAbsent()
      s.expect(Locator.tag('p')).toHaveText(/see src\/a\.ts:12\./u)
    }),
  )

  it('reads a stored file by its real `artifact:sha256:<hex>` uri, embedded, in a code span or bare', () => {
    const uri = `artifact:sha256:${'ab12'.repeat(16)}`
    assert.deepStrictEqual(InlineRefs.of(uri), { _tag: 'Image', uri, name: uri })
    assert.deepStrictEqual(
      InlineRefs.imagesOf(`See ![shot](${uri}), \`${uri}\` and ${uri}.`).map(image => image.uri),
      [uri],
    )
    assert.deepStrictEqual(InlineRefs.embedsOf(`![shot](${uri})`), [{ kind: 'image', uri, name: uri, alt: 'shot' }])
    assert.deepStrictEqual(InlineRefs.localMediaOf(`![shot](${uri})`), [])
  })

  it('reads what `![alt](target)` shows and every local file a text names as media, for the server to copy', () => {
    const text =
      'Before ![desktop](/tmp/shots/a-desktop.png), after ![](<shots/my shot.png>), [the demo](file:///tmp/demo%20x.mp4), `out/c.png`, ![clip](clip.webm) and https://x.dev/d.png'
    assert.deepStrictEqual(InlineRefs.embedsOf(text), [
      { kind: 'image', uri: '/tmp/shots/a-desktop.png', name: 'a-desktop.png', alt: 'desktop' },
      { kind: 'image', uri: 'shots/my shot.png', name: 'my shot.png', alt: '' },
      { kind: 'video', uri: 'clip.webm', name: 'clip.webm', alt: 'clip' },
    ])
    assert.deepStrictEqual(InlineRefs.localMediaOf(text), ['/tmp/shots/a-desktop.png', 'shots/my shot.png', 'out/c.png', '/tmp/demo x.mp4', 'clip.webm'])
    assert.strictEqual(InlineRefs.embedOf('page', 'notes.html'), null)
  })

  it('places a bare picture name under the folder of the last absolute picture path before it', () => {
    const text = 'Board: ![](/tmp/shots/1-board.png), ignore /etc/app/x.conf, then `2-board.png` and ![](3-board.png); also /work/b/4.png'
    assert.deepStrictEqual(InlineRefs.placedMediaOf(text), [
      { named: '/tmp/shots/1-board.png', path: '/tmp/shots/1-board.png' },
      { named: '2-board.png', path: '/tmp/shots/2-board.png' },
      { named: '3-board.png', path: '/tmp/shots/3-board.png' },
      { named: '/work/b/4.png', path: '/work/b/4.png' },
    ])
    assert.deepStrictEqual(InlineRefs.placedMediaOf('Shots in ~/a/: ![](~/b/1.png) and 2.png'), [
      { named: '~/b/1.png', path: '~/b/1.png' },
      { named: '2.png', path: '~/b/2.png' },
    ])
  })

  it.effect('draws `![alt](path)` as the picture or video itself, in place, with no stray "!"', () =>
    Effect.gen(function* () {
      const Embeds = Html.component({ name: 'Embeds', props: Schema.Struct({ source: Schema.String }), model: Schema.String, message: Refs }).make({
        init: $ => $.set($.props.source),
        update: {},
        view: (h, source) =>
          h.div.children(
            ...markdownNodes(h, source, {
              ...refs,
              embed: embed => [h.span.attr('data-embed', embed.uri).attr('data-kind', embed.kind).children(embed.alt)],
            }),
          ),
      })
      const s = yield* HtmlScene.make(Embeds, { source: 'Desktop: ![the desktop](/tmp/a.png) and the run ![](<out/run 1.webm>).' })
      s.expect(Locator.attr('data-embed', '/tmp/a.png')).toHaveAttribute('data-kind', 'image')
      s.expect(Locator.attr('data-embed', '/tmp/a.png')).toHaveText('the desktop')
      s.expect(Locator.attr('data-embed', 'out/run 1.webm')).toHaveAttribute('data-kind', 'video')
      s.expect(Locator.tag('p')).toHaveText('Desktop: the desktop and the run .')
    }),
  )

  it.effect('without an embed ref, `![alt](image)` is the image chip around its alt text, and without refs its alt text', () =>
    Effect.gen(function* () {
      const chip = yield* HtmlScene.make(RefProse, { source: 'Look ![the desktop](/tmp/a.png) now.' })
      chip.expect(Locator.attr('data-image', '/tmp/a.png')).toHaveText('the desktop')
      chip.expect(Locator.tag('p')).toHaveText('Look the desktop now.')
      const plain = yield* drawn('Look ![the desktop](/tmp/a.png) now.')
      plain.expect(Locator.tag('p')).toHaveText('Look the desktop now.')
    }),
  )

  it.effect('a person’s plain message draws `![alt](path)` as the image chip around its alt text, never `![` and `](`', () =>
    Effect.gen(function* () {
      const Bubble = Html.component({ name: 'Bubble', props: Schema.Struct({ source: Schema.String }), model: Schema.String, message: Refs }).make({
        init: $ => $.set($.props.source),
        update: {},
        view: (h, source) =>
          h.p.children(
            ...refNodes(h, source, {
              ...refs,
              image: (image, label) => [h.span.attr('data-image', image.uri).children(...label)],
            }),
          ),
      })
      const s = yield* HtmlScene.make(Bubble, { source: 'Mine: ![my sketch](shots/after-phone.png) and ![](<shots/b c.png>)' })
      s.expect(Locator.attr('data-image', 'shots/after-phone.png')).toHaveText('my sketch')
      s.expect(Locator.attr('data-image', 'shots/b c.png')).toHaveText('b c.png')
      s.expect(Locator.tag('p')).toHaveText('Mine: my sketch and b c.png')
    }),
  )

  it.effect('without refs, a message draws exactly as before: code stays code, an image link stays a workspace path', () =>
    Effect.gen(function* () {
      const s = yield* drawn('Landed in `jj:kxqp`; look at [the shot](shots/a.png).')
      s.expect(Locator.text('jj:kxqp')).toExist()
      s.expect(Locator.attr('data-file-path', 'shots/a.png')).toHaveText('the shot')
      s.expect(Locator.attr('data-image')).toBeAbsent()
    }),
  )
})

/**
 * A file path an answer links to (additions A2): drawn through the refs' `path` with its line read from `:42` or `#L42`,
 * so the page draws a button when a plugin's opener claims it; with no `path` ref, or a `null` answer, it stays code.
 */
describe('a file path an answer links to', () => {
  const PathProse = Html.component({
    name: 'PathProse',
    props: Schema.Struct({ source: Schema.String }),
    model: Schema.String,
    message: Refs,
  }).make({
    init: $ => $.set($.props.source),
    update: {},
    view: (h, source) =>
      h.div.children(
        ...markdownNodes(h, source, {
          ...refs,
          codePaths: true,
          path: (target, label) =>
            target.path.endsWith('.md')
              ? null
              : [
                  h.button
                    .attr('data-opens', target.path)
                    .attr('data-line', String(target.line ?? ''))
                    .children(...label),
                ],
        }),
      ),
  })

  it('reads the line a link names after the path', () => {
    assert.deepStrictEqual(linkTarget('src/a.ts:42'), { _tag: 'Path', path: 'src/a.ts', line: 42 })
    assert.deepStrictEqual(linkTarget('src/a.ts#L7'), { _tag: 'Path', path: 'src/a.ts', line: 7 })
    assert.deepStrictEqual(linkTarget('src/a.ts'), { _tag: 'Path', path: 'src/a.ts', line: undefined })
  })

  it.effect('draws what the path ref answers, and code where it answers none', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PathProse, { source: 'See [add](src/add.ts:42) and [the notes](NOTES.md).' })
      s.expect(Locator.attr('data-opens', 'src/add.ts')).toHaveText('add')
      s.expect(Locator.attr('data-opens', 'src/add.ts')).toHaveAttribute('data-line', '42')
      s.expect(Locator.attr('data-file-path', 'NOTES.md')).toHaveText('the notes')
    }),
  )

  // Owner, 2026-12-15: an answer's `foo.ts:12` was plain code. DSH offers each inline code span to its reference
  // providers (dshfiles chat `inline-references.tsx`, the `code` surface); a span shaped like a file goes to the opener.
  it('reads a file an inline code span names, and leaves operations, versions and words as code', () => {
    assert.deepStrictEqual(codePath('foo.ts:12'), { path: 'foo.ts', line: 12 })
    assert.deepStrictEqual(codePath('plugins/runs/src/a.ts:12:4'), { path: 'plugins/runs/src/a.ts', line: 12 })
    assert.deepStrictEqual(codePath('src/a.ts#L7'), { path: 'src/a.ts', line: 7 })
    assert.deepStrictEqual(codePath('docs/notes.md'), { path: 'docs/notes.md', line: undefined })
    for (const text of ['runs.list', 'agent.interrupt', 'v1.2.3', 'README.md', 'cancelled', 'a8c03454', 'https://x.dev/a.ts', 'a.ts:0'])
      assert.isNull(codePath(text), text)
  })

  it.effect('draws an inline code span naming a file through the path ref, and code where it answers none', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PathProse, { source: 'Fixed in `src/add.ts:42`; see `docs/notes.md` and `runs.list`.' })
      s.expect(Locator.attr('data-opens', 'src/add.ts')).toHaveText('src/add.ts:42')
      s.expect(Locator.attr('data-opens', 'src/add.ts')).toHaveAttribute('data-line', '42')
      s.expect(Locator.text('docs/notes.md')).toExist()
      s.expect(Locator.attr('data-opens')).toHaveCount(1)
    }),
  )

  // Owner, 2026-12-18: "give me the abs path… don't we have a way to open it into the file panel?" A path an answer
  // writes as prose (not in backticks) opens like the code span's, when it is absolute: a relative one in prose reads
  // as often as words (`and/or`, `e.g./i.e.`).
  it.effect('draws an absolute file path written as prose through the path ref, and leaves relative ones and folders as text', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PathProse, {
        source: 'Written to /srv/me/archive/plans/report.ts, see /tmp/a.ts:12. Not plans/b.ts, /srv/me nor /etc/notes.md.',
      })
      s.expect(Locator.attr('data-opens', '/srv/me/archive/plans/report.ts')).toHaveText('/srv/me/archive/plans/report.ts')
      s.expect(Locator.attr('data-opens', '/tmp/a.ts')).toHaveText('/tmp/a.ts:12')
      s.expect(Locator.attr('data-opens', '/tmp/a.ts')).toHaveAttribute('data-line', '12')
      s.expect(Locator.attr('data-opens')).toHaveCount(2)
    }),
  )
})

/**
 * A fenced block as plugins extend it (additions A6): the buttons the refs' `codeActions` answer before Copy, and the
 * items of `markdown.code:<language>` in place of the code, both only once the closing fence arrives.
 */
describe('a fenced code block plugins extend', () => {
  const CodeProse = Html.component({
    name: 'CodeProse',
    props: Schema.Struct({ source: Schema.String }),
    model: Schema.String,
    message: Refs,
  }).make({
    init: $ => $.set($.props.source),
    update: {},
    view: (h, source) =>
      h.div.children(
        ...markdownNodes(h, source, {
          ...refs,
          threadId: 't1',
          codeActions: block => (block.language === 'sh' ? [h.button.attr('data-run', block.text).children('Run')] : []),
        }),
      ),
  })

  it.effect('draws the actions the refs answer before Copy, once the fence closes', () =>
    Effect.gen(function* () {
      const closed = yield* HtmlScene.make(CodeProse, { source: '```SH\nls -la\n```\n\n```ts\nconst a = 1\n```' })
      closed.expectMount(CodeHighlight({ code: 'ls -la', language: 'SH' }))
      closed.expectMount(CodeHighlight({ code: 'const a = 1', language: 'ts' }))
      closed.expect(Locator.attr('data-run', 'ls -la')).toHaveText('Run')
      closed.expect(Locator.attr('data-run')).toHaveCount(1)
      closed.expect(Locator.attr('data-copy-code')).toHaveCount(2)
      const streaming = yield* HtmlScene.make(CodeProse, { source: '```sh\nls -la' })
      streaming.expect(Locator.attr('data-run')).toBeAbsent()
      streaming.expect(Locator.attr('data-copy-code')).toExist()
    }),
  )

  it.effect("draws a language's slot items in place of its code, the code kept hidden for Copy, and leaves other blocks alone", () =>
    Effect.gen(function* () {
      const asked: Array<{ readonly slot: string; readonly params: Readonly<Record<string, string>> }> = []
      pageSlots.provide({
        ordered: (slot, params) => {
          asked.push({ slot, params })
          return slot === 'markdown.code:csv' ? [{ id: 'tables.csv' }] : []
        },
        load: () => Promise.resolve(undefined),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => pageSlots.provide({ ordered: () => [], load: () => Promise.resolve(undefined), version: () => 0, subscribe: () => () => undefined })),
      )
      const s = yield* HtmlScene.make(CodeProse, {
        source: '```csv\na,b\n1,2\n```\n\n```ts\nconst a = 1\n```\n\n```csv\na,b\n1,2\n```\n\n```csv\nc,d',
      })
      // Two blocks of one language, even with the same code, are two items: each its own child of the view.
      s.expectMount(CodeHighlight({ code: 'const a = 1', language: 'ts' }))
      s.expect(Locator.attr('data-code-drawn', 'csv')).toHaveCount(2)
      s.expect(Locator.attr('data-slot-item', 'tables.csv')).toHaveCount(2)
      s.expect(Locator.attr('data-language', 'csv')).toHaveCount(3)
      s.expect(Locator.attr('hidden')).toHaveCount(2)
      s.expect(Locator.attr('data-copy-code')).toHaveCount(4)
      assert.deepInclude(asked, { slot: 'markdown.code:csv', params: { threadId: 't1', language: 'csv', text: 'a,b\n1,2' } })
      assert.isFalse(
        asked.some(each => each.params['text'] === 'c,d'),
        'a streaming block asks no plugin to draw it',
      )
    }).pipe(Effect.scoped),
  )

  it.effect('keeps a named comment hidden when no plugin claims it, and draws the claimed one where it stands', () =>
    Effect.gen(function* () {
      const asked: Array<{ readonly slot: string; readonly params: Readonly<Record<string, string>> }> = []
      const provide = (claimed: boolean) =>
        pageSlots.provide({
          ordered: (slot, params) => {
            asked.push({ slot, params })
            return claimed && slot === 'markdown.comment:notreui' ? [{ id: 'notreui.card' }] : []
          },
          load: () => Promise.resolve(undefined),
          version: () => 1,
          subscribe: () => () => undefined,
        })
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => pageSlots.provide({ ordered: () => [], load: () => Promise.resolve(undefined), version: () => 0, subscribe: () => () => undefined })),
      )
      const source = 'Here.\n\n<!--notreui\ncard "Hi"\n-->\n\n<!--other x -->\n\nDone.'
      provide(false)
      const hidden = yield* HtmlScene.make(CodeProse, { source })
      hidden.expect(Locator.attr('data-markdown-comment')).toBeAbsent()
      hidden.expect(Locator.tag('p')).toHaveCount(2)
      hidden.expect(Locator.text('notreui', { exact: false })).toBeAbsent()
      provide(true)
      const claimed = yield* HtmlScene.make(CodeProse, { source })
      claimed.expect(Locator.attr('data-markdown-comment', 'notreui')).toHaveCount(1)
      claimed.expect(Locator.attr('data-slot-item', 'notreui.card')).toHaveCount(1)
      claimed.expect(Locator.attr('data-markdown-comment', 'other')).toBeAbsent()
      assert.deepInclude(asked, { slot: 'markdown.comment:notreui', params: { threadId: 't1', name: 'notreui' } })
      const streaming = yield* HtmlScene.make(CodeProse, { source: 'Here.\n\n<!--notreui\ncard "Hi' })
      streaming.expect(Locator.attr('data-markdown-comment', 'notreui')).toHaveCount(1)
    }).pipe(Effect.scoped),
  )

  it.effect('draws a table and a nested list from the one parse the terminal draws too', () =>
    Effect.gen(function* () {
      const source = ['| Name | Count |', '| --- | --- |', '| a | 1 |', '', '- parent', '  - child'].join('\n')
      // The same blocks the TUI's `markdownLines` draws: a table, then a nested list, from one AST.
      assert.deepStrictEqual(
        parseBlocks(source).map(block => block._tag),
        ['Table', 'List'],
      )
      const s = yield* drawn(source)
      s.expect(Locator.tag('table')).toHaveCount(1)
      s.expect(Locator.inside(Locator.tag('li'), Locator.tag('ul'))).toHaveCount(1)
      s.expect(Locator.tag('li')).toHaveCount(2)
    }),
  )

  it.effect('draws a table a list item indented under it, under that item', () =>
    Effect.gen(function* () {
      const s = yield* drawn(['- summary', '  | Name | Count |', '  | --- | --- |', '  | a | 1 |'].join('\n'))
      s.expect(Locator.inside(Locator.tag('li'), Locator.tag('table'))).toHaveCount(1)
      s.expect(Locator.tag('th')).toHaveCount(2)
    }),
  )
})
