// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { DragRows } from '@notrecode/web-plugin/row-drag'
import { Effect, Layer, Stream } from 'effect'
import type { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { LoadTitleAccounts, LoadTitleModels, LoadTitleModelParams, TitleModelControlNoDeps, TitleModelMessage } from '../src/ui/title-model.ts'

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
const payers = [
  { id: 'codex-work', name: 'Codex Work', provider: 'codex' },
  { id: 'claude-work', name: 'Claude Work', provider: 'claude-code' },
]
const models = [
  { id: 'codex/gpt-6-sol', provider: 'codex' },
  { id: 'claude-code/opus', provider: 'claude-code' },
]

const control = Locator.attr('data-title-model-control', 'thread-titles.model')
const row = (index: number) => Locator.attr('data-title-model-row', String(index))
const toggle = (index: number) => Locator.attr('data-title-model-toggle', String(index))
/** The drag of the rows, as the field mounts it: a row is `data-title-model-row`, its grip `data-title-model-grip`. */
const listDrag = DragRows({ row: 'data-title-model-row', grip: 'data-title-model-grip' })

const mount = (options: {
  readonly id: string
  readonly routes: ReadonlyArray<{
    readonly model: string
    readonly account: string | null
    readonly effort: ReasoningEffort | null
    readonly enabled?: boolean
  }>
}) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(Control, {})
    s.resolve(
      LoadTitleModelParams,
      TitleModelMessage.ParamsRead({
        params: { id: options.id, setting: 'thread-titles.model', label: 'Title model', routes: options.routes },
      }),
    )
      .resolve(LoadTitleAccounts, TitleModelMessage.AccountsRead({ payers }))
      .resolve(LoadTitleModels, TitleModelMessage.ModelsRead({ models }))

    // Two rows or more: the list hands a drag to its rows, and the scene waits for it to be running.
    return options.routes.length > 1 ? s.expectMount(listDrag) : s
  })

