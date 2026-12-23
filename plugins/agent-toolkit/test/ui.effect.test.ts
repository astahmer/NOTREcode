import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { ToolkitReport, ToolkitTool } from '../src/contracts.ts'
import { ToolkitFilter } from '../src/filter.ts'
import ToolkitIsland, { Describe, LoadThreads, RelistThreads, Toolkit, ToolkitMessage, ToolkitNoDeps, ToolkitThreads, toolkitUrl } from '../src/ui/toolkit.ts'
import { toolkitPanel } from '../src/ui-metadata.ts'

/**
 * The Agent toolkit panel: a thread picker, a filter, the source tabs, then the tools as the thread's agent sees them.
 * The scenes drive the component one press at a time over a `toolkit.describe` answer; the read itself is
 * `toolkit.test.ts` on a real kernel.
 */

const tool = (over: Partial<ToolkitTool> & Pick<ToolkitTool, 'name' | 'operation'>): ToolkitTool => ({
  source: 'plugin',
  owner: 'agents',
  ownerName: 'Agents',
  kind: 'query',
  readOnly: true,
  destructive: false,
  offer: 'always',
  description: '',
  ...over,
})

const fsRead = tool({ name: 'fs_read', operation: 'fs.read', source: 'native', owner: 'tools-core', ownerName: 'Tools core', description: 'Read a file.' })
const fsWrite = tool({
  name: 'fs_write',
  operation: 'fs.write',
  source: 'native',
  owner: 'tools-core',
  ownerName: 'Tools core',
  kind: 'mutation',
  readOnly: false,
  description: 'Write a file.',
})
const agentsList = tool({ name: 'agents_list', operation: 'agents.list', description: 'Every configured agent.' })
const memorySearch = tool({
  name: 'memory_search',
  operation: 'memory.search',
  source: 'memory',
  owner: 'memory',
  ownerName: 'Memory',
  description: 'Search notes.',
})

const report: ToolkitReport = {
  threadId: 't1',
  agent: 'default',
  mode: 'deferred',
  tools: [agentsList, fsRead, fsWrite, memorySearch],
  plugins: [],
  skills: [{ name: 'review', description: 'Review a diff.', origin: 'project', pack: null, file: '/work/.agents/skills/review/SKILL.md' }],
  mcp: [],
  memory: { digest: null, byKind: [{ kind: 'feedback', count: 2 }] },
  context: {
    agent: 'default',
    model: 'scripted/default',
    instructions: ['AGENTS.md'],
    sections: [{ section: 'tools', tokens: 3_600 }],
    estimatedTokens: 3_700,
    window: 200_000,
  },
  gaps: [],
}

const threads = [
  { id: 't1', title: 'Lead roadmap' },
  { id: 't2', title: 'Web UX' },
]

type ToolkitScene = Effect.Success<ReturnType<typeof HtmlScene.make<typeof ToolkitNoDeps>>>

/** Settles the URL writes a run of tab picks and keystrokes queued, in order. */
const written = (s: ToolkitScene, count: number): ToolkitScene => (count === 0 ? s : written(s.resolve(toolkitUrl.writing, undefined), count - 1))

/** The panel past its two reads: the threads (the first is picked), then that thread's toolkit. */
const opened = (s: ToolkitScene) =>
  s
    .resolve(toolkitUrl.reading, toolkitUrl.defaults)
    .resolve(LoadThreads, ToolkitMessage.LoadedThreads({ threads, pick: 't1' }))
    .expectExact(Describe.make({ threadId: 't1' }))
    .resolve(Describe, ToolkitMessage.Loaded({ threadId: 't1', report }))

