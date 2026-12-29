import { assert, describe, it } from '@effect/vitest'
import { pageTagOf } from '../src/page-tag.ts'

const page = (head: string, body = '<body><p>checklist</p></body>') => `<!doctype html><html><head>${head}</head>${body}</html>`

describe('the notre-page tag', () => {
  it('reads a plain tag', () => {
    assert.deepStrictEqual(pageTagOf(page('<meta name="notre-page" content="trip">')), { name: 'trip', continues: false })
  })

  it('reads data-continues with any value', () => {
    assert.deepStrictEqual(pageTagOf(page('<meta name="notre-page" content="trip" data-continues>')), { name: 'trip', continues: true })
    assert.deepStrictEqual(pageTagOf(page('<meta name="notre-page" content="trip" data-continues="yes">')), { name: 'trip', continues: true })
  })

  it('trims content and reads a missing content as empty', () => {
    assert.deepStrictEqual(pageTagOf(page('<meta name="notre-page" content="  trip  ">')), { name: 'trip', continues: false })
    assert.deepStrictEqual(pageTagOf(page('<meta name="notre-page">')), { name: '', continues: false })
  })

  it('reads other attributes and single quotes', () => {
    assert.deepStrictEqual(pageTagOf(page("<meta charset='utf-8' name='notre-page' content='trip' data-x='1'>")), {
      name: 'trip',
      continues: false,
    })
  })

  it('reads upper-case META', () => {
    assert.deepStrictEqual(pageTagOf(page('<META NAME="notre-page" CONTENT="trip">')), { name: 'trip', continues: false })
    assert.deepStrictEqual(pageTagOf(page('<META NAME="Notre-Page" CONTENT="trip">')), { name: 'trip', continues: false })
  })

  it('answers undefined when no tag is there', () => {
    assert.isUndefined(pageTagOf(page('<title>No page here</title>')))
  })

  it('ignores a tag in a comment, script, template or body', () => {
    assert.isUndefined(pageTagOf(page('<!-- <meta name="notre-page" content="trip"> -->')))
    assert.isUndefined(pageTagOf(page('<script>const tag = \'<meta name="notre-page" content="trip">\'</script>')))
    assert.isUndefined(pageTagOf(page('<template><meta name="notre-page" content="trip"></template>')))
    assert.isUndefined(pageTagOf(page('', '<body><meta name="notre-page" content="trip"></body>')))
  })
})
