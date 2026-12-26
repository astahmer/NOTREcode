// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { beforeAll, onTestFinished } from 'vitest'
import { assert } from '@effect/vitest'
import type { RunState } from '../src/contracts.ts'
import type { KernelClient } from '@notrecode/web-plugin/client'
import type { ApprovalView } from '@notrecode/runtime-contracts/ui'
import { pageApprovalViews } from '@notrecode/web-plugin/approval-views'
import { Effect, Exit, Fiber, Schema, Stream } from 'effect'
import { pageDialogs } from '@notrecode/web-plugin/dialog'
import { RunControlMessage as PartMessage, RunControlPart } from '../src/ui/run-control-part.ts'
import { CardCalls } from '../src/ui/card-calls.ts'
import { RunControl, RunControlEvents, RunControlMessage } from '../src/ui/run-control-component.ts'
import { type RunControlFacts, runControlChannels } from '@notrecode/web-plugin/run-control'
import { compactAge } from '@notrecode/web-plugin/compact-age'
import { askCard, AskNumbers } from '@notrecode/web-plugin/ask-card'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { registerCoreToolViews } from './core-tool-views.ts'
import { readWaitingQuestion } from '../src/ui/waiting-question.ts'

beforeAll(registerCoreToolViews)

/**
 * The run control's card as an Effect UI component (`plans/30-effect-ui.md`, 3b.4): the approval the thread
 * panel publishes on the tab's channel, drawn, and the answer chosen reported back. Each case uses a panel of its own.
 */

const parked: RunControlFacts = {
  scope: '',
  state: 'waitingApproval',
  reason: '',
  pendingApproval: { key: 'approval-1', reason: 'fs.write is not in the allow list' },
  pendingWait: null,
  decided: null,
  call: {
    tool: 'Fs write',
    summary: 'path notes.txt · content plan',
    target: 'notes.txt',
    operation: 'fs.write',
    input: { path: 'notes.txt', content: 'plan' },
  },
  answering: false,
  error: '',
  mayDecide: true,
  runId: '',
  threadId: '',
  asksQuestion: false,
  question: null,
  held: null,
  copied: false,
}

/** Opens the card on `facts`, with the tools' `views` the page knows (none by default). */
const opened = (panel: string, facts: RunControlFacts, views: ReadonlyArray<ApprovalView> = []) =>
  Effect.gen(function* () {
    pageApprovalViews.provide({ views: () => views, subscribe: () => () => undefined })
    onTestFinished(() => pageApprovalViews.provide({ views: () => [], subscribe: () => () => undefined }))
    runControlChannels.of(panel).publish(facts)
    const scene = yield* HtmlScene.make(RunControl, { panel })
    // The choices of a question answered in place listen for its number keys: a scene acknowledges that running.
    const choices = facts.asksQuestion && facts.mayDecide && facts.question?.batch === undefined ? (facts.question?.options.length ?? 0) : 0

    return choices > 0 ? scene.expectMount(AskNumbers({})) : scene
  })

