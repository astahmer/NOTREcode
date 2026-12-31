// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { ListScope, ListUrl, ListViews } from '../src/ui/list-url.ts'
import { Option } from 'effect'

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

describe('the thread list Started by (multiplayer M77)', () => {
  it('keys a creator by its id, and another installation’s by its id and that installation', () => {
    assert.strictEqual(ListScope.creatorKey({ id: 'anthony', installation: null }), 'anthony')
    assert.strictEqual(ListScope.creatorKey({ id: 'alice', installation: 'did:key:z6MkPeer' }), 'alice@did:key:z6MkPeer')
    assert.strictEqual(ListScope.creatorKey({ id: 'mcp:claude-code', installation: null }), 'mcp:claude-code')
  })

  it('reads its own installation’s did as this installation: a creator key and a startedBy name our own person plainly', () => {
    const self = Option.some('did:key:z6MkSelf')
    assert.strictEqual(ListScope.creatorKey({ id: 'josselin', installation: 'did:key:z6MkSelf' }, self), 'josselin')
    assert.strictEqual(ListScope.creatorKey({ id: 'alice', installation: 'did:key:z6MkPeer' }, self), 'alice@did:key:z6MkPeer')
    assert.deepStrictEqual(ListScope.creatorRef('josselin@did:key:z6MkSelf', self), { id: 'josselin', installation: null })
    assert.deepStrictEqual(ListScope.creatorRef('josselin@did:key:z6MkSelf'), { id: 'josselin', installation: 'did:key:z6MkSelf' })
    assert.deepStrictEqual(ListScope.startedBy('@me|josselin@did:key:z6MkSelf|alice@did:key:z6MkPeer', self), [
      '@me',
      { id: 'josselin', installation: null },
      { id: 'alice', installation: 'did:key:z6MkPeer' },
    ])
  })

  it('picks several creators like projects, Me as a word of its own', () => {
    assert.strictEqual(ListScope.toggleCreator('', ListScope.me), '@me')
    assert.strictEqual(ListScope.toggleCreator('@me', 'mcp:claude-code'), '@me|mcp:claude-code')
    assert.strictEqual(ListScope.toggleCreator('@me|mcp:claude-code', '@me'), 'mcp:claude-code')
    assert.deepStrictEqual(ListScope.creators('@me|alice@did:key:z6MkPeer|@me'), ['@me', 'alice@did:key:z6MkPeer'])
  })

  it('asks threads.list for the refs it names, Me as @me for the server to read as its caller, and every creator when none is picked', () => {
    assert.isUndefined(ListScope.startedBy(''))
    assert.deepStrictEqual(ListScope.startedBy('@me|mcp:claude-code|alice@did:key:z6MkPeer'), [
      '@me',
      { id: 'mcp:claude-code', installation: null },
      { id: 'alice', installation: 'did:key:z6MkPeer' },
    ])
  })

  it('keeps the picks in the address, and an address written before reads every creator', () => {
    globalThis.history.replaceState(null, '', '/?p.threads.filter=unread')
    assert.strictEqual(ListUrl.read().by, '')
    ListUrl.pick({ by: '@me|mcp:claude-code' })
    assert.strictEqual(ListUrl.read().by, '@me|mcp:claude-code')
    assert.include(decodeURIComponent(globalThis.location.search), 'p.threads.by=@me|mcp:claude-code')
    globalThis.history.replaceState(null, '', '/')
  })

  it('saves the creators with a view, and reads a view saved before them as every creator', () => {
    const base = { filter: '', project: '', sort: 'recent' as const, group: 'state' as const }
    assert.isFalse(ListViews.same({ ...base, by: '@me' }, base))
    assert.isTrue(ListViews.same({ ...base, by: '@me|bob' }, { ...base, by: 'bob|@me' }))
    assert.isTrue(ListViews.same({ ...base, by: '' }, base))
    assert.isFalse(ListViews.isDefault({ ...base, by: '@me' }))
    globalThis.localStorage.setItem('notrecode.thread-list.views', JSON.stringify([{ name: 'Old', ...base }]))
    assert.deepStrictEqual(ListViews.read(), [{ name: 'Old', ...base }])
    assert.deepStrictEqual(ListViews.saved([], { ...base, by: '@me' }, 'Mine'), [{ name: 'Mine', ...base, by: '@me' }])
    globalThis.localStorage.removeItem('notrecode.thread-list.views')
  })
})

describe('the thread list saved views', () => {
  const scope = (filter: string, project = '', sort: '' | 'recent' | 'oldest' | 'title' = '') => ({ filter, project, sort, group: 'state' as const })

  it('reads two scopes as the same when they tick the same states and projects in another order', () => {
    assert.isTrue(ListViews.same(scope('done|archived', '/a|/b'), scope('archived|done', '/b|/a')))
    assert.isFalse(ListViews.same(scope('done'), scope('done', '', 'title')))
    assert.isTrue(ListViews.isDefault(scope('')))
    assert.isFalse(ListViews.isDefault(scope('', '', 'recent')), 'a picked Last activity is its own scope')
  })

  it('saves a scope once under its name and removes it by its scope', () => {
    const one = ListViews.saved([], scope('done|settled'), 'Done, Done automatically')
    assert.deepStrictEqual(one, [{ name: 'Done, Done automatically', ...scope('done|settled') }])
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
