import { assert, describe, it } from '@effect/vitest'
import { CompositionScan } from '../../tree-rules/rules/composition.ts'
import { CompositionGuards } from '../guards.ts'

const ids = new Set(['threads', 'webmcp', 'models', 'agent-loop', 'inbox'])
const namedIn = (text: string) => CompositionGuards.namedPlugins({ uses: CompositionScan.pluginIdUses(text), ids })

// `tooling/tree-rules/test/tree-rules.test.ts` judges the tree against the frozen list, with every other guard.
describe('plugins named by id in the apps and libraries (G21)', () => {
  it('finds a configuration key, a test of what is on, a plugin field and a list of ids', () => {
    assert.deepStrictEqual(namedIn("const config = plugins.builtin['agent-loop']"), ['agent-loop'])
    assert.deepStrictEqual(namedIn('const config = plugins.builtin?.models'), ['models'])
    assert.deepStrictEqual(namedIn("if (enabledPlugins.has('webmcp')) start()"), ['webmcp'])
    assert.deepStrictEqual(namedIn("invoke(configGet, { plugin: 'inbox' })"), ['inbox'])
    assert.deepStrictEqual(namedIn("const defaults = [\n  'models',\n  'agent-loop',\n]"), ['models', 'agent-loop'])
  })

  it('leaves other words, mixed lists, comments and any other `has` alone', () => {
    assert.deepStrictEqual(namedIn("const actions = ['new-thread', 'threads', 'inbox']"), [])
    assert.deepStrictEqual(namedIn("// builtin['models']\nconst a = 1"), [])
    assert.deepStrictEqual(namedIn("if (columns.has('threads')) draw()"), [])
    assert.deepStrictEqual(namedIn("const plugin = { plugin: 'someone-elses' }"), [])
  })
})