describe('the run control card draws the run the thread panel publishes', () => {
  // Owner round 38: the action and its file first, what will change, why it asks, then Reject · Allow for this thread ·
  // Allow once (Claude Code's and Codex's choices); ⌘/Ctrl+Enter in the card allows once.
  it.effect('an approval that covers one call only offers Reject and Allow once', () =>
    Effect.gen(function* () {
      const request = { tool: 'agentPresets.create', input: { preset: 'mine' }, cwd: null, agent: 'codex', account: null, digest: 'd1', once: true as const }
      const reason = 'codex wants to run agentPresets.create — {"preset":"mine"} · presets need a person'
      const once = { ...parked, call: null, pendingApproval: { key: 'call:1', reason, request } }
      const s = yield* opened('rc-once', once)
      s.expect(Locator.attr('id', 'approval-reason')).toHaveText('{"preset":"mine"} · presets need a person')
      s.expect(Locator.attr('id', 'approve-thread')).toBeAbsent()
      s.expect(Locator.attr('id', 'reject')).toExist()
      s.click(Locator.attr('id', 'approve')).emitted(RunControlEvents.Approve())

      // The sentence holds the call's input: a viewer who may not answer reads neither.
      const viewer = yield* opened('rc-once-viewer', { ...once, mayDecide: false })
      viewer.expect(Locator.attr('id', 'approval-args-hidden')).toExist()
      viewer.expect(Locator.attr('id', 'approval-reason')).toBeAbsent()
    }),
  )

  // The owner's words: who asks, what is allowed now, what would be after; one yes, no standing right.
  it.effect('a change an agent asks for reads its title, both sides of each row and its notes, and offers no standing yes', () =>
    Effect.gen(function* () {
      const change = {
        title: 'Make "Reviewer" the default preset',
        target: 'agent-presets:default',
        stamp: 'SECRET-STAMP',
        rows: [
          { label: 'Preset', now: 'No preset', after: 'Reviewer' },
          { label: 'Model calls per turn', now: "The agent's own limit", after: 'At most 20' },
        ],
        notes: ['Touches 3 threads now, from the next turn on.'],
      }
      const until = Date.UTC(2100, 0, 1)
      const request = { tool: 'agentPresets.set', cwd: '/work/app', agent: 'codex', account: null, digest: 'd1', once: true as const, change, until }
      const asked = { ...parked, call: null, pendingApproval: { key: 'call:1', reason: `codex asks: ${change.title}\nPreset: No preset → Reviewer`, request } }
      const s = yield* opened('rc-change', asked)
      s.expect(Locator.attr('id', 'approval-title')).toHaveText(change.title)
      s.expect(Locator.attr('id', 'approval-where')).toHaveText('Asked by agent codex · 2 things change: preset, model calls per turn · /work/app')
      s.expect(Locator.attr('id', 'approval-change')).toHaveText("WhatNowAfterPresetNo presetReviewerModel calls per turnThe agent's own limitAt most 20")
      s.expect(Locator.attr('id', 'approval-change-notes')).toHaveText(
        /^Touches 3 threads now, from the next turn on\.A yes makes this one change and allows nothing else\.Without an answer the request ends .+\.$/u,
      )
      s.expect(Locator.attr('id', 'approval-reason')).toBeAbsent()
      s.expect(Locator.attr('id', 'approve-thread')).toBeAbsent()
      // The change stays after the call, so its yes does not say "once".
      s.expect(Locator.attr('id', 'approve')).toHaveText('Allow this change')
      s.click(Locator.attr('id', 'approve')).emitted(RunControlEvents.Approve())
      s.click(Locator.attr('id', 'reject')).emitted(RunControlEvents.Reject({ reason: '' }))

      // A new preset has nothing on one side: that is said once, not on every row.
      const created = { ...change, rows: change.rows.map(row => ({ ...row, now: 'Does not exist' })) }
      const fresh = yield* opened('rc-change-new', { ...asked, pendingApproval: { ...asked.pendingApproval, request: { ...request, change: created } } })
      fresh.expect(Locator.attr('id', 'approval-change-now')).toHaveText('Now: Does not exist')
      fresh.expect(Locator.attr('id', 'approval-change')).toHaveText('WhatAfterPresetReviewerModel calls per turnAt most 20')

      // A long value goes last, so it never hides a short one below it.
      const mixed = {
        ...change,
        rows: [
          { label: 'Role prompt', now: 'None', after: 'Review only. '.repeat(20) },
          { label: 'Tools it may use', now: 'All', after: 'fs.read, '.repeat(12) },
          ...change.rows,
        ],
      }
      const sorted = yield* opened('rc-change-long', { ...asked, pendingApproval: { ...asked.pendingApproval, request: { ...request, change: mixed } } })
      sorted
        .expect(Locator.attr('id', 'approval-where'))
        .toHaveText('Asked by agent codex · 4 things change: preset, model calls per turn, tools it may use, role prompt · /work/app')
      sorted.expect(Locator.attr('id', 'approval-change')).toHaveText(/Preset[\s\S]*Model calls per turn[\s\S]*Tools it may use[\s\S]*Role prompt/)

      // Whom it reaches moves: what it was asked with until the page read it again, then today's. It stands above the rows,
      // which may need scrolling, and is said at zero too.
      const moving = { ...change, notes: [], notesNow: { asked: ['Touches 3 threads now.'], operationId: 'agentPresets.reach', input: {} } }
      const waiting = { ...asked, pendingApproval: { ...asked.pendingApproval, request: { ...request, change: moving } } }
      const before = yield* opened('rc-change-asked', waiting)
      before.expect(Locator.attr('id', 'approval-change-reach')).toHaveText('Touches 3 threads now.')
      before.expect(Locator.attr('id', 'approval-change-notes')).toHaveText(/^A yes makes/u)
      const read = yield* opened('rc-change-read', { ...waiting, changeNotes: ['No open thread uses it now.', 'Agents set to this preset: Ada.'] })
      read.expect(Locator.attr('id', 'approval-change-reach')).toHaveText('No open thread uses it now. Agents set to this preset: Ada.')
      s.expect(Locator.attr('id', 'approval-change-reach')).toBeAbsent()

      const viewer = yield* opened('rc-change-viewer', { ...asked, mayDecide: false })
      viewer.expect(Locator.attr('id', 'approval-change')).toBeAbsent()
      viewer.expect(Locator.attr('id', 'approval-args-hidden')).toExist()
      viewer.expect(Locator.attr('id', 'approval-title')).toHaveText('agentPresets.set')
      viewer.expect(Locator.attr('id', 'approve')).toBeAbsent()
    }),
  )

  it.effect('a parked call leads with the action and its file, previews the change, and each answer reports itself', () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-parked', parked)
      s.expect(Locator.attr('id', 'approval')).toHaveAttribute('role', 'group')
      s.expect(Locator.attr('id', 'approval-title')).toHaveText('Write notes.txt')
      s.expect(Locator.attr('id', 'approval-target')).toHaveText('notes.txt')
      s.expect(Locator.attr('id', 'approval-preview')).toHaveText('+plan')
      s.expect(Locator.attr('id', 'approval-risk')).toBeAbsent()
      s.expect(Locator.attr('id', 'approval-reason')).toHaveText('fs.write is not in the allow list')
      s.expect(Locator.attr('id', 'approve')).toHaveText('Allow once')
      s.click(Locator.attr('id', 'approve')).emitted(RunControlEvents.Approve())
      s.click(Locator.attr('id', 'approve-thread')).emitted(RunControlEvents.ApproveForThread())
      s.click(Locator.attr('id', 'reject')).emitted(RunControlEvents.Reject({ reason: '' }))
      s.keydown(Locator.attr('id', 'approval'), 'Enter', { meta: true }).emitted(RunControlEvents.Approve())
    }),
  )

  // Orca's deny with words (owner, 2026-12-16): the field under the answers goes with Reject, and Reject says so.
  it.effect('a reason typed under the answers goes with Reject, and Enter in the field rejects with it', () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-reason', parked)
      s.type(Locator.attr('id', 'reject-reason'), 'Use the staging bucket')
      s.expect(Locator.attr('id', 'reject')).toHaveText('Reject with reason')
      s.click(Locator.attr('id', 'reject')).emitted(RunControlEvents.Reject({ reason: 'Use the staging bucket' }))
      s.keydown(Locator.attr('id', 'reject-reason'), 'Enter').emitted(RunControlEvents.Reject({ reason: 'Use the staging bucket' }))
    }),
  )

  // Owner round 52 (Claude Code, Codex): a rate limit no longer ends the turn with a Retry button; the run waits, the card
  // counts down, Retry now ends the wait and Stop cancels it. Parked after its attempts, it says so and keeps both.
  it.effect('a run waiting out a rate limit counts down with Retry now and Stop; parked, it says how many attempts failed', () =>
    Effect.gen(function* () {
      const reason = {
        label: 'Rate limited',
        detail: 'opencode-go rate-limited the request',
        hint: null,
        attempt: 2,
        attempts: 8,
        retryNow: 'agent.retry-now:r1',
      }
      // A deadline far ahead, so the line reads hours whatever the clock says; the countdown's words are RunWaits' own test.
      const until = Date.UTC(2100, 0, 1)
      const s = yield* opened('rc-wait', {
        ...parked,
        state: 'waiting',
        pendingApproval: null,
        call: null,
        pendingWait: { key: 'w', kind: 'event', until, event: 'agent.retry-now:r1', reason },
      })
      s.expect(Locator.attr('id', 'run-wait-line')).toHaveText(/^Rate limited · retrying in \d+ h \d\d min, at .+ · attempt 2 of 8$/u)
      s.expect(Locator.attr('id', 'run-wait')).toHaveText(/Retry nowStop turnopencode-go rate-limited the request$/u)
      s.click(Locator.attr('id', 'run-retry-now')).emitted(RunControlEvents.RetryNow())
      s.click(Locator.attr('id', 'run-stop')).emitted(RunControlEvents.Stop())
      const parkedAfter = yield* opened('rc-parked-wait', {
        ...parked,
        state: 'waiting',
        pendingApproval: null,
        call: null,
        pendingWait: {
          key: 'w',
          kind: 'event',
          until: null,
          event: 'agent.retry-now:r1',
          reason: { ...reason, attempt: 8, hint: 'Retry later or configure a fallback chain.' },
        },
      })
      parkedAfter.expect(Locator.attr('id', 'run-wait-line')).toHaveText('Rate limited · paused after 8 attempts')
      parkedAfter.expect(Locator.attr('id', 'run-retry-now')).toExist()
      parkedAfter.expect(Locator.attr('id', 'retry')).toBeAbsent()
    }),
  )

  it.effect('a run held back for its project says so, shows the command with Copy, and offers Stop', () =>
    Effect.gen(function* () {
      const command = "cd '/work/strict' && notre runs resume run-1"
      const why = 'This project has its own settings and is not trusted yet, so this turn was not started here.'
      const held = { needsYou: true, why, command, project: '/Users/bea/work/strict', untrusted: true }
      const facts = { ...parked, state: 'running' as const, pendingApproval: null, call: null, held }
      const s = yield* opened('rc-held', facts)
      s.expect(Locator.attr('id', 'run-held-line')).toHaveText('Waits for you: project not trusted')
      s.expect(Locator.attr('id', 'run-held')).toHaveText(/was not started here\. Trust the project to start it here, or run the command in its folder\./u)
      s.expect(Locator.attr('id', 'run-held')).toHaveText(/Trust project…Copy commandStop$/u)
      s.expect(Locator.attr('id', 'run-held-project')).toHaveText('/Users/bea/work/strict')
      s.click(Locator.attr('id', 'run-held-trust')).emitted(RunControlEvents.TrustHeld())
      s.expect(Locator.attr('id', 'run-held-command')).toHaveText(command)
      s.click(Locator.attr('id', 'run-held-copy')).emitted(RunControlEvents.CopyHeld())
      s.click(Locator.attr('id', 'run-stop')).emitted(RunControlEvents.Stop())
      const checking = yield* opened('rc-held-check', { ...facts, held: { ...held, needsYou: false, untrusted: false } })
      checking.expect(Locator.attr('id', 'run-held-line')).toHaveText("Waiting: its project's settings are checked again by itself")
      checking.expect(Locator.attr('id', 'run-held-trust')).toBeAbsent()
      const known = yield* opened('rc-held-known', { ...facts, held: { ...held, untrusted: false } })
      known.expect(Locator.attr('id', 'run-held-trust')).toBeAbsent()
      known.expect(Locator.attr('id', 'run-held-line')).toHaveText('Waits for you: run it in its project')
      known.expect(Locator.attr('id', 'run-held')).toHaveText(/was not started here\. Run the command in the project folder\./u)
      const watching = yield* opened('rc-held-watching', { ...facts, mayDecide: false })
      watching.expect(Locator.attr('id', 'run-held-trust')).toBeAbsent()
    }),
  )

  it.effect('Trust project… asks a person first: Cancel trusts nothing, Trust grants that folder', () =>
    Effect.gen(function* () {
      const project = '/Users/bea/work/strict'
      const held = { needsYou: true, why: 'Not trusted yet.', command: 'notre runs resume run-1', project, untrusted: true }
      const waiting = { ...RunControlPart.init('run-1'), state: 'running', held }
      const asked = (step: ReturnType<typeof RunControlPart.update>) => step.commands.map(each => (each._tag === 'Interrupt' ? null : each.args))
      const pressed = RunControlPart.update(waiting, PartMessage.TrustHeld())
      assert.deepStrictEqual(asked(pressed), [{ trust: true, text: project }])
      assert.deepStrictEqual(asked(RunControlPart.update(waiting, PartMessage.CopyHeld())), [{ trust: false, text: held.command }], 'Copy trusts nothing')
      assert.deepStrictEqual(RunControlPart.update(pressed.model, PartMessage.TrustHeld()).commands, [], 'a second press asks nothing more')
      const known = { ...waiting, held: { ...held, untrusted: false } }
      assert.deepStrictEqual(RunControlPart.update(known, PartMessage.TrustHeld()).commands, [])

      const granted: Array<Schema.Json> = []
      const client = { invokeById: (operation: string, input: Schema.Json) => Effect.sync((): Schema.Json => (granted.push([operation, input]), null)) }
      const answered = (choice: 'cancel' | 'confirm') =>
        Effect.gen(function* () {
          const asking = yield* Effect.forkChild(CardCalls.trustHeldProject(client, pageDialogs, project), { startImmediately: true })
          const open = pageDialogs.pending()
          assert.match(open?.request.body ?? '', /^\/Users\/bea\/work\/strict\n\n.*config, plugins and hooks/u)
          const id = open?.id ?? ''
          assert.isTrue(Exit.isFailure(yield* Effect.exit(pageDialogs.answer({ id, choice: 'confirm', by: 'agent' }))), 'an agent may not answer')
          yield* pageDialogs.answer({ id, choice, by: 'human' })

          return yield* Fiber.join(asking)
        })
      assert.deepStrictEqual(yield* answered('cancel'), PartMessage.Delivered())
      assert.deepStrictEqual(granted, [])
      assert.deepStrictEqual(yield* answered('confirm'), PartMessage.Delivered())
      assert.deepStrictEqual(granted, [['trust.grant', { project, confirm: true }]])
      assert.isFalse(RunControlPart.update(pressed.model, PartMessage.Delivered()).model.answering, 'Cancel gives the buttons back')
    }),
  )

  it.effect('a command outside the project says what it risks; the sentence the run parked with keeps only its why', () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-risk', {
        ...parked,
        pendingApproval: {
          key: 'approval-1',
          reason: 'The agent wants to run shell.run — shell.run runs: rm -rf build (approval mode ask)',
          request: { tool: 'shell.run', agent: 'builder', cwd: '/var/folders/_p/mx79/T/notrecode-composer-mhNLut/outside', digest: 'd-1' },
        },
        call: { tool: 'Shell run', summary: 'command rm -rf build', operation: 'shell.run', input: { command: 'rm -rf build' } },
      })
      s.expect(Locator.attr('id', 'approval-title')).toHaveText('Run rm -rf build')
      s.expect(Locator.attr('id', 'approval-risk')).toHaveText('Deletes files')
      s.expect(Locator.attr('id', 'approval-where')).toHaveText('builder · …/notrecode-composer-mhNLut/outside')
      s.expect(Locator.attr('id', 'approval-where')).toHaveAttribute('data-tip', 'builder · /var/folders/_p/mx79/T/notrecode-composer-mhNLut/outside')
      s.expect(Locator.attr('id', 'approval-reason')).toHaveText('shell.run runs: rm -rf build (approval mode ask)')
    }),
  )

  it.effect('a reason that does not repeat the title is shown whole, dashes included', () =>
    Effect.gen(function* () {
      const reason = 'The work before this approval was cut off and may be half done.\nRun the smoke test — $ smoke · in /srv — then approve.'
      const s = yield* opened('rc-whole', {
        ...parked,
        call: null,
        pendingApproval: { key: 'plan.p1.ship', reason, request: { tool: 'plans.step', agent: null, cwd: null, digest: 'd-1' } },
      })
      // The page keeps the line break (`pre-line`); the scene reads any run of white space as one space.
      s.expect(Locator.attr('id', 'approval-reason')).toHaveText(reason.replace('\n', ' '))
      s.expect(Locator.attr('id', 'approval-preview')).toBeAbsent()
    }),
  )

  it.effect('the approval card names the AI account the run spends beside its agent and directory', () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-account', {
        ...parked,
        pendingApproval: {
          key: 'approval-1',
          reason: 'The agent wants to run fs.write — fs.write is not in the allow list',
          request: { tool: 'fs.write', agent: 'builder', cwd: '/work/app', account: 'claude-max', digest: 'd-acct' },
        },
      })
      s.expect(Locator.attr('id', 'approval-where')).toHaveText('builder · claude-max · /work/app')
      s.expect(Locator.attr('id', 'approval-where')).toHaveAttribute('data-tip', 'builder · claude-max · /work/app')
    }),
  )

  // QA 2026-12-11 codex-b row A: a Codex shell ask read only "codex wants to run shell" on a page that joined after it.
  it.effect('a CLI command ask shows its command inside the card, with or without the call row', () =>
    Effect.gen(function* () {
      const pendingApproval = {
        key: 'cli:item_1_2:abc',
        reason: "codex wants to run shell — $ /bin/bash -lc 'echo HI-T' · in /work/app",
        request: { tool: 'shell', agent: 'codex', cwd: '/work/app', digest: 'd-1' },
      }
      const late = yield* opened('rc-cli-late', { ...parked, pendingApproval, call: null })
      late.expect(Locator.attr('id', 'approval-title')).toHaveText('Run')
      late.expect(Locator.attr('id', 'approval-preview')).toHaveText("$/bin/bash -lc 'echo HI-T'")
      late.expect(Locator.attr('id', 'approval-reason')).toBeAbsent()
      const live = yield* opened('rc-cli-live', {
        ...parked,
        pendingApproval,
        call: { tool: 'Run', summary: "command /bin/bash -lc 'echo HI-T'", operation: 'shell', input: { command: "/bin/bash -lc 'echo HI-T'" } },
      })
      live.expect(Locator.attr('id', 'approval-preview')).toHaveText("$/bin/bash -lc 'echo HI-T'")
      live.expect(Locator.attr('id', 'approval-reason')).toBeAbsent()
    }),
  )

  it.effect('an answer on its way keeps both buttons waiting, and a failed run leaves its reason under another tab’s ids', () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-other', { ...parked, scope: 'rc-other', answering: true })
      s.expect(Locator.attr('id', 'approve--rc-other')).toHaveAttribute('aria-busy', 'true')
      s.expect(Locator.attr('id', 'approve')).toBeAbsent()
      s.subscription(
        'facts',
        RunControlMessage.Received({ facts: { ...parked, scope: 'rc-other', state: 'failed', reason: 'The model refused.', pendingApproval: null } }),
      )
      s.expect(Locator.attr('id', 'approval--rc-other')).toBeAbsent()
      s.expect(Locator.attr('id', 'run-reason--rc-other')).toHaveText('The model refused.')
    }),
  )

  it.effect('a failed run offers Retry next to its reason, and Retry reports itself (dogfood 2026-12-04 #5)', () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-failed', { ...parked, state: 'failed', reason: 'ModelError: the output did not match', pendingApproval: null })
      s.expect(Locator.attr('id', 'run-reason')).toHaveText('the output did not match')
      s.expect(Locator.attr('id', 'retry')).toHaveText('Retry')
      s.click(Locator.attr('id', 'retry')).emitted(RunControlEvents.Retry())
    }),
  )

  it.effect('a failed run says why in words, the way out under it, and keeps the raw error and the command for Details', () =>
    Effect.gen(function* () {
      // Owner 2026-12-11: the failure was a red wall with the error's tag and a whole `env -u … claude -p …` line in it.
      const command = 'env -u ANTHROPIC_API_KEY claude -p --input-format stream-json --verbose'
      const reason = `ExternalAgentFailure: no claude account can take a strict claude-code turn: claude-a (quota unknown: claude did not answer within 5s; run it by hand: ${command}) — Add a claude account (accounts.add), then retry.`
      const s = yield* opened('rc-cli', { ...parked, state: 'failed', reason, pendingApproval: null })
      s.expect(Locator.attr('id', 'run-reason')).toHaveText(
        'no claude account can take a strict claude-code turn: claude-a (quota unknown: claude did not answer within 5s)',
      )
      s.expect(Locator.attr('id', 'run-hint')).toHaveText('Add a claude account (accounts.add), then retry.')
      s.expect(Locator.attr('id', 'run-by-hand')).toHaveText(command)
      s.expect(Locator.attr('id', 'run-raw')).toHaveText(reason)
      s.expect(Locator.attr('id', 'retry')).toHaveText('Retry')
    }),
  )

  it.effect('a run that did not fail offers no Retry', () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-done', { ...parked, state: 'completed', pendingApproval: null })
      s.expect(Locator.attr('id', 'retry')).toBeAbsent()
    }),
  )
})

