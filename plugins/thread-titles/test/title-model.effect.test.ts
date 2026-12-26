// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { ModelPicker } from '@notrecode/models/ui/picker'
import { Effect, Layer, Stream } from 'effect'
import { LoadTitleAccounts, LoadTitleModelParams, TitleModelControlNoDeps, TitleModelMessage } from '../src/ui/title-model.ts'

const client = Layer.succeed(
  KernelClient,
  KernelClient.of({
    participant: { id: 'local', kind: 'human' },
    invoke: () => Effect.die(new Error('no read in this unit')),
    invokeById: () => Effect.die(new Error('no read in this unit')),
    stream: () => Stream.die(new Error('no stream in this unit')),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  }),
)
const Control = TitleModelControlNoDeps.pipe(Component.provide([client]))

const route = { model: 'codex/gpt-6-sol', account: 'codex-work', effort: 'high' as const }
const accounts = { 'codex-work': 'Codex Work', 'claude-work': 'Claude Work' }

const pick = (fields: Partial<typeof pickFields>) => IslandEvents.RunCommand({ command: 'picker.applied', input: { ...pickFields, ...fields } })
const pickFields = { agent: 'codex', model: 'codex/gpt-6-sol', effort: 'high', account: 'codex-work', accountName: 'Codex Work' }

const mount = (options: { readonly id: string; readonly route: typeof route | null; readonly names: Record<string, string> | null }) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(Control, {})
    s.resolve(
      LoadTitleModelParams,
      TitleModelMessage.ParamsRead({
        params: { id: options.id, setting: 'thread-titles.model', label: 'Title model', route: options.route },
      }),
    ).resolve(LoadTitleAccounts, TitleModelMessage.AccountsRead({ names: options.names }))

    return s
  })

describe('the title model setting control', () => {
  it.effect('scene: nothing chosen has no route and no Clear', () =>
    Effect.gen(function* () {
      const s = yield* mount({ id: 'setting-thread-titles-model', route: null, names: accounts })
      const control = Locator.attr('data-title-model-control', 'thread-titles.model')
      s.expect(control).toHaveAttribute('data-title-model-state', 'none')
      s.expect(Locator.attr('data-title-model-route')).toBeAbsent()
      s.expect(Locator.attr('data-title-model-clear')).toBeAbsent()
    }),
  )

  it.effect('scene: reads a chosen route with its account and effort, and writes a pick as that route', () =>
    Effect.gen(function* () {
      const s = yield* mount({ id: 'setting-thread-titles-model', route, names: accounts })
      const control = Locator.attr('data-title-model-control', 'thread-titles.model')
      s.expect(control)
        .toHaveAttribute('data-title-model-state', 'set')
        .expect(control)
        .toHaveAttribute('data-title-model-route', JSON.stringify({ model: 'codex/gpt-6-sol', account: 'codex-work', effort: 'high' }))
      s.childEmit(
        ModelPicker,
        'title-model-picker-setting-thread-titles-model',
        pick({ agent: 'claude-code', model: 'claude-code/opus', effort: 'medium', account: 'claude-work', accountName: 'Claude Work' }),
      ).emitted(IslandEvents.SettingChanged({ value: { model: 'claude-code/opus', account: 'claude-work', effort: 'medium' } }))
      s.expect(control).toHaveAttribute('data-title-model-route', JSON.stringify({ model: 'claude-code/opus', account: 'claude-work', effort: 'medium' }))
    }),
  )

  it.effect('scene: a chosen model whose account is gone still shows the model and says the account is no longer connected', () =>
    Effect.gen(function* () {
      const gone = { ...route, account: 'gone-account' }
      const s = yield* mount({ id: 'setting-thread-titles-model', route: gone, names: accounts })
      s.expect(Locator.attr('data-title-model-account-missing')).toHaveText('Account gone-account is no longer connected: pick another account or model.')
      s.expect(Locator.attr('data-title-model-control', 'thread-titles.model')).toHaveAttribute(
        'data-title-model-route',
        JSON.stringify({ model: 'codex/gpt-6-sol', account: 'gone-account', effort: 'high' }),
      )
    }),
  )

  it.effect('scene: two fields keep their own route and their own picks', () =>
    Effect.gen(function* () {
      const first = yield* mount({ id: 'first', route: null, names: accounts })
      const second = yield* mount({ id: 'second', route, names: accounts })
      first
        .childEmit(ModelPicker, 'title-model-picker-first', pick({}))
        .emitted(IslandEvents.SettingChanged({ value: { model: 'codex/gpt-6-sol', account: 'codex-work', effort: 'high' } }))
      const firstRoute = JSON.stringify({ model: 'codex/gpt-6-sol', account: 'codex-work', effort: 'high' })
      first.expect(Locator.attr('data-title-model-control', 'thread-titles.model')).toHaveAttribute('data-title-model-route', firstRoute)
      second.expect(Locator.attr('data-title-model-control', 'thread-titles.model')).toHaveAttribute('data-title-model-route', firstRoute)
      second
        .childEmit(
          ModelPicker,
          'title-model-picker-second',
          pick({ agent: 'claude-code', model: 'claude-code/opus', effort: 'medium', account: 'claude-work', accountName: 'Claude Work' }),
        )
        .emitted(IslandEvents.SettingChanged({ value: { model: 'claude-code/opus', account: 'claude-work', effort: 'medium' } }))
      first.expect(Locator.attr('data-title-model-control', 'thread-titles.model')).toHaveAttribute('data-title-model-route', firstRoute)
      second
        .expect(Locator.attr('data-title-model-control', 'thread-titles.model'))
        .toHaveAttribute('data-title-model-route', JSON.stringify({ model: 'claude-code/opus', account: 'claude-work', effort: 'medium' }))
    }),
  )
})
