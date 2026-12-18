// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { ListScope, ListUrl, ListViews } from '../src/ui/list-url.ts'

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

describe('the thread list saved views', () => {
  const scope = (filter: string, project = '', sort: 'recent' | 'oldest' | 'title' = 'recent') => ({ filter, project, sort, group: 'state' as const })

  it('reads two scopes as the same when they tick the same states and projects in another order', () => {
    assert.isTrue(ListViews.same(scope('done|archived', '/a|/b'), scope('archived|done', '/b|/a')))
    assert.isFalse(ListViews.same(scope('done'), scope('done', '', 'title')))
    assert.isTrue(ListViews.isDefault(scope('')))
  })

  it('saves a scope once under its name and removes it by its scope', () => {
    const one = ListViews.saved([], scope('done|settled'), 'Done, Settled')
    assert.deepStrictEqual(one, [{ name: 'Done, Settled', ...scope('done|settled') }])
    assert.strictEqual(ListViews.saved(one, scope('settled|done'), 'again'), one, 'the same scope is not kept twice')
    assert.deepStrictEqual(ListViews.removed(one, scope('settled|done')), [])
  })

  it('starts a list whose address names no scope on the last one picked, and leaves a named one alone', () => {
    ListUrl.pick({ filter: 'done|archived', project: '/srv/a' })
    ListViews.remember()
    globalThis.history.replaceState(null, '', '/')
    ListViews.restore()
    assert.deepStrictEqual(ListViews.scopeOf(ListUrl.read()), scope('done|archived', '/srv/a'))
    globalThis.history.replaceState(null, '', '/?p.threads.filter=unread')
    ListViews.restore()
    assert.strictEqual(ListUrl.read().filter, 'unread', 'a link keeps the scope it names')
  })

  it('drops a saved view it no longer reads and keeps the others', () => {
    const good = { name: 'Done', ...scope('done') }
    globalThis.localStorage.setItem('notrecode.thread-list.views', JSON.stringify([good, { name: 'Old', ...scope('done'), sort: 'gone' }]))
    assert.deepStrictEqual(ListViews.read(), [good])
  })

  it('offers no room past twelve views', () => {
    const twelve = Array.from({ length: 12 }, (_, index) => ({ name: `v${index}`, ...scope('done', `/p${index}`) }))
    assert.isTrue(ListViews.full(twelve))
    assert.strictEqual(ListViews.saved(twelve, scope('unread'), 'more'), twelve)
  })
})