describe('a run in line for a slot', () => {
  it('a queued run shows the place it read, and a late read does not touch a run that started', () => {
    const place = { at: 2, of: 7, working: 1, limit: 1, first: false }
    const read = PartMessage.ReadQueued({ runId: 'run-1', reason: 'Waiting to start: 1 ahead, 1 of 1 slot taken', place })
    const reasonOf = (state: RunState, runId = 'run-1') => RunControlPart.update({ ...RunControlPart.init(runId), state }, read).model.reason
    assert.strictEqual(reasonOf('queued'), 'Waiting to start: 1 ahead, 1 of 1 slot taken')
    assert.deepStrictEqual(RunControlPart.update({ ...RunControlPart.init('run-1'), state: 'queued' }, read).model.place, place)
    assert.isNull(RunControlPart.update({ ...RunControlPart.init('run-1'), state: 'running' }, read).model.place)
    assert.strictEqual(reasonOf('running'), '')
    assert.strictEqual(reasonOf('queued', 'run-2'), '')
  })
})

describe('Retry runs the failed turn again through runs.retry', () => {
  const failedRun = { ...RunControlPart.init('run-1'), state: 'failed', reason: 'ModelError: boom' }

  it('Retry on a failed run asks once and waits; a run that did not fail asks nothing', () => {
    const asked = RunControlPart.update(failedRun, PartMessage.Retry())
    assert.strictEqual(asked.commands.length, 1)
    assert.isTrue(asked.model.answering)
    assert.strictEqual(RunControlPart.update(asked.model, PartMessage.Retry()).commands.length, 0)
    assert.strictEqual(RunControlPart.update({ ...failedRun, state: 'running' }, PartMessage.Retry()).commands.length, 0)
  })
})

