import { describe, it } from '@effect/vitest'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { IslandEvents } from '@notrecode/web-plugin'
import { Identity } from '@notrecode/web-plugin/identity'
import { Effect } from 'effect'
import { Load, LoadPresets, Message, Retry, ThreadToolsNoDeps } from '../src/ui/tools.ts'

const presets = [
  { id: 'designer', name: 'Designer', tools: { deny: ['vcs.push'], rules: [{ tool: 'shell.run' }, { tool: 'vcs.rebase' }] } },
  { id: 'reviewer', name: 'Reviewer', tools: { allow: ['fs.read'] } },
]
const agents = [
  {
    id: 'designer',
    name: 'Designer',
    glyph: 'pen',
    tone: 2,
    description: 'UI, copy and visual polish from screenshots.',
    policy: 'designer',
    isDefault: false,
  },
  { id: 'default', name: 'notrecode', glyph: '', tone: null, description: 'The default coding agent.', policy: null, isDefault: true },
  {
    id: 'reviewer',
    name: 'Reviewer',
    glyph: 'shield',
    tone: 5,
    description: 'Reads the change and reports problems ranked by impact, with file and line for each, and how to fix it; a long brief.',
    policy: 'reviewer',
    isDefault: false,
  },
]

/**
 * Owner round 51: "These tool profiles should just be agent profiles (or All tools)." The composer menu picks an agent
 * profile; its policy (a preset, else All tools) shows in the details, which keep one height.
 */