describe('Agent toolkit panel', () => {
  it.effect('the module the layout loads is the component, and the panel kind names it', () =>
    Effect.sync(() => {
      assert.strictEqual(ToolkitIsland.component, Toolkit)
      assert.deepStrictEqual(toolkitPanel.source, { _tag: 'Island', module: '@notrecode/agent-toolkit/ui/toolkit' })
      assert.strictEqual(toolkitPanel.multiple, true)
    }),
  )

  it.effect('scene: the tools are listed with their source, owner and a read-only or may-write pill', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ToolkitNoDeps, {})
      opened(s)
        .expect(Locator.attr('data-panel-header'))
        .toHaveText(/Agent toolkit[\s\S]*Everything the agent can use in this thread/u)
        .expect(Locator.attr('data-toolkit-heading', 'tools'))
        .toHaveText('Tools (4)')
        .expect(Locator.attr('data-toolkit-note', 'tools'))
        .toHaveText('As the agent of this thread sees them.')
        .expect(Locator.attr('data-toolkit-tool'))
        .toHaveCount(4)
        .expect(Locator.inside(Locator.attr('data-toolkit-tool', 'fs_read'), Locator.attr('data-toolkit-access')))
        .toHaveText('read-only')
        .expect(Locator.inside(Locator.attr('data-toolkit-tool', 'fs_write'), Locator.attr('data-toolkit-access')))
        .toHaveText('may write')
        .expect(Locator.inside(Locator.attr('data-toolkit-tool', 'fs_write'), Locator.attr('data-toolkit-source')))
        .toHaveText('native')
        .expect(Locator.inside(Locator.attr('data-toolkit-tool', 'fs_write'), Locator.attr('data-toolkit-owner')))
        .toHaveText('Tools core')
    }),
  )

  it.effect('scene: a tab keeps its source and its sections, and the filter matches a name, an owner or a description', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ToolkitNoDeps, {})
      opened(s)
        .click(Locator.attr('data-toolkit-tab', 'native'))
        .expect(Locator.attr('data-toolkit-tab', 'native'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-toolkit-tool'))
        .toHaveCount(2)
        .expect(Locator.attr('data-toolkit-section', 'skills'))
        .toBeAbsent()
        .click(Locator.attr('data-toolkit-tab', 'skills'))
        .expect(Locator.attr('data-toolkit-section', 'tools'))
        .toBeAbsent()
        .expect(Locator.attr('data-toolkit-skill', 'review'))
        .toExist()
        .click(Locator.attr('data-toolkit-tab', 'all'))
        // By owner: the two Tools core rows.
        .type(Locator.attr('data-toolkit-search'), 'tools core')
        .expect(Locator.attr('data-toolkit-tool'))
        .toHaveCount(2)
        // By description: one row.
        .type(Locator.attr('data-toolkit-search'), 'configured agent')
        .expect(Locator.attr('data-toolkit-tool'))
        .toHaveCount(1)
        .expect(Locator.attr('data-toolkit-tool', 'agents_list'))
        .toExist()
        .type(Locator.attr('data-toolkit-search'), 'nothing like this')
        .expect(Locator.attr('data-toolkit-heading', 'tools'))
        .toHaveText('Tools (0)')
      // Narrowing is the panel's own: no keystroke or tab asked for a second read, only this panel's URL writes.
      written(s, 6).expectNone()
    }),
  )

  it.effect('story: picking another thread reads its toolkit and drops a late answer for the thread it left', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ToolkitNoDeps, {})
      s.resolve(toolkitUrl.reading, toolkitUrl.defaults)
        .resolve(LoadThreads, ToolkitMessage.LoadedThreads({ threads, pick: 't1' }))
        .resolve(Describe, ToolkitMessage.Loaded({ threadId: 't1', report }))
      s.send(ToolkitMessage.PickedThread({ threadId: 't2' })).expectExact(Describe.make({ threadId: 't2' }))
      assert.isNull(s.model.report, 'the rows of the thread it left are gone')
      s.send(ToolkitMessage.Loaded({ threadId: 't1', report }))
      assert.isNull(s.model.report, 'a late answer for t1 is dropped')
      s.resolve(Describe, ToolkitMessage.Loaded({ threadId: 't2', report: { ...report, threadId: 't2', tools: [fsRead] } }))
      const settled: { readonly report: ToolkitReport | null } = s.model
      assert.deepStrictEqual(
        settled.report?.tools.map(row => row.name),
        ['fs_read'],
      )
    }),
  )

  it.effect('scene: a failed read says what failed and Retry reads again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ToolkitNoDeps, {})
      s.resolve(toolkitUrl.reading, toolkitUrl.defaults)
        .resolve(LoadThreads, ToolkitMessage.LoadedThreads({ threads, pick: 't1' }))
        .resolve(Describe, ToolkitMessage.Failed({ message: 'The agent-loop plugin is off. Turn it on with `notre plugins enable agent-loop`.' }))
        .expect(Locator.attr('data-toolkit-error'))
        .toHaveText(/notre plugins enable agent-loop/u)
        .click(Locator.attr('data-toolkit-retry'))
        .expectExact(Describe.make({ threadId: 't1' }), RelistThreads.make({ threadId: 't1' }))
        .resolve(RelistThreads, ToolkitMessage.RelistedThreads({ threads }))
        .resolve(Describe, ToolkitMessage.Loaded({ threadId: 't1', report }))
        .expect(Locator.attr('data-toolkit-error'))
        .toBeAbsent()
        .expect(Locator.attr('data-toolkit-tool'))
        .toHaveCount(4)
    }),
  )

  // Planted fault: answer a relist with `LoadedThreads`. The picker then jumps back to the thread the panel opened on.
  it.effect('Refresh reads the thread list again and stays on the picked thread', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ToolkitNoDeps, {})
      s.resolve(toolkitUrl.reading, toolkitUrl.defaults)
        .resolve(LoadThreads, ToolkitMessage.LoadedThreads({ threads, pick: 't1' }))
        .resolve(Describe, ToolkitMessage.Loaded({ threadId: 't1', report }))
      s.send(ToolkitMessage.PickedThread({ threadId: 't2' })).resolve(Describe, ToolkitMessage.Loaded({ threadId: 't2', report }))
      s.send(ToolkitMessage.ClickedRefresh())
        .resolve(RelistThreads, ToolkitMessage.RelistedThreads({ threads: [{ id: 't3', title: 'Started since' }, ...threads] }))
        .resolve(Describe, ToolkitMessage.Loaded({ threadId: 't2', report }))
      assert.strictEqual(s.model.threadId, 't2')
      assert.deepStrictEqual(
        s.model.threads.map(thread => thread.title),
        ['Started since', 'Lead roadmap', 'Web UX'],
      )
    }),
  )

  it.effect('scene: two panels keep their own tab and filter', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(ToolkitNoDeps, {})
      const second = yield* HtmlScene.make(ToolkitNoDeps, {})
      written(opened(first).click(Locator.attr('data-toolkit-tab', 'native')).type(Locator.attr('data-toolkit-search'), 'write'), 2)
      opened(second)
        .expect(Locator.attr('data-toolkit-tab', 'all'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-toolkit-search'))
        .toHaveValue('')
        .expect(Locator.attr('data-toolkit-tool'))
        .toHaveCount(4)
      first
        .expect(Locator.attr('data-toolkit-tab', 'native'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-toolkit-search'))
        .toHaveValue('write')
        .expect(Locator.attr('data-toolkit-tool'))
        .toHaveCount(1)
    }),
  )

  it.effect('scene: a link opens the panel on its tab and its filter', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ToolkitNoDeps, {})
      s.resolve(toolkitUrl.reading, { tab: 'native', q: 'write', offer: 'all' })
        .resolve(LoadThreads, ToolkitMessage.LoadedThreads({ threads, pick: 't1' }))
        .resolve(Describe, ToolkitMessage.Loaded({ threadId: 't1', report }))
        .expect(Locator.attr('data-toolkit-tab', 'native'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-toolkit-search'))
        .toHaveValue('write')
    }),
  )

  it.effect('scene: a section and a Tools group fold from their header, with their count, and the other panel keeps its own', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(ToolkitNoDeps, {})
      const second = yield* HtmlScene.make(ToolkitNoDeps, {})
      opened(first)
        .expect(Locator.attr('data-toolkit-fold', 'group:Tools core'))
        .toHaveText('Tools core (2)')
        .click(Locator.attr('data-toolkit-fold', 'group:Tools core'))
        .expect(Locator.attr('data-toolkit-fold', 'group:Tools core'))
        .toHaveAttribute('aria-expanded', 'false')
        .expect(Locator.attr('data-toolkit-tool'))
        .toHaveCount(2)
        .click(Locator.attr('data-toolkit-fold', 'skills'))
        .expect(Locator.attr('data-toolkit-skill', 'review'))
        .toBeAbsent()
        .expect(Locator.attr('data-toolkit-heading', 'skills'))
        .toHaveText('Skills (1)')
        .expect(Locator.attr('data-toolkit-heading', 'memory'))
        .toHaveText('Memory (2)')
      opened(second).expect(Locator.attr('data-toolkit-tool')).toHaveCount(4).expect(Locator.attr('data-toolkit-skill', 'review')).toExist()
      first.click(Locator.attr('data-toolkit-fold', 'group:Tools core')).expect(Locator.attr('data-toolkit-tool')).toHaveCount(4)
    }),
  )

  it.effect('scene: Always visible and On search split the tools by how the model reaches them, each with its count', () =>
    Effect.gen(function* () {
      const deferred: ToolkitReport = { ...report, tools: [{ ...agentsList, offer: 'deferred' }, fsRead, fsWrite, { ...memorySearch, offer: 'loaded' }] }
      const s = yield* HtmlScene.make(ToolkitNoDeps, {})
      s.resolve(toolkitUrl.reading, toolkitUrl.defaults)
        .resolve(LoadThreads, ToolkitMessage.LoadedThreads({ threads, pick: 't1' }))
        .resolve(Describe, ToolkitMessage.Loaded({ threadId: 't1', report: deferred }))
        .expect(Locator.attr('data-toolkit-offer-filter', 'always'))
        .toHaveText('Always visible 3')
        .expect(Locator.attr('data-toolkit-offer-filter', 'search'))
        .toHaveText('On search 1')
        .click(Locator.attr('data-toolkit-offer-filter', 'search'))
        .expect(Locator.attr('data-toolkit-tool'))
        .toHaveCount(1)
        .expect(Locator.attr('data-toolkit-tool', 'agents_list'))
        .toExist()
        .expectHas(toolkitUrl.save({ offer: 'search' }, 'push'))
      written(s, 1)
    }),
  )

  it.effect('scene: each row leads to where it comes from: Discover, its settings, the skill file', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ToolkitNoDeps, {})
      opened(s)
        .click(Locator.inside(Locator.attr('data-toolkit-tool', 'fs_read'), Locator.attr('data-toolkit-discover')))
        .emitted(IslandEvents.OpenPanel({ kind: 'discover', params: { plugin: 'tools-core' } }))
        .click(Locator.inside(Locator.attr('data-toolkit-tool', 'fs_read'), Locator.attr('data-toolkit-settings')))
        .emitted(IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'plugin:tools-core' } }))
        .click(Locator.attr('data-toolkit-skill-file', 'review'))
        .emitted(IslandEvents.OpenPanel({ kind: 'files', params: { path: '/work/.agents/skills/review/SKILL.md' } }))
    }),
  )

  it('opens on Defaults unless the panel was opened on a thread, and offers Defaults first', () => {
    assert.strictEqual(ToolkitThreads.pick({ threads, asked: '' }), '', 'no focused thread: Defaults, never the newest thread')
    assert.strictEqual(ToolkitThreads.pick({ threads, asked: 't2' }), 't2')
    assert.strictEqual(ToolkitThreads.pick({ threads, asked: 'gone' }), '')
    assert.deepStrictEqual(
      ToolkitThreads.options({ threads, threadsLoaded: true }).map(option => option.label),
      ['Defaults', 'Lead roadmap', 'Web UX'],
    )
  })

  it.effect('scene: Defaults reads the default agent outside any thread and says so', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ToolkitNoDeps, {})
      s.resolve(toolkitUrl.reading, toolkitUrl.defaults)
        .resolve(LoadThreads, ToolkitMessage.LoadedThreads({ threads, pick: '' }))
        .expectExact(Describe.make({ threadId: '' }))
        .resolve(Describe, ToolkitMessage.Loaded({ threadId: '', report: { ...report, threadId: null } }))
        .expect(Locator.attr('data-toolkit-note', 'tools'))
        .toHaveText('Defaults: what a new thread’s default agent gets.')
    }),
  )

  it('narrows by tab and text without dropping an unknown part', () => {
    const unknown: ToolkitReport = { ...report, skills: null }
    assert.deepStrictEqual(
      ToolkitFilter.narrow({ report: unknown, tab: 'memory', query: '' }).tools.map(row => row.name),
      ['memory_search'],
    )
    assert.isNull(ToolkitFilter.narrow({ report: unknown, tab: 'all', query: 'x' }).skills)
  })
})
