import { assert, describe, it } from '@effect/vitest'
import { step } from '../src/app/loop.ts'
import { type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { makeInputDecoder } from '../src/input/keys.ts'
import { charInput, keyInput } from './harness.ts'

/** What a short search left out is said in the footer, for the query on screen alone. */

const searching: Model = {
  ...TuiModel.initial({ width: 120, height: 30, channel: 'local' }),
  connection: 'ready',
  focus: 'sidebar',
  sidebar: { index: 0, searching: true, query: { text: 'se', caret: 2 }, hits: [], archived: false, purging: null },
}
const said: Msg = { _tag: 'SearchHits', query: 'se', hits: [], notSearched: ['beginnings of words in messages (type three letters)'] }

const typed = (model: Model, input: ReturnType<typeof charInput>) =>
  makeInputDecoder()(input).reduce((held, event) => step(held, { _tag: 'Input', event }, []).model, model)

describe('the sidebar search', () => {
  it('names what it left out, and the next letter or Escape takes the line away', () => {
    const { model } = step(searching, said, [])
    assert.strictEqual(model.notice, 'not searched: beginnings of words in messages (type three letters)')
    assert.strictEqual(typed(model, charInput('a')).notice, '')
    assert.strictEqual(typed(model, keyInput('escape')).notice, '')
    assert.strictEqual(step({ ...searching, sidebar: { ...searching.sidebar, query: { text: 'sea', caret: 3 } } }, said, []).model.notice, '')
  })

  it('says that search is still being prepared, until an answer no longer does', () => {
    const note = 'Still preparing search; older messages may take a moment'
    const { model } = step(searching, { _tag: 'SearchHits', query: 'se', hits: [], note }, [])
    assert.strictEqual(model.notice, note)
    assert.strictEqual(step(model, { _tag: 'SearchHits', query: 'se', hits: [] }, []).model.notice, '')
  })
})
