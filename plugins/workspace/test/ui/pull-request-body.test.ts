import { assert, describe, it } from '@effect/vitest'
import { pullRequestBody } from '../../src/ui/pull-request-body.ts'

/** What a forge's HTML-in-Markdown description becomes: Markdown, folded parts and the pictures it shows. */

const only = (body: string): string => {
  const { parts } = pullRequestBody(body)
  assert.isAtMost(parts.length, 1, 'the description has one part')
  const [part] = parts
  return part === undefined ? '' : part._tag === 'Markdown' ? part.text : assert.fail('the part is folded')
}
const urisOf = (body: string) => pullRequestBody(body).pictures.map(picture => picture.uri)

const shot = 'https://github.com/user-attachments/assets/0b6c1d7e'

describe('pullRequestBody', () => {
  it('an <img> becomes a picture, its size dropped and its address unescaped', () => {
    const body = `Before\n\n<img width="300" alt="The [cart] | page" src="${shot}?a=1&amp;b=2" />`
    assert.strictEqual(only(body), `Before\n\n![The cart page](<${shot}?a=1&b=2>)`)
    assert.deepStrictEqual(urisOf(body), [`${shot}?a=1&b=2`])
  })

  it('finds Markdown pictures without an extension, on GitLab with a size after them, each once', () => {
    const body = `![a](${shot})\n![b](/uploads/0123abcd/shot.png){width=600 height=400}\n![a again](${shot})`
    assert.deepStrictEqual(urisOf(body), [shot, '/uploads/0123abcd/shot.png'])
    assert.notInclude(only(body), 'width=600')
  })

  it('a linked picture keeps where it links to', () => {
    const { pictures } = pullRequestBody(
      `[![build](https://ci.example/badge.svg)](https://ci.example/run/1) <a href="https://e.example/"><img src="${shot}"></a>`,
    )
    assert.deepStrictEqual(pictures, [
      { uri: 'https://ci.example/badge.svg', href: 'https://ci.example/run/1' },
      { uri: shot, href: 'https://e.example/' },
    ])
  })

  it('code is left as written, fenced or inline', () => {
    const fence = '```html\n<img src="https://a.example/x.png">\n<!-- kept -->\n<details>\n```'
    const body = `${fence}\n\nUse \`<b>\` and \`![x](https://a.example/y.png)\`.`
    assert.strictEqual(only(body), body)
    assert.deepStrictEqual(urisOf(body), [])
  })

  it('details are folded parts, nested, with their summary as plain text and their pictures found', () => {
    const { parts, pictures } = pullRequestBody(
      `Top\n<details open><summary><b>All \`checks\`</b></summary>\n\nInside\n\n<details><summary>Shots</summary>![s](${shot})</details>\n</details>\nEnd`,
    )
    assert.deepStrictEqual(parts, [
      { _tag: 'Markdown', text: 'Top' },
      {
        _tag: 'Fold',
        summary: 'All checks',
        open: true,
        parts: [
          { _tag: 'Markdown', text: 'Inside' },
          { _tag: 'Fold', summary: 'Shots', open: false, parts: [{ _tag: 'Markdown', text: `![s](${shot})` }] },
        ],
      },
      { _tag: 'Markdown', text: 'End' },
    ])
    assert.strictEqual(pictures.length, 1)
  })

  it('details nobody closed fold to the end, and escaped ones stay text', () => {
    assert.deepStrictEqual(pullRequestBody('<details>rest').parts, [
      { _tag: 'Fold', summary: 'Details', open: false, parts: [{ _tag: 'Markdown', text: 'rest' }] },
    ])
    assert.strictEqual(only('&lt;details&gt; is a tag'), '<details> is a tag')
  })

  it('an HTML table becomes a Markdown one with its pictures in the cells', () => {
    const body = `<table>\n<tr><th>Before</th><th>After</th></tr>\n<tr><td><img src="${shot}"></td><td>a<br>b | c</td></tr>\n</table>`
    assert.strictEqual(only(body), `| Before | After |\n| --- | --- |\n| ![](<${shot}>) | a b \\| c |`)
  })

  it('comments and layout tags go, text tags become Markdown, any other tag stays text', () => {
    const body =
      '<!-- template -->\n<div align="center">\n<h2>Why</h2>\n<p><strong>Tax</strong> in <code>cart</code><br/>once</p>\n</div>\nAn Array<string> <script>x</script>'
    assert.strictEqual(only(body), '## Why\n\n**Tax** in `cart`\nonce\n\nAn Array<string> <script>x</script>')
  })

  it('a description of comments alone is empty', () => {
    assert.deepStrictEqual(pullRequestBody('<!-- describe your change -->\n').parts, [])
  })
})
