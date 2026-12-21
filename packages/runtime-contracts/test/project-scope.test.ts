import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { ProjectScope, UiContribution } from '../src/ui-contribution.ts'

/**
 * Whether a panel kind or a rail item follows the project bubble (views-and-projects VP7, VP21): data on the
 * contribution, `follows`, `opens` or `global`, undeclared meaning global (golden rule 16).
 */

const threads = {
  _tag: 'PanelKind',
  plugin: 'threads',
  id: 'threads',
  title: 'Threads',
  source: { _tag: 'Island', module: '@notrecode/threads/ui/thread-list' },
} as const

const railItem = {
  _tag: 'SlotItem',
  plugin: 'workspace',
  slot: 'shell.rail-projects',
  id: 'vcs',
  source: { _tag: 'Island', module: '@notrecode/workspace/ui/vcs-history' },
} as const

const decode = Schema.decodeUnknownExit(UiContribution)

describe('ProjectScope', () => {
  it('a panel kind declares follows or global, or nothing; any other word is refused', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)({ ...threads, project: 'follows' }), { ...threads, project: 'follows' })
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)({ ...threads, project: 'global' }), { ...threads, project: 'global' })
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(threads), threads, 'undeclared stays undeclared: global')
    assert.strictEqual(decode({ ...threads, project: 'project' })._tag, 'Failure')
    assert.strictEqual(decode({ ...threads, project: true })._tag, 'Failure')
  })

  it('a slot item (a rail item) declares it the same way', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)({ ...railItem, project: 'follows' }), { ...railItem, project: 'follows' })
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(railItem), railItem)
    assert.strictEqual(decode({ ...railItem, project: 'all' })._tag, 'Failure')
  })

  it('a kind that opens on the chosen project reads it from params.project, so it must declare it (VP21)', () => {
    const work = { ...threads, project: 'opens', params: ['thread', 'project'] } as const
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(work), work)
    assert.strictEqual(decode({ ...threads, project: 'opens' })._tag, 'Failure', 'no params: refused')
    assert.strictEqual(decode({ ...threads, project: 'opens', params: ['thread'] })._tag, 'Failure', 'params without project: refused')
  })

  it('names exactly the three scopes', () => {
    assert.strictEqual(Schema.decodeUnknownSync(ProjectScope)('follows'), 'follows')
    assert.strictEqual(Schema.decodeUnknownSync(ProjectScope)('opens'), 'opens')
    assert.strictEqual(Schema.decodeUnknownSync(ProjectScope)('global'), 'global')
    assert.strictEqual(Schema.decodeUnknownExit(ProjectScope)('')._tag, 'Failure')
  })
})
