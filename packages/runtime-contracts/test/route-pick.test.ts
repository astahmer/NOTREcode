import { assert, describe, it } from '@effect/vitest'
import { RoutePick } from '../src/route-pick.ts'

const model = 'claude-code/opus'
const named = { model, account: 'spent', effort: null }
const picked = { ...named, pickedBy: 'person' } as const

describe('which model a runtime takes', () => {
  it('refuses another provider’s model where the CLI takes only its own ids', () => {
    assert.isTrue(RoutePick.runtimeTakes('claude-code', model))
    assert.isTrue(RoutePick.runtimeTakes('claude-code', 'opus'))
    assert.isFalse(RoutePick.runtimeTakes('claude-code', 'codex/gpt-5.5'))
    assert.isTrue(RoutePick.runtimeTakes('opencode', 'opencode-go/kimi-k2'))
  })
})

describe('who picked the account of a route', () => {
  it('lets go of an account nobody picked, and keeps a person’s', () => {
    assert.deepStrictEqual(RoutePick.free(named), { model, account: null, effort: null })
    assert.strictEqual(RoutePick.free(picked), picked)
  })

  it('reads a call that repeats the thread’s route as that route, and lets only a person say a person picked', () => {
    assert.strictEqual(RoutePick.stated({ route: named, kept: picked, person: false }), picked)
    assert.strictEqual(RoutePick.stated({ route: picked, kept: named, person: true }), named)
    assert.deepStrictEqual(RoutePick.stated({ route: picked, kept: undefined, person: false }), named)
    assert.deepStrictEqual(RoutePick.stated({ route: picked, kept: undefined, person: true }), picked)
  })

  it('saves an account as a pick when the person named or changed it, not when they changed the effort beside it', () => {
    assert.deepStrictEqual(RoutePick.saved(named, null), picked)
    assert.deepStrictEqual(RoutePick.saved({ ...named, effort: 'high' }, named), { ...named, effort: 'high' })
    assert.deepStrictEqual(RoutePick.saved(picked, named), picked)
    assert.deepStrictEqual(RoutePick.saved({ ...named, effort: 'high' }, picked), { ...picked, effort: 'high' })
    assert.deepStrictEqual(RoutePick.saved({ ...picked, account: null }, picked), { model, account: null, effort: null })
  })

  it('takes a pick on the page as the person’s when it says so, or beside the account they picked before', () => {
    assert.strictEqual(RoutePick.still(named, null), named)
    assert.strictEqual(RoutePick.still(named, named), named)
    assert.strictEqual(RoutePick.still(picked, named), picked)
    assert.deepStrictEqual(RoutePick.still({ ...named, effort: 'high' }, picked), { ...picked, effort: 'high' })
    assert.deepStrictEqual(RoutePick.still({ ...named, account: 'other' }, picked), { ...named, account: 'other' })
  })

  it('keeps of a stored route someone else wrote that a person picked it only for the same choice', () => {
    assert.deepStrictEqual(RoutePick.kept(undefined, picked), named)
    assert.deepStrictEqual(RoutePick.kept(named, picked), named)
    assert.strictEqual(RoutePick.kept({ ...picked }, picked), picked)
    assert.deepStrictEqual(RoutePick.kept(picked, { ...picked, effort: 'high' }), { ...named, effort: 'high' })
    assert.strictEqual(RoutePick.kept(picked, named), named)
    assert.isNull(RoutePick.kept(picked, null))
  })
})