describe('a lost approval race names the answer that won (M3 D6)', () => {
  it('Answered carries the winner, and a new approval clears the line', () => {
    const model = { ...RunControlPart.init('run-1'), state: 'waitingApproval', answering: true }
    const lost = RunControlPart.update(
      model,
      PartMessage.Answered({ approval: 'approval-1', state: 'completed', decided: { kind: 'approve', name: 'Alice', race: true } }),
    )
    assert.deepInclude(lost.model, { decided: { kind: 'approve', name: 'Alice', race: true }, pendingApproval: null, answering: false })
    const next = RunControlPart.update(
      lost.model,
      PartMessage.ReceivedRunEvent({
        event: {
          cursor: 2,
          runId: 'run-1',
          at: 2,
          event: { _tag: 'Lifecycle', state: 'waitingApproval', reason: null, pendingApproval: { key: 'approval-2', reason: 'again' } },
        },
      }),
    )
    assert.strictEqual(next.model.decided, null, 'the line lives until another approval waits')
  })

  it.effect('the card shows Already approved by Alice as a status line, with no answer buttons', () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-lost', {
        ...parked,
        state: 'completed',
        pendingApproval: null,
        decided: { kind: 'approve', name: 'Alice', race: true },
      })
      s.expect(Locator.attr('id', 'run-decided')).toHaveAttribute('role', 'status')
      s.expect(Locator.attr('id', 'run-decided')).toHaveText('Already approved by Alice')
      s.expect(Locator.attr('id', 'approve')).toBeAbsent()
      s.expect(Locator.attr('id', 'reject')).toBeAbsent()
    }),
  )

  it.effect('a rejected winner reads Already rejected by its name', () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-lost-reject', { ...parked, state: 'failed', pendingApproval: null, decided: { kind: 'reject', name: 'Bea', race: true } })
      s.expect(Locator.attr('id', 'run-decided')).toHaveText('Already rejected by Bea')
    }),
  )
})

describe('everyone watching reads who answered an approval (multiplayer M5)', () => {
  const answeredEvent = (state: RunState) =>
    PartMessage.ReceivedRunEvent({
      event: {
        cursor: 3,
        runId: 'run-1',
        at: 3,
        event: { _tag: 'Lifecycle', state, reason: null, pendingApproval: null, answered: { kind: 'approve', by: 'guest:inv_1:1' } },
      },
    })

  it('the lifecycle an answer causes names who answered, asks for the name, and outlives the turn ending', () => {
    const parkedRun = { ...RunControlPart.init('run-1'), state: 'waitingApproval', pendingApproval: { key: 'approval-1', reason: 'fs.write' } }
    const answered = RunControlPart.update(parkedRun, answeredEvent('running'))
    assert.deepStrictEqual(answered.model.decided, { kind: 'approve', name: 'guest:inv_1:1', race: false })
    assert.strictEqual(answered.commands.length, 1, 'one participants.resolve names the person behind the id')
    const named = RunControlPart.update(answered.model, PartMessage.NamedDecider({ by: 'guest:inv_1:1', name: 'Bea' }))
    assert.deepStrictEqual(named.model.decided, { kind: 'approve', name: 'Bea', race: false })
    const ended = RunControlPart.update(
      named.model,
      PartMessage.ReceivedRunEvent({
        event: { cursor: 4, runId: 'run-1', at: 4, event: { _tag: 'Lifecycle', state: 'completed', reason: null, pendingApproval: null } },
      }),
    )
    assert.deepStrictEqual(ended.model.decided, { kind: 'approve', name: 'Bea', race: false }, 'the receipt stays after the turn ends')
  })

  it('the person who answered keeps the receipt when their own answer lands after it', () => {
    const answering = { ...RunControlPart.init('run-1'), state: 'waitingApproval', answering: true, pendingApproval: { key: 'approval-1', reason: 'fs.write' } }
    const receipt = RunControlPart.update(answering, answeredEvent('running')).model
    const own = RunControlPart.update(receipt, PartMessage.Answered({ approval: 'approval-1', state: 'running', decided: null }))
    assert.deepStrictEqual(own.model.decided, { kind: 'approve', name: 'guest:inv_1:1', race: false })
  })

  it.effect('the card reads Approved by Bea for everyone who did not race', () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-receipt', { ...parked, state: 'completed', pendingApproval: null, decided: { kind: 'approve', name: 'Bea', race: false } })
      s.expect(Locator.attr('id', 'run-decided')).toHaveAttribute('role', 'status')
      s.expect(Locator.attr('id', 'run-decided')).toHaveText('Approved by Bea')
    }),
  )
})

