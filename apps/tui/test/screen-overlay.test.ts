import { describe, expect, it } from '@effect/vitest'
import healthScreen from '@notrecode/health/tui/health'
import { Schema } from 'effect'
import scenes from '../../../plugins/health/ui/scenes.ts'
import type { Model, Msg } from '../src/app/model.ts'
import { TuiModel } from '../src/app/model.ts'
import { ScreenRegistry } from '../src/app/screens/index.ts'
import { Update } from '../src/app/update.ts'

/**
 * Screen overlays (`screens/spec.ts`): one declarative screen names the operation it loads (`health.list` as the
 * example), decodes its rows with Effect Schema, and maps a key to a row action the update runs. The test drives the
 * pure transition with `Update.apply`, so it never needs a runtime.
 *
 * The values are the Health plugin's `health-populated` scene (`plugins/health/ui/scenes.ts`): the same fixtures the
 * fake kernel answers the `/health` screen with in the viewer and in `screen-health.test.ts`, so a row here is a row the
 * real runtime draws there.
 */

// A plugin screen is in the registry once its module loaded, which is what opening it does.
ScreenRegistry.remember(healthScreen)

const ready = (change: Partial<Model> = {}): Model => ({
  ...TuiModel.initial({ width: 80, height: 24, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  tools: [],
  ...change,
})

const key = (id: string): Msg => ({ _tag: 'Input', event: { _tag: 'Key', key: { id, text: '' } } })
const char = (text: string): Msg => ({ _tag: 'Input', event: { _tag: 'Key', key: { id: 'char', text } } })
const type = (model: Model, text: string): Model => {
  let next = model
  for (const character of text) next = Update.apply(next, char(character)).model
  return next
}

/** The `health.list` answer of the populated scene: what the screen decodes, exactly as the fake kernel sends it. */
const populated = scenes.scenes.find(scene => scene.id === 'health-populated')
const listFixture = populated?.fixtures.find(fixture => fixture.operation === 'health.list')
if (listFixture === undefined || !listFixture.reply.ok) throw new Error('scene health-populated answers health.list')
const healthOutput = Schema.decodeUnknownSync(Schema.Json)(listFixture.reply.output)

const openHealth = (): Model => {
  const typed = type({ ...ready(), focus: 'composer' }, '/health')
  const opened = Update.apply(typed, key('return'))
  return Update.apply(opened.model, { _tag: 'ScreenLoaded', at: 0, id: 'health', query: '', output: healthOutput }).model
}

describe('screen overlays', () => {
  it('a /slash opens the screen and loads its operation', () => {
    const typed = type({ ...ready(), focus: 'composer' }, '/health')
    const opened = Update.apply(typed, key('return'))
    expect(opened.model.overlay).toMatchObject({ _tag: 'Screen', id: 'health', index: 0, confirming: null, error: '' })
    expect(opened.commands).toEqual([{ _tag: 'LoadScreen', id: 'health', operation: 'health.list', input: {}, query: '' }])
  })

  it('the palette opens the same screen', () => {
    const palette = Update.apply(ready(), key('ctrl+p')).model
    const typed = type(palette, 'health')
    const rows = Update.apply(typed, key('return'))
    expect(rows.model.overlay._tag).toBe('Screen')
    expect(rows.commands).toEqual([{ _tag: 'LoadScreen', id: 'health', operation: 'health.list', input: {}, query: '' }])
  })

  it('decodes the operation output into rows, failing loudly when the shape changed', () => {
    const opened = openHealth()
    const overlay = opened.overlay
    if (overlay._tag !== 'Screen') return expect.fail('the screen overlay is open')
    expect(overlay.rows.map(row => row.label)).toEqual(['✗ usage.record · 3×', '✓ inbox.observer'])
    expect(overlay.rows.map(row => row.section)).toEqual(['failing', 'recovered'])

    const typed = type({ ...ready(), focus: 'composer' }, '/health')
    const failed = Update.apply(Update.apply(typed, key('return')).model, {
      _tag: 'ScreenLoaded',
      at: 0,
      id: 'health',
      query: '',
      output: { entries: 'no' },
    }).model
    if (failed.overlay._tag !== 'Screen') return expect.fail('the screen overlay stays open')
    expect(failed.overlay.rows).toEqual([])
    expect(failed.overlay.error).toContain('the operation output does not match the screen')
  })

  it('ignores an answer to a filter query the screen no longer shows', () => {
    // Every keystroke of a filter starts its own read, and the answers arrive in whatever order they take: one that names
    // a query the line has moved past would redraw rows the person already narrowed away.
    const opened = openHealth()
    const stale = Update.apply(opened, { _tag: 'ScreenLoaded', at: 0, id: 'health', query: 'mode', output: { entries: [] } }).model
    if (stale.overlay._tag !== 'Screen' || opened.overlay._tag !== 'Screen') return expect.fail('the screen overlay stays open')
    expect(stale.overlay.rows).toEqual(opened.overlay.rows)
    expect(stale.overlay.error).toBe('')
  })

  it('tab moves the section, up and down move the row', () => {
    const opened = openHealth()
    const next = Update.apply(opened, key('tab')).model
    if (next.overlay._tag !== 'Screen') return expect.fail('the screen overlay stays open')
    expect(next.overlay.index).toBe(1)
    expect(next.overlay.section).toBe(1)
    const back = Update.apply(next, key('shift+tab')).model
    if (back.overlay._tag !== 'Screen') return expect.fail('the screen overlay stays open')
    expect(back.overlay.index).toBe(0)
    const moved = Update.apply(back, key('down')).model
    if (moved.overlay._tag !== 'Screen') return expect.fail('the screen overlay stays open')
    expect(moved.overlay.index).toBe(1)
  })

  it('an action asks once, runs on the second press, then reloads the screen', () => {
    const opened = openHealth()
    const asked = Update.apply(opened, char('d'))
    expect(asked.commands).toEqual([])
    if (asked.model.overlay._tag !== 'Screen') return expect.fail('the screen overlay stays open')
    expect(asked.model.overlay._tag === 'Screen' ? asked.model.overlay.confirming?.action : null).toBe('d')

    const ran = Update.apply(asked.model, char('d'))
    expect(ran.commands).toEqual([
      { _tag: 'ScreenAction', id: 'health', operation: 'health.dismiss', input: { key: 'usage.record|the usage write failed' }, after: 'reload' },
    ])
    if (ran.model.overlay._tag !== 'Screen') return expect.fail('the screen overlay stays open')
    expect(ran.model.overlay.confirming).toBeNull()

    const reloaded = Update.apply(ran.model, {
      _tag: 'ScreenActionDone',
      id: 'health',
      operation: 'health.dismiss',
      text: '{"removed":true}',
      isError: false,
      after: 'reload',
    })
    expect(reloaded.commands).toEqual([{ _tag: 'LoadScreen', id: 'health', operation: 'health.list', input: {}, query: '' }])
  })

  it('a failed action keeps the screen open with the error line', () => {
    const opened = openHealth()
    const failed = Update.apply(opened, {
      _tag: 'ScreenActionDone',
      id: 'health',
      operation: 'health.dismiss',
      text: 'HealthStoreError → retry',
      isError: true,
      after: 'reload',
    })
    if (failed.model.overlay._tag !== 'Screen') return expect.fail('the screen overlay stays open')
    expect(failed.model.overlay.error).toBe('HealthStoreError → retry')
    expect(failed.commands).toEqual([])
  })

  it('esc closes the screen', () => {
    const closed = Update.apply(openHealth(), key('escape')).model
    expect(closed.overlay).toEqual({ _tag: 'None' })
  })
})