describe('the composer agent menu', () => {
  it.effect('lists the agent profiles with the default first, details each one’s policy, and a pick runs the thread as it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadToolsNoDeps, {})
      s.expectExact(Load.make()).resolve(Load, Message.Loaded({ thread: 't-1', agents, current: 'default' }))
      const trigger = Locator.attr('id', 'thread-tools-t-1')
      // The tile is decoration: the label beside it carries the name (owner d22#1099: "Agent" until a role is picked).
      s.expect(Locator.attr('data-part', 'tools-label')).toHaveText('Agent')
      s.expect(trigger).toHaveText('NAgent')
      s.expect(trigger).toHaveAttribute('aria-label', 'Agent for this thread: Agent')
      s.expect(Locator.attr('aria-label', 'Agent for this thread')).toHaveText(/^N?notrecode\s*Default.*Designer.*Reviewer/u)
      // Each row wears the Agents panel's tile: the declared glyph on the agent's tone, and the first letter when it declares
      // none (owner r-y3: the menu used to draw a colourless robot for every profile).
      s.expect(Locator.inside(Locator.attr('data-agent-option', 'designer'), Locator.attr('data-agent-glyph', 'pen'))).toHaveAttribute('data-agent-tone', '2')
      s.expect(Locator.inside(Locator.attr('data-agent-option', 'default'), Locator.attr('data-agent-glyph', 'letter'))).toHaveText('N')
      // The trigger is the checked profile's tile: the initial on its hashed tone, since this one chose no colour.
      const triggerTile = Locator.inside(Locator.attr('id', 'thread-tools-t-1'), Locator.attr('data-agent-glyph', 'letter'))
      s.expect(triggerTile).toHaveText('N')
      s.expect(triggerTile).toHaveAttribute('data-agent-tone', String(Identity.tone('default')))
      s.expect(Locator.inside(Locator.attr('data-agent-option', 'reviewer'), Locator.attr('data-agent-glyph', 'shield'))).toHaveAttribute(
        'data-agent-tone',
        '5',
      )
      // The default agent's policy is All tools.
      s.expect(Locator.attr('data-agent-policy', 'all')).toHaveText('All tools.')
      // The open menu's details name each policy: the presets are read with the first open, never for a closed chip.
      s.childEmit(Menu, 'thread-tools', MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: 'thread-tools-t-1' }))
      s.expectExact(LoadPresets.make()).resolve(LoadPresets, Message.PresetsLoaded({ presets }))
      s.childEmit(Menu, 'thread-tools', MenuEvents.Highlighted({ value: 'designer', reason: 'pointer' }))
      s.expect(Locator.attr('data-agent-detail', 'designer')).toHaveText(
        /^UI, copy and visual polish from screenshots\.\s*Designer: All tools but vcs\.push\. Refuses 2 kinds of call\.$/u,
      )
      // A profile with no glyph falls back to the letter the directory draws, never the robot every agent wore before.
      s.expect(Locator.inside(Locator.attr('data-agent-option', 'default'), Locator.attr('data-agent-glyph', 'bot'))).toBeAbsent()
      // Picking the row already checked changes nothing.
      s.childEmit(Menu, 'thread-tools', MenuEvents.Picked({ value: 'default' }))
      s.expectNone()
      s.childEmit(Menu, 'thread-tools', MenuEvents.Picked({ value: 'reviewer' })).emitted(
        IslandEvents.RunCommand({ command: 'picker.agent', input: { agent: 'reviewer' } }),
      )
      s.expect(trigger).toHaveText('Reviewer')
      // Back to the default profile: no role of its own, so the thread stores none.
      s.childEmit(Menu, 'thread-tools', MenuEvents.Picked({ value: 'default' })).emitted(
        IslandEvents.RunCommand({ command: 'picker.agent', input: { agent: '' } }),
      )
    }),
  )

  it.effect('a new thread starts on the page’s pick and drops an older tools draft', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadToolsNoDeps, {})
      s.expectExact(Load.make())
        .resolve(Load, Message.Loaded({ thread: '', agents, current: 'designer' }))
        .emitted(IslandEvents.ThreadSettingDrafted({ key: 'agent-presets.preset', value: null }))
      s.expect(Locator.attr('id', 'thread-tools')).toHaveText('Designer')
    }),
  )

  // Owner 2026-12-12: on a tab opened while the server was slow the select stayed disabled for good, with no word why.
  it.effect('a read that did not answer says so, and opening the menu reads again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ThreadToolsNoDeps, {})
      const trigger = Locator.attr('id', 'thread-tools')
      s.expect(trigger).toHaveAttribute('disabled', '')
      s.expectExact(Load.make()).resolve(Load, Message.Failed({ error: 'The agents could not be read: the server did not answer.' }))
      s.expect(trigger).toHaveAttribute('disabled', false)
      s.expect(trigger).toHaveAttribute('data-tip', 'The agents could not be read: the server did not answer.')
      s.expectExact(Retry.make({ attempt: 1 }))
      s.childEmit(Menu, 'thread-tools', MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: 'thread-tools' }))
      s.expectExact(Retry.make({ attempt: 1 }), Load.make())
        .resolve(Load, Message.Loaded({ thread: '', agents, current: 'reviewer' }))
        .emitted(IslandEvents.ThreadSettingDrafted({ key: 'agent-presets.preset', value: null }))
      s.expect(trigger).toHaveText('Reviewer')
      // The press read them already: the waited read that was still out reads nothing more.
      s.resolve(Retry, Message.Retried())
      s.expectNone()
    }),
  )

  // Owner 2026-12-14: a red "!" sat beside "Agent" with no word why, long after the server answered again.
  it.effect('a read that failed names the problem on the chip, reads again by itself, and the mark leaves once one answers', () =>
    Effect.gen(function* () {
      const problem = 'The agents could not be read: the server did not answer.'
      const failed = yield* HtmlScene.make(ThreadToolsNoDeps, {})
      failed.expectExact(Load.make()).resolve(Load, Message.Failed({ error: problem }))
      // The mark says what is wrong, to a screen reader and on the chip's tip, and what to do.
      failed.expect(Locator.attr('id', 'thread-tools')).toHaveAttribute('aria-label', `Agent for this thread: Agent. ${problem}`)
      failed.expect(Locator.attr('data-part', 'tools-problem')).toHaveAttribute('aria-hidden', 'true')
      // It reads again by itself, waiting longer each time, and the mark leaves with the first answer.
      failed.expectExact(Retry.make({ attempt: 1 })).resolve(Retry, Message.Retried())
      failed.expectExact(Load.make()).resolve(Load, Message.Failed({ error: problem }))
      failed.expectExact(Retry.make({ attempt: 2 })).resolve(Retry, Message.Retried())
      failed
        .expectExact(Load.make())
        .resolve(Load, Message.Loaded({ thread: '', agents, current: 'reviewer' }))
        .emitted(IslandEvents.ThreadSettingDrafted({ key: 'agent-presets.preset', value: null }))
      failed.expect(Locator.attr('data-part', 'tools-problem')).toBeAbsent()
      failed.expect(Locator.attr('id', 'thread-tools')).toHaveAttribute('aria-label', 'Agent for this thread: Reviewer')
    }),
  )
})
