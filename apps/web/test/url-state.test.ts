import { assert, describe, it } from '@effect/vitest'
import { PluginUrl } from '@notrecode/web-plugin'
import { Effect, Option, Schema, Stream } from 'effect'
import { PageUrl } from '../src/web/url-state.ts'

const stateOf = (overrides: Partial<typeof PageUrl.initial>) => ({ ...PageUrl.initial, ...overrides })

/** Every parameter a state owns, its default spelled as `null`: what a full write of that state looks like. */
const patchOf = (state: typeof PageUrl.initial) => ({
  thread: state.thread === '' ? null : state.thread,
  panel: state.panel === '' ? null : state.panel,
  view: state.view === '' ? null : state.view,
  settings: state.settings === '' ? null : state.settings,
})

describe('PageUrl.changes', () => {
  it.effect('offers no Back and Forward signal where there is no history to walk', () =>
    Effect.map(Stream.runCollect(PageUrl.changes), events =>
      assert.deepStrictEqual([...events], [], 'a view subscribes unconditionally, so the guard against no window lives in PageUrl.changes alone'),
    ),
  )
})

describe('the typed URL state', () => {
  it('decodes every parameter it owns, and the new-thread page from an empty search', () => {
    assert.deepStrictEqual(PageUrl.decode(''), PageUrl.initial)
    assert.deepStrictEqual(
      PageUrl.decode('?thread=t1&panel=p2&view=usage&settings=plugin:webmcp.settings&configQ=git'),
      // Spelled from the defaults, so a new parameter states its own case here instead of failing this one.
      {
        ...PageUrl.initial,
        thread: 't1',
        panel: 'p2',
        view: 'usage',
        settings: 'plugin:webmcp.settings',
        configQ: 'git',
      },
    )
  })

  it('falls back to the default for a value it cannot decode, instead of refusing the link', () => {
    assert.deepStrictEqual(PageUrl.decode('?settingsIn=bogus&settings=NOT%20A%20SECTION'), PageUrl.initial)
  })

  it('writes what differs from the default, over a search it does not own', () => {
    const state = stateOf({ thread: 't1', view: 'usage' })
    assert.strictEqual(PageUrl.patch('?as=mine&relay=1', patchOf(state)), '?as=mine&relay=1&thread=t1&view=usage')
    assert.strictEqual(PageUrl.patch('?as=mine', patchOf(PageUrl.initial)), '?as=mine', 'a default state writes nothing and drops nothing')
  })

  it('round-trips, so a reload or a shared link lands on the same place', () => {
    const state = stateOf({
      thread: 't7',
      panel: 'p4',
      view: 'settings',
      settings: 'plugin:usage',
    })
    assert.deepStrictEqual(PageUrl.decode(PageUrl.patch('', patchOf(state))), state)
  })

  it('patches one parameter without dropping the others or reordering them', () => {
    assert.strictEqual(PageUrl.patch('?as=mine&thread=t1', { thread: 't2', panel: 'p1' }), '?as=mine&thread=t2&panel=p1')
    assert.strictEqual(PageUrl.patch('?as=mine&thread=t1&view=usage', { thread: null, view: null }), '?as=mine')
    assert.strictEqual(PageUrl.patch('', { configQ: 'release notes' }), '?configQ=release+notes')
    assert.strictEqual(PageUrl.patch('?view=x', { view: 'x' }), '?view=x', 'an unchanged patch keeps the URL it was given')
  })

  it('spells every default as an absent parameter', () => {
    assert.deepStrictEqual(
      Object.values(patchOf(PageUrl.initial)).filter(value => value !== null),
      [],
    )
  })

  it('does nothing without an address bar, so a test or a replay page can call it', () => {
    assert.deepStrictEqual(PageUrl.read(), PageUrl.initial)
    PageUrl.write({ view: null })
  })
})

describe('a view takes its parameters with it when it leaves the screen', () => {
  const owners = ['settings', 'discover', 'backlog.board', 'memory']

  it('drops Settings’ parameters once Settings is off screen, the board’s staying while it shows', () => {
    const left = PageUrl.scope({
      search: '?panel=p198&view=backlog.board&settings=plugins&configQ=git&configOnly=1&p.backlog.board.layout=list',
      owners,
      showing: ['backlog.board'],
      stash: {},
    })
    assert.strictEqual(left.search, '?panel=p198&view=backlog.board&p.backlog.board.layout=list')
    assert.deepStrictEqual(left.stash, { settings: { settings: 'plugins', configQ: 'git', configOnly: '1' } })
  })

  it('puts a view’s parameters back when it shows again, without overwriting what the address bar names', () => {
    const back = PageUrl.scope({
      search: '?view=settings&settings=general',
      owners,
      showing: ['settings'],
      stash: { settings: { settings: 'plugins', configQ: 'git' }, memory: { 'p.memory.q': 'deploy' } },
    })
    assert.strictEqual(back.search, '?view=settings&settings=general&configQ=git')
    assert.deepStrictEqual(back.stash, { memory: { 'p.memory.q': 'deploy' } })
  })

  it('keeps what no scoped view owns: the thread list, the participant, a plugin outside the layout', () => {
    const search = '?as=mine&thread=t1&view=thread&p.threads.q=bug&p.health.tab=usage'
    assert.strictEqual(PageUrl.scope({ search, owners, showing: ['thread'], stash: {} }).search, search)
  })

  it('tells a dotted kind from its parameters: `p.backlog.board.x` is the board’s, not a `backlog` view’s', () => {
    const scoped = PageUrl.scope({ search: '?p.backlog.board.layout=list&p.backlog.q=x', owners: ['backlog'], showing: [], stash: {} })
    assert.strictEqual(scoped.search, '?p.backlog.board.layout=list')
  })
})

describe('a plugin UI owns its own parameters', () => {
  const health = PluginUrl.declare({
    tab: Schema.Literals(['overview', 'usage']).pipe(Schema.withDecodingDefaultKey(Effect.succeed('overview'))),
    item: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(''))),
  })

  it('namespaces them by plugin, so two plugins and the page never collide', () => {
    assert.deepStrictEqual(PluginUrl.namesOf({ plugin: 'health', params: health }), ['p.health.tab', 'p.health.item'])
    assert.deepStrictEqual(PluginUrl.namesOf({ plugin: 'activity', params: health }), ['p.activity.tab', 'p.activity.item'])
  })

  it('carries the text of the names it declared, and the declaration decodes it', () => {
    assert.deepStrictEqual(PluginUrl.read({ plugin: 'health', params: health, search: 'p.health.tab=usage&thread=t1' }), { tab: 'usage' })
    assert.deepStrictEqual(
      PluginUrl.read({ plugin: 'health', params: health, search: 'p.other.tab=usage' }),
      {},
      'another plugin’s parameter is not this one’s',
    )
    assert.deepStrictEqual(
      Option.getOrThrow(Schema.decodeUnknownOption(health)({})),
      { tab: 'overview', item: '' },
      'an absent name decodes to its declared default',
    )
  })

  it('survives a page write, so the two views never drop each other', () => {
    assert.strictEqual(PageUrl.patch('?p.health.tab=usage', patchOf(stateOf({ thread: 't1' }))), '?p.health.tab=usage&thread=t1')
  })
})