describe('an approval binds to the request the card showed (multiplayer M6)', () => {
  const request = { tool: 'shell.run', agent: 'builder', cwd: '/work/app', digest: 'd-1' }
  const waiting = { ...RunControlPart.init('run-1'), state: 'waitingApproval', pendingApproval: { key: 'approval-1', reason: 'shell.run', request } }

  it('Approve carries the digest of the request on the card; Reject binds nothing', () => {
    const approve = RunControlPart.update(waiting, PartMessage.Approve())
    assert.deepStrictEqual(
      approve.commands.map(command => (command._tag === 'Interrupt' ? command.name : command.args)),
      [{ runId: 'run-1', approval: 'approval-1', approve: true, request: 'd-1', remember: false, reason: '' }],
    )
    const forThread = RunControlPart.update(waiting, PartMessage.ApproveForThread())
    assert.deepStrictEqual(
      forThread.commands.map(command => (command._tag === 'Interrupt' ? command.name : command.args)),
      [{ runId: 'run-1', approval: 'approval-1', approve: true, request: 'd-1', remember: true, reason: '' }],
      'Allow for this thread approves the same request and remembers it (D49)',
    )
    const reject = RunControlPart.update(waiting, PartMessage.Reject({ reason: '' }))
    assert.deepStrictEqual(
      reject.commands.map(command => (command._tag === 'Interrupt' ? command.name : command.args)),
      [{ runId: 'run-1', approval: 'approval-1', approve: false, request: null, remember: false, reason: '' }],
    )
    // The words typed under the answers go with the rejection, for the agent to read (Orca's deny with a reason).
    const said = RunControlPart.update(waiting, PartMessage.Reject({ reason: 'Use the staging bucket' }))
    assert.deepStrictEqual(
      said.commands.map(command => (command._tag === 'Interrupt' ? command.name : command.args)),
      [{ runId: 'run-1', approval: 'approval-1', approve: false, request: null, remember: false, reason: 'Use the staging bucket' }],
    )
  })

  it('a refused approval of a changed request says so and keeps the card answerable', () => {
    const asked = RunControlPart.update(waiting, PartMessage.Approve()).model
    const refused = RunControlPart.update(asked, PartMessage.Failed({ message: 'Changed, review again', tag: 'ApprovalChanged' }))
    assert.deepInclude(refused.model, { answering: false, error: 'Changed, review again', errorTag: 'ApprovalChanged' })
  })

  it.effect('the card names the agent and the working directory above the answers', () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-where', { ...parked, pendingApproval: { key: 'approval-1', reason: 'shell.run', request } })
      s.expect(Locator.attr('id', 'approval-where')).toHaveText('builder · /work/app')
    }),
  )

  it.effect('the card of a thread on another machine names that machine first', () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-machine', { ...parked, threadId: 'server:studio/t1', pendingApproval: { key: 'approval-1', reason: 'shell.run', request } })
      s.expect(Locator.attr('id', 'approval-where')).toHaveText('studio · builder · /work/app')
      s.expect(Locator.attr('id', 'approval-where')).toHaveAttribute('data-tip', 'studio · builder · /work/app')
    }),
  )

  // The call's main target (its command, its file), from the tool's declared view, where a decider looks first; a
  // person who cannot approve reads none of it, like the arguments (D22, D24).
  it.effect('the card names the call’s main target for a decider, and never for anyone else', () =>
    Effect.gen(function* () {
      const withTarget = {
        ...parked,
        call: { tool: 'Shell', summary: '{"command":"make deploy"}', target: 'make deploy' },
        pendingApproval: { key: 'approval-1', reason: 'shell.run', request },
      }
      const decider = yield* opened('rc-target', withTarget)
      decider.expect(Locator.attr('id', 'approval-target')).toHaveText('make deploy')
      const viewer = yield* opened('rc-target-viewer', { ...withTarget, mayDecide: false })
      viewer.expect(Locator.attr('id', 'approval-target')).toBeAbsent()
      viewer.expect(Locator.attr('id', 'approval-where')).toHaveText('builder · /work/app')
    }),
  )
})

/**
 * A run waiting on a question the agent asked is not a call to approve: the plugin that parks it declares the answers
 * (`ApprovalView`), and the card draws those in place of Reject · Allow for this thread · Allow once.
 */
