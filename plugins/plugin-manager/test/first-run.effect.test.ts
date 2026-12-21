// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { OnboardingReport, OnboardingStepStatus } from '../src/contracts.ts'
import { FirstRunMessage, FirstRunNoDeps, LoadFirstRun } from '../src/ui/first-run.ts'
import { firstRunCard, firstVisit } from '../src/ui-metadata.ts'

/**
 * The first-run card as a plugin-manager slot island (`shell.first-run`): it reads `onboarding.status` itself, renders
 * nothing once the checklist is complete, and reports what the starter tasks wait for and whether the person dismissed
 * it. The shell only draws the slot.
 */

const step = (over: Partial<OnboardingStepStatus> & Pick<OnboardingStepStatus, 'plugin' | 'id' | 'title'>): OnboardingStepStatus => ({
  status: 'todo',
  optional: false,
  unattended: 'run',
  hint: `${over.title} hint.`,
  command: null,
  action: null,
  ...over,
})

const blocking: OnboardingReport = {
  complete: false,
  steps: [
    step({
      plugin: 'harness',
      id: 'model-source',
      title: 'Pick a default model',
      hint: 'A turn needs a model to answer.',
      command: 'notre config set agent-loop.defaultModel <model>',
    }),
  ],
}

const complete: OnboardingReport = { complete: true, steps: [] }

describe('the first-run card island', () => {
  it('is the shell.first-run contribution, beside the shell.first-visit hand-over', () => {
    assert.strictEqual(firstRunCard.slot, 'shell.first-run')
    assert.strictEqual(firstRunCard.id, 'plugin-manager.onboarding')
    assert.deepStrictEqual(firstRunCard.source, { _tag: 'Island', module: '@notrecode/plugin-manager/ui/first-run' })
    assert.strictEqual(firstVisit.slot, 'shell.first-visit')
    assert.strictEqual(firstVisit.id, 'plugin-manager.first-visit')
    assert.deepStrictEqual(firstVisit.source, { _tag: 'Island', module: '@notrecode/plugin-manager/ui/first-visit' })
  })

  it.effect('story: a blocking checklist holds the starter tasks back, and Skip hands them over', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(FirstRunNoDeps, {})
      s.resolve(LoadFirstRun, FirstRunMessage.Loaded({ report: blocking, remote: false, compact: false, dismissed: false }))
        .emitted(IslandEvents.FirstRunChanged({ open: true, dismissed: false }))
        .expectNone()
      s.send(FirstRunMessage.Dismissed())
        .emitted(IslandEvents.FirstRunChanged({ open: false, dismissed: true }))
        .expectNone()
      assert.isTrue(s.model.dismissed)
    }),
  )

  it.effect('story: a complete checklist hands the starter tasks over at once', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(FirstRunNoDeps, {})
      s.resolve(LoadFirstRun, FirstRunMessage.Loaded({ report: complete, remote: false, compact: false, dismissed: false }))
        .emitted(IslandEvents.FirstRunChanged({ open: false, dismissed: false }))
        .expectNone()
    }),
  )

  it.effect('scene: a complete checklist renders no card', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FirstRunNoDeps, {})
      s.resolve(LoadFirstRun, FirstRunMessage.Loaded({ report: complete, remote: false, compact: false, dismissed: false }))
        .emitted(IslandEvents.FirstRunChanged({ open: false, dismissed: false }))
        .expect(Locator.attr('id', 'onboarding'))
        .toBeAbsent()
        .expect(Locator.attr('data-remote-setup'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: on another machine’s page it draws the host’s missing step, never the card', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FirstRunNoDeps, {})
      s.resolve(LoadFirstRun, FirstRunMessage.Loaded({ report: blocking, remote: true, compact: false, dismissed: false }))
        .emitted(IslandEvents.FirstRunChanged({ open: true, dismissed: false }))
        .expect(Locator.attr('data-remote-setup'))
        .toHaveText(/Pick a default model.*A turn needs a model to answer.*notre config set agent-loop.defaultModel <model>/u)
        .expect(Locator.attr('id', 'onboarding'))
        .toBeAbsent()
    }),
  )
})
