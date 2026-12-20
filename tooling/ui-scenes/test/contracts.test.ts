import { assert, describe, it } from '@effect/vitest'
import { Cause, Effect, Exit } from 'effect'
import { type SceneDeclarationInput, SceneDeclarationError, defineScenes } from '../contracts.ts'

/**
 * The contract fails loudly on a declaration that would make its proof meaningless: a scene no deep link can name, two
 * scenes fighting over one id, a missing entry state. Without these, a scene that renders nothing looks like a pass.
 */

const scene = (id: string, over: Partial<SceneDeclarationInput['scenes'][number]> = {}) => ({
  id,
  label: id,
  state: 'populated' as const,
  viewport: 'desktop' as const,
  fixtures: [{ operation: 'health.list', reply: { ok: true as const, output: { entries: [] } } }],
  ...over,
})

const declaration = (scenes: ReadonlyArray<SceneDeclarationInput['scenes'][number]>): SceneDeclarationInput => ({ plugin: 'health', scenes })

/** What `defineScenes` threw, as its message: the declaration under test is refused, and this says why. */
const refusalOf = (input: SceneDeclarationInput): string => {
  const exit = Effect.runSyncExit(Effect.sync(() => defineScenes(input)))
  assert.isTrue(Exit.isFailure(exit), 'the declaration was accepted')
  const failure = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : undefined
  const thrown = failure === undefined ? undefined : Exit.isSuccess(failure) ? failure.value : undefined
  return thrown instanceof SceneDeclarationError ? thrown.message : causeText(exit)
}

const causeText = (exit: Exit.Exit<unknown>): string => (Exit.isFailure(exit) ? Cause.pretty(exit.cause) : '')

const entryStates = ['empty', 'loading', 'error', 'populated'] as const
const full = (extra: ReadonlyArray<SceneDeclarationInput['scenes'][number]> = []) =>
  declaration([...entryStates.map(state => scene(`health-${state}`, { state })), ...extra])

describe('scene declaration', () => {
  it('accepts the entry states, with the phone viewport as a property of one of them', () => {
    const declared = defineScenes(full([scene('health-phone', { state: 'phone', viewport: 'phone' })]))
    assert.deepStrictEqual(
      declared.scenes.map(each => `${each.id} ${each.state} ${each.viewport}`),
      [
        'health-empty empty desktop',
        'health-loading loading desktop',
        'health-error error desktop',
        'health-populated populated desktop',
        'health-phone phone phone',
      ],
    )
  })

  it('refuses a duplicate scene id and names the fix', () => {
    const message = refusalOf(full([scene('health-empty', { label: 'again' })]))
    assert.include(message, 'declared twice')
    assert.include(message, 'one deep link')
  })

  it('refuses a scene id that does not name its plugin', () => {
    const message = refusalOf(declaration(full().scenes.map(each => ({ ...each, id: each.id.replace('health-', 'observer-') }))))
    assert.include(message, 'does not start with its plugin id health')
  })

  it('refuses a scene that answers one operation twice', () => {
    const doubled = scene('health-phone', {
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'health.list', reply: { ok: true, output: { entries: [] } } },
        { operation: 'health.list', reply: { ok: true, output: { entries: [] } } },
      ],
    })
    const message = refusalOf(full([doubled]))
    assert.include(message, 'health.list is answered twice')
  })

  it('accepts one operation answered once per input', () => {
    const keyed = scene('health-phone', {
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'health.list', input: { includeRecovered: true }, reply: { ok: true, output: { entries: [] } } },
        { operation: 'health.list', reply: { ok: true, output: { entries: [] } } },
      ],
    })
    assert.deepStrictEqual(
      defineScenes(full([keyed])).scenes.map(each => each.id),
      full([keyed]).scenes.map(each => each.id),
    )
  })

  it('refuses a declaration missing an entry state, and says which', () => {
    const message = refusalOf(declaration([scene('health-empty', { state: 'empty' }), scene('health-populated', { state: 'populated' })]))
    assert.include(message, 'no loading, error scene')
  })

  it('refuses a scene id that is not kebab-case, with the field path the Schema reported', () => {
    const message = refusalOf(declaration(full().scenes.map((each, index) => (index === 0 ? { ...each, id: 'health_Empty' } : each))))
    assert.include(message, 'Expected a string matching the RegExp')
    assert.include(message, '["scenes"][0]["id"]')
  })
})