describe('a wait whose tool declares its answers draws them instead of the approval buttons', () => {
  const asked: RunControlFacts = {
    ...parked,
    pendingApproval: {
      key: 'approval:cli-question:1',
      reason: 'codex asks: Which style should the docs use?',
      request: { tool: 'question', agent: 'codex', cwd: '/work', digest: 'd-q' },
      live: true,
    },
    call: null,
    runId: 'run-1',
    threadId: 'thread-1',
  }

  /** Answer opens the thread's questions, Skip lets the run go on: the codex plugin's view of its question tool. */
  const askedView: ApprovalView = {
    _tag: 'ApprovalView',
    plugin: 'codex',
    id: 'codex.approval.asked',
    tool: 'question',
    decide: false,
    question: true,
    actions: [
      {
        label: 'Answer',
        command: 'page.panel.open',
        input: { kind: 'questions.questions', params: { thread: '$threadId' } },
        primary: true,
        formLabel: 'See all questions',
      },
      { label: 'Skip', command: 'runs.approve', input: { runId: '$runId' }, quiet: true, hint: 'The agent continues without an answer' },
    ],
  }
  const answerPressed = RunControlEvents.Declared({ command: 'page.panel.open', input: { kind: 'questions.questions', params: { thread: 'thread-1' } } })
  const skipPressed = RunControlEvents.Declared({ command: 'runs.approve', input: { runId: 'run-1' } })

  it.effect('the question is the title, Answer then Skip replace the three answers, and each press reports what it runs', () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-question', asked, [askedView])
      s.expect(Locator.attr('id', 'approval-title')).toHaveText('Which style should the docs use?')
      s.expect(Locator.attr('id', 'approval-reason')).toBeAbsent()
      s.expect(Locator.attr('id', 'approve')).toBeAbsent()
      s.expect(Locator.attr('id', 'approve-thread')).toBeAbsent()
      s.expect(Locator.attr('id', 'reject')).toBeAbsent()
      s.expect(Locator.attr('id', 'approval-actions')).toHaveText('AnswerSkip')
      // Skip says what happens next.
      s.expect(Locator.attr('id', 'approval-declared-1')).toHaveAttribute('data-tip', 'The agent continues without an answer')
      s.click(Locator.attr('id', 'approval-declared-0')).emitted(answerPressed)
      s.click(Locator.attr('id', 'approval-declared-1')).emitted(skipPressed)
      // ⌘/Ctrl+Enter presses the primary answer, never an approval nobody offered.
      s.keydown(Locator.attr('id', 'approval'), 'Enter', { meta: true }).emitted(answerPressed)
    }),
  )

  const question = {
    id: 'q-1',
    text: 'Which style should the docs use?',
    asker: 'codex',
    options: [
      { label: 'Concise', description: 'short pages', recommended: true },
      { label: 'Detailed', description: '' },
    ],
    multiSelect: false,
    allowCustom: false,
  }

  it.effect('a question wait shows the question and its numbered choices, and one choice answers it in place', () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-question-form', { ...asked, asksQuestion: true, question }, [askedView])
      // The owner's picture of 2026-12-24: the question on the amber card, numbered choices, then one quiet row.
      s.expect(Locator.attr('id', 'approval-title')).toHaveText('Which style should the docs use?')
      s.expect(Locator.attr('id', 'approval')).toHaveAttribute('data-waiting-on', 'answer')
      s.expect(Locator.attr('id', 'approval')).toHaveAttribute('class', askCard.card)
      s.expect(Locator.attr('id', 'approval-asking')).toBeAbsent()
      s.expect(Locator.attr('id', 'approval-where')).toBeAbsent()
      s.expect(Locator.attr('id', 'approval-choices')).toHaveText('1Concise · recommendedshort pages2Detailed')
      s.expect(Locator.attr('id', 'approval-choice-0')).toHaveAttribute('aria-keyshortcuts', '1')
      s.expect(Locator.attr('id', 'approval-choice-0')).toHaveAttribute('data-answers', 'true')
      s.expect(Locator.attr('id', 'approval-typed')).toBeAbsent()
      s.expect(Locator.attr('id', 'approval-how')).toBeAbsent()
      s.expect(Locator.attr('id', 'approval-send')).toBeAbsent()
      s.expect(Locator.attr('id', 'approval-actions')).toBeAbsent()
      s.expect(Locator.attr('id', 'approval-declared-0')).toHaveText('See all questions')
      s.expect(Locator.attr('id', 'approval-declared-1')).toHaveText('Skip')
      s.expect(Locator.attr('id', 'approval-declared-1')).toHaveAttribute('aria-describedby', 'approval-hint-1')
      s.expect(Locator.attr('id', 'approval-hint-1')).toHaveText('The agent continues without an answer')
      s.click(Locator.attr('id', 'approval-declared-0')).emitted(answerPressed)
      // One click answers: the choice stays pressed, the others stop answering, and the card says what it sent.
      s.click(Locator.attr('id', 'approval-choice-0')).emitted(RunControlEvents.AnsweredQuestion({ selected: ['Concise'], custom: '' }))
      s.expect(Locator.attr('id', 'approval-choice-0')).toHaveAttribute('aria-pressed', 'true')
      s.expect(Locator.attr('id', 'approval-choice-1')).toHaveAttribute('aria-pressed', 'false')
      s.expect(Locator.attr('id', 'approval-choice-1')).toHaveAttribute('disabled', '')
      // Once answered, the quiet row says so where Skip was: nothing is left to skip.
      s.expect(Locator.attr('id', 'approval-asking')).toHaveText('Answered · Concise')
      s.expect(Locator.attr('id', 'approval-declared-1')).toBeAbsent()
      s.expect(Locator.attr('id', 'approval-declared-0')).toHaveText('See all questions')
    }),
  )

  it.effect("a question that takes several choices answers them with Send; its own words are the composer's, never a field in the card", () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-question-send', { ...asked, asksQuestion: true, question: { ...question, multiSelect: true, allowCustom: true } }, [
        askedView,
      ])
      // Send keeps its seat under the toggles and wakes once a choice is picked.
      s.expect(Locator.attr('id', 'approval-send')).toBeDisabled()
      // Council round 9 (codex-ask18): one text input while a question waits, the composer; the card has no field.
      s.expect(Locator.attr('id', 'approval-typed')).toBeAbsent()
      s.click(Locator.attr('id', 'approval-choice-1'))
      s.expect(Locator.attr('id', 'approval-choice-1')).toHaveAttribute('aria-pressed', 'true')
      s.expect(Locator.attr('id', 'approval-send')).toBeDisabled(false)
      s.expect(Locator.attr('id', 'approval-send')).toHaveAttribute('class', buttonClasses.secondarySm)
      s.expect(Locator.attr('id', 'approval-how')).toHaveText('Pick any, then')
      s.expect(Locator.attr('id', 'approval-declared-0')).toHaveText('See all questions')
      s.click(Locator.attr('id', 'approval-send')).emitted(RunControlEvents.AnsweredQuestion({ selected: ['Detailed'], custom: '' }))
    }),
  )

  it.effect('while a file of the answer is on its way, neither a choice nor the composer’s words send it', () =>
    Effect.gen(function* () {
      const facts = { ...asked, asksQuestion: true, question: { ...question, allowCustom: true }, answerWaits: 'Files are still uploading.' }
      const s = yield* opened('rc-question-held', facts, [askedView])
      s.expect(Locator.attr('id', 'approval-choice-0')).toBeDisabled()
      s.subscription('answer', RunControlMessage.ComposerAnswered({ custom: 'with examples', sent: 1, typing: false }))
      s.expect(Locator.attr('id', 'approval-asking')).toBeAbsent()
    }),
  )

  // Council round 9 (codex-ask18): a send under the composer's Answering chip answers with the card's picks and its words.
  it.effect("the composer's answer answers the question with the card's picks", () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-question-composer', { ...asked, asksQuestion: true, question: { ...question, multiSelect: true, allowCustom: true } }, [
        askedView,
      ])
      s.click(Locator.attr('id', 'approval-choice-1'))
      s.subscription('answer', RunControlMessage.ComposerAnswered({ custom: 'with examples', sent: 1, typing: false })).emitted(
        RunControlEvents.AnsweredQuestion({ selected: ['Detailed'], custom: 'with examples' }),
      )
      s.expect(Locator.attr('id', 'approval-asking')).toHaveText('Answered · Detailed, with examples')
    }),
  )

  // Council rounds 11 and 12 (codex-ask20/22): one text input decides; while the composer's field holds words only the
  // one-press choices step back (the composer says why), Skip and See all questions keep their full weight.
  it.effect("only the choices step back while the composer's field holds an answer", () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-question-typing', { ...asked, asksQuestion: true, question: { ...question, allowCustom: true } }, [askedView])
      s.expect(Locator.attr('data-behind', 'true')).toBeAbsent()
      s.subscription('answer', RunControlMessage.ComposerAnswered({ custom: '', sent: 0, typing: true }))
      s.expect(Locator.attr('id', 'approval-choice-0')).toHaveAttribute('data-behind', 'true')
      s.expect(Locator.attr('id', 'approval-choice-1')).toHaveAttribute('data-behind', 'true')
      s.expect(Locator.attr('id', 'approval-choices')).toHaveAttribute('data-behind', false)
      s.expect(Locator.attr('id', 'approval-declared-0')).toHaveAttribute('data-behind', false)
      s.expect(Locator.attr('id', 'approval-declared-1')).toHaveAttribute('data-behind', false)
      s.expect(Locator.attr('id', 'approval-typed-note')).toBeAbsent()
      s.subscription('answer', RunControlMessage.ComposerAnswered({ custom: '', sent: 0, typing: false }))
      s.expect(Locator.attr('data-behind', 'true')).toBeAbsent()
    }),
  )

  it.effect('a number key presses the choice in that place, once, and one past the last does nothing', () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-question-keys', { ...asked, asksQuestion: true, question }, [askedView])
      s.mounted(AskNumbers, 5).expect(Locator.attr('id', 'approval-asking')).toBeAbsent()
      s.mounted(AskNumbers, 1).emitted(RunControlEvents.AnsweredQuestion({ selected: ['Detailed'], custom: '' }))
      s.expect(Locator.attr('id', 'approval-asking')).toHaveText('Answered · Detailed')
    }),
  )

  it.effect('a question wait whose question is not read yet keeps its sentence and its declared answers', () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-question-unread', { ...asked, asksQuestion: true, question: null }, [askedView])
      s.expect(Locator.attr('id', 'approval-title')).toHaveText('Which style should the docs use?')
      s.expect(Locator.attr('id', 'approval-choices')).toBeAbsent()
      s.expect(Locator.attr('id', 'approval-actions')).toHaveText('AnswerSkip')
    }),
  )

  it('the card answers the question it read once, through questions.answer, and forgets it when the wait ends', () => {
    const waiting = { ...RunControlPart.init('run-1'), state: 'waitingApproval', pendingApproval: asked.pendingApproval }
    assert.strictEqual(RunControlPart.update(waiting, PartMessage.AnswerQuestion({ selected: ['Concise'], custom: '', threadId: 't1' })).commands.length, 0)
    const read = RunControlPart.update(waiting, PartMessage.ReadQuestion({ approval: 'approval:cli-question:1', question })).model
    assert.deepStrictEqual(read.question, question)
    const sent = RunControlPart.update(read, PartMessage.AnswerQuestion({ selected: ['Concise'], custom: '', threadId: 't1' }))
    assert.strictEqual(sent.commands.length, 1)
    assert.isTrue(sent.model.answering)
    assert.strictEqual(RunControlPart.update(sent.model, PartMessage.AnswerQuestion({ selected: ['Concise'], custom: '', threadId: 't1' })).commands.length, 0)
    assert.isNull(
      RunControlPart.update({ ...read, pendingApproval: null }, PartMessage.ReadQuestion({ approval: 'approval:cli-question:1', question })).model.question,
    )
  })

  it('a read that lands after its wait moved on is dropped, so the next wait never shows the last question', () => {
    const next = {
      ...RunControlPart.init('run-1'),
      state: 'waitingApproval',
      pendingApproval: { key: 'approval:cli-question:2', reason: 'codex asks: Which style should the docs use?' },
    }
    assert.isNull(RunControlPart.update(next, PartMessage.ReadQuestion({ approval: 'approval:cli-question:1', question })).model.question)
    assert.deepStrictEqual(RunControlPart.update(next, PartMessage.ReadQuestion({ approval: 'approval:cli-question:2', question })).model.question, question)
  })

  const questionView: ApprovalView = {
    _tag: 'ApprovalView',
    plugin: 'codex',
    id: 'codex.approval.question',
    tool: 'question',
    decide: false,
    question: true,
    actions: [{ label: 'Skip', command: 'runs.approve', input: { runId: '$runId' } }],
  }

  // Council round 4 (codex-ask12): after a one-click answer the header, the composer, the tab and the context column kept
  // asking until the run's driver heard the answer.
  it('a question this page answered stops waiting on the person at once, while the run still rests on it', () => {
    pageApprovalViews.provide({ views: () => [questionView], subscribe: () => () => undefined })
    onTestFinished(() => pageApprovalViews.provide({ views: () => [], subscribe: () => () => undefined }))
    const waiting = { ...RunControlPart.init('run-1'), state: 'waitingApproval', pendingApproval: asked.pendingApproval, question }
    assert.isTrue(RunControlPart.waitsOnAnswer(waiting))
    const sent = RunControlPart.update(waiting, PartMessage.AnswerQuestion({ selected: ['Concise'], custom: '', threadId: 't1' }))
    assert.isTrue(RunControlPart.waitsOnAnswer(sent.model), 'still waiting while the answer is on its way')
    const answered = RunControlPart.update(sent.model, PartMessage.AnsweredQuestion({ approval: 'approval:cli-question:1', answer: 'Concise' })).model
    assert.isFalse(RunControlPart.waitsOnAnswer(answered))
    assert.isFalse(answered.answering)
    // The next question wait on the same run asks again.
    assert.isTrue(
      RunControlPart.waitsOnAnswer({
        ...answered,
        pendingApproval: {
          key: 'approval:cli-question:2',
          reason: 'codex asks: Ship it?',
          request: { tool: 'question', agent: 'codex', cwd: null, digest: 'd-2' },
        },
      }),
    )
  })

  // Codex-ask12: the receipt a question wait left read "Approved by question".
  it('a question wait the question settled reads Answered; one a person approved reads Skipped by them', () => {
    pageApprovalViews.provide({ views: () => [questionView], subscribe: () => () => undefined })
    onTestFinished(() => pageApprovalViews.provide({ views: () => [], subscribe: () => () => undefined }))
    const waiting = {
      ...RunControlPart.init('run-1'),
      state: 'waitingApproval',
      pendingApproval: asked.pendingApproval,
      questionReadFor: 'approval:cli-question:1',
      question,
    }
    const moved = (by: string) =>
      RunControlPart.update(
        waiting,
        PartMessage.ReceivedRunEvent({
          event: {
            cursor: 3,
            runId: 'run-1',
            at: 3,
            event: { _tag: 'Lifecycle', state: 'running', reason: null, pendingApproval: null, answered: { kind: 'approve', by } },
          },
        }),
      )
    const answered = moved('question')
    assert.deepStrictEqual(answered.model.decided, { kind: 'answer', name: '', race: false, question: question.text, asker: question.asker, answer: '', at: 3 })
    assert.strictEqual(answered.commands.length, 0, 'no person to name')
    const skipped = moved('bea')
    assert.deepStrictEqual(skipped.model.decided, { kind: 'skip', name: 'bea', race: false, question: question.text, asker: question.asker, answer: '', at: 3 })
    assert.strictEqual(skipped.commands[0]?.name, 'NameDecider')
  })

  it.effect('a batch waiting question names how many wait and offers Skip all; a single question keeps its Skip', () =>
    Effect.gen(function* () {
      const skipOnly: ApprovalView = {
        _tag: 'ApprovalView',
        plugin: 'codex',
        id: 'codex.approval.question.skip',
        tool: 'question',
        decide: false,
        question: true,
        actions: [{ label: 'Skip', command: 'runs.approve', input: { runId: '$runId' }, quiet: true, hint: 'The agent continues without an answer' }],
      }
      const batchQuestion = { ...question, id: 'q-batch', text: '3 questions', options: [], batch: { total: 3 } }
      const batch = yield* opened('rc-question-batch', { ...asked, asksQuestion: true, question: batchQuestion }, [skipOnly])
      batch
        .expect(Locator.attr('id', 'approval-title'))
        .toHaveText('3 questions')
        .expect(Locator.attr('id', 'approval-choices'))
        .toBeAbsent()
        .expect(Locator.attr('id', 'approval-declared-0'))
        .toHaveText('Skip all')
        .click(Locator.attr('id', 'approval-declared-0'))
        .emitted(skipPressed)
      const single = yield* opened('rc-question-single', { ...asked, asksQuestion: true, question }, [skipOnly])
      single
        .expect(Locator.attr('id', 'approval-title'))
        .toHaveText('Which style should the docs use?')
        .expect(Locator.attr('id', 'approval-declared-0'))
        .toHaveText('Skip')
    }),
  )

  it.effect('readWaitingQuestion passes a batch count through as “N questions” and keeps a single question as it is', () =>
    Effect.gen(function* () {
      const invoke =
        (questions: ReadonlyArray<Schema.Json>): KernelClient['Service']['invokeById'] =>
        operation =>
          Effect.succeed<Schema.Json>(operation === 'runs.get' ? { threadId: 'thread-1' } : questions)
      const batch = yield* readWaitingQuestion({
        invokeById: invoke([
          { id: 'q-1', question: 'Which database?', options: [{ label: 'SQLite' }], multiSelect: false, allowCustom: true, batch: { total: 3 } },
        ]),
        runId: 'run-1',
        reason: 'Which database?',
        agent: 'codex',
      })
      assert.deepStrictEqual(batch, {
        id: 'q-1',
        text: '3 questions',
        asker: 'codex',
        options: [],
        multiSelect: false,
        allowCustom: false,
        batch: { total: 3 },
      })
      const single = yield* readWaitingQuestion({
        invokeById: invoke([{ id: 'q-2', question: 'codex asks: Which style?', options: [{ label: 'Concise' }], multiSelect: false, allowCustom: true }]),
        runId: 'run-1',
        reason: 'codex asks: Which style?',
        agent: 'codex',
      })
      assert.deepStrictEqual(single, {
        id: 'q-2',
        text: 'Which style?',
        asker: 'codex',
        options: [{ label: 'Concise', description: '', recommended: false }],
        multiSelect: false,
        allowCustom: true,
      })
    }),
  )

  // Council round 5 (codex-ask13): the lone "Answered" lost what was asked and what was said.
  it('a question this page answered keeps its record: You, the answer and when', () => {
    pageApprovalViews.provide({ views: () => [questionView], subscribe: () => () => undefined })
    onTestFinished(() => pageApprovalViews.provide({ views: () => [], subscribe: () => () => undefined }))
    const waiting = { ...RunControlPart.init('run-1'), state: 'waitingApproval', pendingApproval: asked.pendingApproval, question }
    const sent = RunControlPart.update(waiting, PartMessage.AnswerQuestion({ selected: ['Concise'], custom: '', threadId: 't1' })).model
    const answered = RunControlPart.update(sent, PartMessage.AnsweredQuestion({ approval: 'approval:cli-question:1', answer: 'Concise' })).model
    const moved = RunControlPart.update(
      answered,
      PartMessage.ReceivedRunEvent({
        event: {
          cursor: 3,
          runId: 'run-1',
          at: 1_000,
          event: { _tag: 'Lifecycle', state: 'running', reason: null, pendingApproval: null, answered: { kind: 'approve', by: 'question' } },
        },
      }),
    )
    assert.deepStrictEqual(moved.model.decided, {
      kind: 'answer',
      name: 'You',
      race: false,
      question: question.text,
      asker: question.asker,
      answer: 'Concise',
      at: 1_000,
    })
    // The run can hear the answer before `questions.answer` returns here: the record is still this page's.
    const early = RunControlPart.update(
      sent,
      PartMessage.ReceivedRunEvent({
        event: {
          cursor: 3,
          runId: 'run-1',
          at: 1_000,
          event: { _tag: 'Lifecycle', state: 'running', reason: null, pendingApproval: null, answered: { kind: 'approve', by: 'question' } },
        },
      }),
    )
    assert.deepStrictEqual(early.model.decided, {
      kind: 'answer',
      name: 'You',
      race: false,
      question: question.text,
      asker: question.asker,
      answer: 'Concise',
      at: 1_000,
    })
  })

  it.effect('the record of an answered question names who asked it, muted, then You answered · Concise · now', () =>
    Effect.gen(function* () {
      const decided = {
        kind: 'answer',
        name: 'You',
        race: false,
        question: 'Which style should the docs use?',
        asker: 'codex',
        answer: 'Concise',
        at: Number.MAX_SAFE_INTEGER,
      } as const
      const s = yield* opened('rc-question-receipt', { ...parked, pendingApproval: null, call: null, decided })
      s.expect(Locator.attr('id', 'run-decided')).toHaveAttribute('data-decided', 'answer')
      s.expect(Locator.attr('data-part', 'asked')).toHaveText('codex asked: Which style should the docs use?')
      s.expect(Locator.attr('data-part', 'who')).toHaveText('You answered')
      s.expect(Locator.attr('data-part', 'answer')).toHaveText('Concise')
      s.expect(Locator.attr('data-part', 'age')).toHaveText('now')
      // Council round 10 (codex-ask20): the result glyph on the "You answered · now" line, the answer whole below it.
      s.expect(Locator.attr('data-part', 'decision')).toHaveText('You answered·now')
      s.expect(Locator.inside(Locator.attr('id', 'run-decided'), Locator.attr('data-part', 'glyph'))).toExist()
      s.expect(Locator.attr('id', 'run-decided')).toHaveText('codex asked: Which style should the docs use?You answered·nowConcise')
    }),
  )

  it.effect('a question answered elsewhere reads Answered with its question and no answer', () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-question-elsewhere', {
        ...parked,
        pendingApproval: null,
        call: null,
        decided: { kind: 'answer', name: '', race: false, question: 'Which style?', answer: '', at: Number.MAX_SAFE_INTEGER },
      })
      s.expect(Locator.attr('data-part', 'who')).toHaveText('Answered')
      s.expect(Locator.attr('data-part', 'asked')).toHaveText('Which style?')
      s.expect(Locator.attr('data-part', 'answer')).toBeAbsent()
    }),
  )

  it('the record ages the way the sidebar does: now, then 4m', () => {
    assert.strictEqual(compactAge(1_000, 1_000), 'now')
    assert.strictEqual(compactAge(0, 4 * 60_000), '4m')
  })

  it('a new question wait reads the question of its own run and wait', () => {
    pageApprovalViews.provide({ views: () => [questionView], subscribe: () => () => undefined })
    onTestFinished(() => pageApprovalViews.provide({ views: () => [], subscribe: () => () => undefined }))
    const parkedOn = RunControlPart.update(
      { ...RunControlPart.init('run-1'), state: 'running' },
      PartMessage.ReceivedRunEvent({
        event: {
          cursor: 2,
          runId: 'run-1',
          at: 2,
          event: { _tag: 'Lifecycle', state: 'waitingApproval', reason: null, pendingApproval: asked.pendingApproval },
        },
      }),
    )
    const [read] = parkedOn.commands
    assert.strictEqual(read?.name, 'ReadWaitingQuestion')
    assert.deepInclude(read?._tag === 'Interrupt' ? undefined : read?.args, { runId: 'run-1', approval: 'approval:cli-question:1' })
  })

  it('a question wait that arrives before the approval views load reads its question once the views load (codex-ask10 #1)', () => {
    onTestFinished(() => pageApprovalViews.provide({ views: () => [], subscribe: () => () => undefined }))
    pageApprovalViews.provide({ views: () => [], subscribe: () => () => undefined })
    const parkedOn = RunControlPart.update(
      { ...RunControlPart.init('run-1'), state: 'running' },
      PartMessage.ReceivedRunEvent({
        event: {
          cursor: 2,
          runId: 'run-1',
          at: 2,
          event: { _tag: 'Lifecycle', state: 'waitingApproval', reason: null, pendingApproval: asked.pendingApproval },
        },
      }),
    )
    assert.strictEqual(parkedOn.commands.length, 0)
    pageApprovalViews.provide({ views: () => [questionView], subscribe: () => () => undefined })
    const loaded = RunControlPart.update(parkedOn.model, PartMessage.ApprovalViewsChanged())
    const [read] = loaded.commands
    assert.strictEqual(read?.name, 'ReadWaitingQuestion')
    assert.deepInclude(read?._tag === 'Interrupt' ? undefined : read?.args, { runId: 'run-1', approval: 'approval:cli-question:1' })
    // The views changing again while the read is on its way asks nothing more.
    assert.strictEqual(RunControlPart.update(loaded.model, PartMessage.ApprovalViewsChanged()).commands.length, 0)
    assert.deepStrictEqual(
      RunControlPart.update(loaded.model, PartMessage.ReadQuestion({ approval: 'approval:cli-question:1', question })).model.question,
      question,
    )
  })

  it.effect('the run control hears the approval views change while a run is watched', () =>
    Effect.gen(function* () {
      const listeners = new Set<() => void>()
      onTestFinished(() => pageApprovalViews.provide({ views: () => [], subscribe: () => () => undefined }))
      pageApprovalViews.provide({
        views: () => [],
        subscribe: listener => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      })
      const waiting = { ...RunControlPart.init('run-1'), state: 'waitingApproval', pendingApproval: asked.pendingApproval }
      assert.strictEqual(RunControlPart.subscriptions(waiting, message => message)[1]?.name, 'approval-views')
      // The first element says the views may already be there; a plugin's views loading after it says so again.
      const heard = yield* RunControlPart.approvalViewChanges.pipe(
        Stream.tap(() =>
          Effect.sync(() => {
            for (const listener of listeners) listener()
          }),
        ),
        Stream.take(2),
        Stream.runCollect,
      )
      assert.deepStrictEqual(
        heard.map(message => message._tag),
        ['ApprovalViewsChanged', 'ApprovalViewsChanged'],
      )
    }),
  )

  it.effect('a tool nobody declares keeps the approval buttons', () =>
    Effect.gen(function* () {
      const s = yield* opened('rc-undeclared', asked)
      s.expect(Locator.attr('id', 'approve')).toHaveText('Allow once')
      s.expect(Locator.attr('id', 'approval-declared-0')).toBeAbsent()
    }),
  )

  it('an operation answer is sent once and waits; a page answer opens without waiting; neither runs without a wait', () => {
    const waiting = { ...RunControlPart.init('run-1'), state: 'waitingApproval', pendingApproval: asked.pendingApproval }
    const skip = RunControlPart.update(waiting, PartMessage.RanDeclared({ command: 'runs.approve', input: { runId: 'run-1' } }))
    assert.strictEqual(skip.commands.length, 1)
    assert.isTrue(skip.model.answering)
    assert.strictEqual(RunControlPart.update(skip.model, PartMessage.RanDeclared({ command: 'runs.approve', input: { runId: 'run-1' } })).commands.length, 0)
    const answer = RunControlPart.update(waiting, PartMessage.RanDeclared({ command: 'page.panel.open', input: { kind: 'questions.questions' } }))
    assert.strictEqual(answer.commands.length, 1)
    assert.isFalse(answer.model.answering)
    const idle = { ...waiting, pendingApproval: null }
    assert.strictEqual(RunControlPart.update(idle, PartMessage.RanDeclared({ command: 'runs.approve', input: {} })).commands.length, 0)
  })
})
