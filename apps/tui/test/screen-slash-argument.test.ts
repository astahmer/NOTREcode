import { describe, expect, it } from '@effect/vitest'
import healthScreen from '@notrecode/observability/tui/health'
import teamScreen from '@notrecode/team/tui/team'
import type { Model, Msg } from '../src/app/model.ts'
import { TuiModel } from '../src/app/model.ts'
import { ScreenRegistry } from '../src/app/screens/index.ts'
import { Update } from '../src/app/update.ts'

/**
 * Words after a screen's slash name (M39, D105): `/team 2` and `/team beta` pick the team the screen shows. A screen that
 * declares `argument` runs that one operation first and reads its rows after the answer, so the first frame already shows
 * the pick; a screen that declares none opens exactly as before, whatever was typed after its name.
 */

ScreenRegistry.remember(teamScreen)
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
const slash = (text: string) => {
  let next: Model = { ...ready(), focus: 'composer' }
  for (const character of text) next = Update.apply(next, char(character)).model
  return Update.apply(next, key('return'))
}

describe('a screen opened with words after its slash name', () => {
  it('/team 2 picks the second team with team.pick before the screen reads its rows', () => {
    const opened = slash('/team 2')
    expect(opened.model.overlay).toMatchObject({ _tag: 'Screen', id: 'team', loading: true, error: '' })
    expect(opened.commands).toEqual([{ _tag: 'ScreenAction', id: 'team', operation: 'team.pick', input: { team: '2' }, after: 'reload' }])

    const picked = Update.apply(opened.model, {
      _tag: 'ScreenActionDone',
      id: 'team',
      operation: 'team.pick',
      text: '',
      isError: false,
      after: 'reload',
    })
    expect(picked.commands).toMatchObject([{ _tag: 'LoadScreen', id: 'team', operation: 'team.list', input: {}, query: '' }])
  })

  it('/team beta names the team by its name, and the whole rest of the line is that name', () => {
    expect(slash('/team acme app').commands).toEqual([
      { _tag: 'ScreenAction', id: 'team', operation: 'team.pick', input: { team: 'acme app' }, after: 'reload' },
    ])
  })

  it('a name no team has says why in the status line, and the screen still reads the teams there are', () => {
    const opened = slash('/team 3')
    const refused = Update.apply(opened.model, {
      _tag: 'ScreenActionDone',
      id: 'team',
      operation: 'team.pick',
      text: 'TeamFailure: no team 3: Pick one of 1 Alpha, 2 Beta.',
      isError: true,
      after: 'reload',
    })
    expect(refused.model.notice).toBe('TeamFailure: no team 3: Pick one of 1 Alpha, 2 Beta.')
    expect(refused.commands).toMatchObject([{ _tag: 'LoadScreen', id: 'team', operation: 'team.list' }])
  })

  it('/team alone, and a screen that takes no words, open exactly as before', () => {
    expect(slash('/team').commands).toMatchObject([{ _tag: 'LoadScreen', id: 'team', operation: 'team.list', input: {}, query: '' }])
    expect(slash('/health anything').commands).toEqual([{ _tag: 'LoadScreen', id: 'health', operation: 'health.list', input: {}, query: '' }])
  })
})