describe('the title model setting control', () => {
  it.effect('scene: nothing chosen offers the picker and holds no list', () =>
    Effect.gen(function* () {
      const s = yield* mount({ id: 'setting-thread-titles-model', routes: [] })
      s.expect(control).toHaveAttribute('data-title-model-state', 'none')
      s.expect(Locator.attr('data-title-model-list')).toBeAbsent()
      s.expect(Locator.attr('data-title-model-add', 'pick-model')).toHaveText('Pick a model')
    }),
  )

  it.effect('scene: reads the saved list in order, and an opened row keeps its place while the list moves', () =>
    Effect.gen(function* () {
      const second = { model: 'claude-code/opus', account: null, effort: null }
      const s = yield* mount({ id: 'setting-thread-titles-model', routes: [route, second] })
      s.expect(control).toHaveAttribute('data-title-model-state', 'set')
      s.expect(control).toHaveAttribute('data-title-model-routes', JSON.stringify([route, second]))
      s.expect(Locator.attr('data-title-model-row', '0')).toHaveAttribute('data-title-model-row-model', 'codex/gpt-6-sol')
      s.expect(Locator.attr('data-title-model-row-payer', '0')).toHaveText('Codex Work')
      s.expect(Locator.attr('data-title-model-row-payer', '1')).toHaveText('Any account')
      // An open row shows the picker that sets its model, account and effort, and the buttons that change the list.
      s.click(Locator.attr('data-title-model-toggle', '0'))
      s.expect(Locator.attr('data-title-model-row-switch', '')).toExist()
      s.expect(Locator.attr('data-title-model-row-remove', '')).toExist()
    }),
  )

  it.effect('scene: a row’s own switch and Remove write the list, and a removed row’s fallback moves up', () =>
    Effect.gen(function* () {
      const s = yield* mount({ id: 'setting-thread-titles-model', routes: [route, { model: 'claude-code/opus', account: null, effort: null }] })
      s.click(Locator.attr('data-title-model-toggle', '1'))
      s.click(Locator.attr('data-title-model-row-switch', '')).emitted(
        IslandEvents.SettingChanged({ value: [route, { model: 'claude-code/opus', account: null, effort: null, enabled: false }] }),
      )
      s.expect(Locator.attr('data-title-model-row', '1')).toHaveAttribute('data-title-model-row-enabled', 'false')
      s.click(Locator.attr('data-title-model-row-remove', '')).emitted(IslandEvents.SettingChanged({ value: [route] }))
      s.expect(Locator.attr('data-title-model-row', '1')).toBeAbsent()
    }),
  )

  it.effect('scene: a chosen model whose account is gone still shows the model and says the account is no longer connected', () =>
    Effect.gen(function* () {
      const gone = { ...route, account: 'gone-account' }
      const s = yield* mount({ id: 'setting-thread-titles-model', routes: [gone] })
      s.expect(Locator.attr('data-title-model-account-missing')).toHaveText('Account gone-account is no longer connected: pick another account or model.')
      s.expect(control).toHaveAttribute('data-title-model-routes', JSON.stringify([gone]))
    }),
  )

  it.effect('scene: two fields keep their own list and their own open row', () =>
    Effect.gen(function* () {
      const first = yield* mount({ id: 'first', routes: [route] })
      const second = yield* mount({ id: 'second', routes: [{ model: 'claude-code/opus', account: null, effort: null }] })
      first.click(Locator.attr('data-title-model-toggle', '0'))
      first.expect(control).toHaveAttribute('data-title-model-routes', JSON.stringify([route]))
      first.expect(Locator.attr('data-title-model-row-remove', '')).toExist()
      second.expect(control).toHaveAttribute('data-title-model-routes', JSON.stringify([{ model: 'claude-code/opus', account: null, effort: null }]))
      second.expect(Locator.attr('data-title-model-row-remove', '')).toBeAbsent()
    }),
  )

  it.effect('scene: a move writes the list in its new order, and the focus follows the row it moved', () =>
    Effect.gen(function* () {
      const second = { model: 'claude-code/opus', account: null, effort: null }
      const s = yield* mount({ id: 'setting-thread-titles-model', routes: [route, second] })
      s.click(Locator.attr('data-title-model-toggle', '0'))
      s.click(Locator.attr('data-row-down', ''))
        .emitted(IslandEvents.SettingChanged({ value: [second, route] }))
        .expectExact(HtmlCommand.Focus)
        .resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('data-title-model-row', '0')).toHaveAttribute('data-title-model-row-model', 'claude-code/opus')
      s.expect(Locator.attr('data-title-model-row', '1')).toHaveAttribute('data-title-model-row-model', 'codex/gpt-6-sol')
    }),
  )

  it.effect('a pick replaces only the selected fallback and writes the new list', () =>
    Effect.gen(function* () {
      const second = { model: 'claude-code/opus', account: null, effort: null }
      const s = yield* Story.make(Control, {})
      s.resolve(
        LoadTitleModelParams,
        TitleModelMessage.ParamsRead({ params: { id: 'models', setting: 'thread-titles.model', label: 'Model', routes: [route, second] } }),
      )
      s.resolve(LoadTitleAccounts, TitleModelMessage.AccountsRead({ payers }))
      s.resolve(LoadTitleModels, TitleModelMessage.ModelsRead({ models }))
      const pick = { agent: '', model: 'scripted/default', account: '', accountName: '', effort: 'high' }
      s.send(TitleModelMessage.Picked({ index: 1, pick }))
      const value = [route, { model: pick.model, account: null, effort: 'high' as const }]
      s.emitted(IslandEvents.SettingChanged({ value }))
      assert.deepStrictEqual(s.model.params?.routes, value)
    }),
  )

  // Owner 2026-12-27: the title models read in order too, so a person puts them in that order the way the agent editor's
  // models are: a grip drags a row into another place, and Alt with an arrow key moves the row whose button has the focus.
  it.effect('a drop writes the new order once, and the place a row hovers writes nothing', () =>
    Effect.gen(function* () {
      const second = { model: 'claude-code/opus', account: null, effort: null }
      const third = { model: 'codex/small', account: null, effort: null }
      const s = yield* mount({ id: 'setting-thread-titles-model', routes: [route, second, third] })
      // Carried under the last row: the row fades where it was, and the line shows under the row it would land after.
      s.mounted(DragRows, { _tag: 'Over', id: '0', index: 2 })
      s.expect(row(0)).toHaveAttribute('data-dragging', '')
      s.expect(row(2)).toHaveAttribute('data-drop-edge', 'after')
      s.check(current => assert.strictEqual(current.emitted.length, 0, 'a hover writes nothing'))
      s.mounted(DragRows, { _tag: 'Drop', id: '0', index: 2 }).emitted(IslandEvents.SettingChanged({ value: [second, third, route] }))
      s.expect(control).toHaveAttribute('data-title-model-routes', JSON.stringify([second, third, route]))
      s.expect(row(0)).toHaveAttribute('data-dragging', false)
      s.expect(row(2)).toHaveAttribute('data-drop-edge', false)
    }),
  )

  it.effect('a cancelled drag, and a drop where the row stood, keep the list and clear the marks', () =>
    Effect.gen(function* () {
      const second = { model: 'claude-code/opus', account: null, effort: null }
      const s = yield* mount({ id: 'setting-thread-titles-model', routes: [route, second] })
      s.mounted(DragRows, { _tag: 'Over', id: '1', index: 0 })
      s.expect(row(1)).toHaveAttribute('data-dragging', '')
      s.expect(row(0)).toHaveAttribute('data-drop-edge', 'before')
      s.mounted(DragRows, { _tag: 'Cancel' })
      s.expect(row(1)).toHaveAttribute('data-dragging', false)
      s.expect(row(0)).toHaveAttribute('data-drop-edge', false)
      s.expect(control).toHaveAttribute('data-title-model-routes', JSON.stringify([route, second]))
      s.check(current => assert.strictEqual(current.emitted.length, 0, 'a cancelled drag writes nothing'))
      // A row dropped where it stood is no new order either.
      s.mounted(DragRows, { _tag: 'Over', id: '1', index: 1 })
      s.expect(row(1)).toHaveAttribute('data-drop-edge', false)
      s.mounted(DragRows, { _tag: 'Drop', id: '1', index: 1 })
      s.expect(control).toHaveAttribute('data-title-model-routes', JSON.stringify([route, second]))
      s.check(current => assert.strictEqual(current.emitted.length, 0, 'a drop where it stood writes nothing'))
    }),
  )

  it.effect('the open row follows its model when another row lands above it', () =>
    Effect.gen(function* () {
      const second = { model: 'claude-code/opus', account: null, effort: null }
      const s = yield* mount({ id: 'setting-thread-titles-model', routes: [route, second] })
      s.click(toggle(0))
      s.expect(Locator.attr('data-title-model-row-remove', '')).toExist()
      // The second model lands on the first place: the row that was open keeps the model it shows, now at place 1.
      s.mounted(DragRows, { _tag: 'Drop', id: '1', index: 0 }).emitted(IslandEvents.SettingChanged({ value: [second, route] }))
      s.expect(row(1)).toHaveAttribute('data-title-model-row-model', 'codex/gpt-6-sol')
      s.expect(row(1)).toHaveAttribute('data-open', 'true')
      s.expect(Locator.attr('data-title-model-row-remove', '')).toExist()
    }),
  )

  it.effect('Alt+↓ moves the row whose button has the focus, and the first and last rows do not move', () =>
    Effect.gen(function* () {
      const second = { model: 'claude-code/opus', account: null, effort: null }
      const s = yield* mount({ id: 'setting-thread-titles-model', routes: [route, second] })
      s.expect(toggle(0)).toHaveAttribute('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown')
      s.keydown(toggle(0), 'ArrowUp', { alt: true }).expectIgnored()
      s.keydown(toggle(0), 'ArrowDown', { alt: true })
        .expectDefaultPrevented()
        .expectExact(HtmlCommand.Focus)
        .emitted(IslandEvents.SettingChanged({ value: [second, route] }))
        .resolve(HtmlCommand.Focus, { found: true })
      s.expect(row(0)).toHaveAttribute('data-title-model-row-model', 'claude-code/opus')
      s.expect(row(1)).toHaveAttribute('data-title-model-row-model', 'codex/gpt-6-sol')
      s.keydown(toggle(1), 'ArrowDown', { alt: true }).expectIgnored()
      s.expect(row(1)).toHaveAttribute('data-title-model-row-model', 'codex/gpt-6-sol')
    }),
  )

  it.effect('one model has nothing to put in order: no grip and no keys', () =>
    Effect.gen(function* () {
      const s = yield* mount({ id: 'setting-thread-titles-model', routes: [route] })
      s.expect(Locator.attr('data-title-model-grip')).toBeAbsent()
      s.expect(toggle(0)).toHaveAttribute('aria-keyshortcuts', false)
    }),
  )

  it.effect('a drag in one field leaves the other field’s list alone', () =>
    Effect.gen(function* () {
      const second = { model: 'claude-code/opus', account: null, effort: null }
      const other = { model: 'codex/gpt-6-sol', account: null, effort: null }
      const another = { model: 'claude-code/haiku', account: null, effort: null }
      const first = yield* mount({ id: 'first', routes: [route, second] })
      const secondField = yield* mount({ id: 'second', routes: [other, another] })
      first.mounted(DragRows, { _tag: 'Over', id: '0', index: 1 })
      first.expect(row(0)).toHaveAttribute('data-dragging', '')
      secondField.expect(row(0)).toHaveAttribute('data-dragging', false)
      secondField.expect(row(0)).toHaveAttribute('data-title-model-row-model', 'codex/gpt-6-sol')
      secondField.expect(row(1)).toHaveAttribute('data-title-model-row-model', 'claude-code/haiku')
    }),
  )
})
