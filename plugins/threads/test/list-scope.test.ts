import { assert, describe, it } from '@effect/vitest'
import { ListScope } from '../src/ui/list-url.ts'

describe('the thread list scope', () => {
  it('reads several Show states in the menu order, drops unknown words and repeats, and reads none as the default', () => {
    assert.deepStrictEqual(ListScope.states('archived|done|bogus|done'), ['done', 'archived'])
    assert.deepStrictEqual(ListScope.states(''), [])
    assert.deepStrictEqual(ListScope.states('all'), [], 'the old All threads value is the default')
  })

  it('ticks and unticks one state or one project at a time', () => {
    assert.strictEqual(ListScope.toggleState('', 'done'), 'done')
    assert.strictEqual(ListScope.toggleState('done', 'settled'), 'done|settled')
    assert.strictEqual(ListScope.toggleState('done|settled', 'done'), 'settled')
    assert.strictEqual(ListScope.toggleProject('/a', '/b'), '/a|/b')
    assert.strictEqual(ListScope.toggleProject('/a|/b', '/a'), '/b')
    assert.deepStrictEqual(ListScope.projects('/a|/b'), ['/a', '/b'])
  })

  it('asks for archived threads only while Archived is ticked, and only for them when it is the one state', () => {
    assert.isTrue(ListScope.showsArchived('done|archived'))
    assert.isFalse(ListScope.onlyArchived('done|archived'))
    assert.isTrue(ListScope.onlyArchived('archived'))
    assert.isFalse(ListScope.showsArchived('done'))
  })
})
