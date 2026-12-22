import { assert, describe, it } from '@effect/vitest'
import { PermissionAnswers } from '@notrecode/agent-runtime-contracts/protocol'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { type ApprovalMode } from '@notrecode/runtime-contracts/approvals'
import { Effect, Option, Ref } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { claudeCodeProtocol } from '../src/index.ts'
import { type PermissionRequest, runExternalProcess } from '../src/process.ts'
import { live, scratch, spawns } from './harness.ts'

/**
 * A permission ask nobody puts to a person. Claude Code still sends one for a command its own parser cannot analyse (a
 * zsh `${(f)VAR}` expansion, a `rm` holding a variable) even in a full-access turn, and the answer used to be a flat
 * "denied, the person declined it": nobody was asked, so those words were false. A full-access thread now lets the call
 * run unasked; every other mode, and a turn that read no mode, refuses it and names who was not asked and the setting
 * that changes it.
 */
describe('the answer to a permission ask nobody is asked about', () => {
  it('allows it on a full-access thread, and refuses it with an honest reason everywhere else', () => {
    assert.deepStrictEqual(PermissionAnswers.unasked('full-access'), { behavior: 'allow' })
    // `full-auto` is the mode's older name and means the same.
    assert.deepStrictEqual(PermissionAnswers.unasked('full-auto'), { behavior: 'allow' })
    for (const mode of ['ask', 'auto-edit', null] satisfies ReadonlyArray<ApprovalMode | null>) {
      const refused = PermissionAnswers.unasked(mode)
      assert.strictEqual(refused.behavior, 'deny', `${String(mode)} refuses`)
      assert.include(refused.behavior === 'deny' ? refused.message : '', 'Nobody was asked about this call')
      assert.include(refused.behavior === 'deny' ? refused.message : '', "Set this thread's approval mode to full access")
      // Never a person's refusal: no person saw the call.
      assert.notInclude(refused.behavior === 'deny' ? refused.message : '', 'declined')
    }
    const unread = PermissionAnswers.nobodyAsked(null)
    assert.include(unread, 'the approvals plugin is not loaded', 'an unknown mode says why nothing could ask')
    assert.include(PermissionAnswers.nobodyAsked('ask'), "this thread's approval mode is ask")
  })

  it('renders the answer on Claude Code’s stdin: allow with the input it asked about, deny with the reason it carries', () => {
    const prompt = claudeCodeProtocol.permissionPrompt
    const asked = Option.getOrThrow(
      prompt?.request(
        JSON.stringify({
          type: 'control_request',
          request_id: 'req-1',
          request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'toolu-1', input: { command: 'rm ${(f)plan}' } },
        }),
      ) ?? Option.none(),
    )
    const allowed = JSON.parse(prompt?.answer(asked, PermissionAnswers.unasked('full-access')) ?? 'null').response.response
    assert.deepStrictEqual(allowed, { behavior: 'allow', updatedInput: { command: 'rm ${(f)plan}' } })
    // A person's refusal keeps its own words.
    const refused = JSON.parse(prompt?.answer(asked, { behavior: 'deny', message: PermissionAnswers.declinedByPerson }) ?? 'null').response.response
    assert.deepStrictEqual(refused, { behavior: 'deny', message: 'The person declined this call in notrecode.' })
  })

  describe('on a turn that reads the approval mode', () => {
    /** One fake Claude Code turn: it asks before a Write and turns the answer it was sent into text the test reads. */
    const turn = (
      options: {
        readonly approvalMode: ApprovalMode | null
        readonly askPermission?: ((request: PermissionRequest) => Effect.Effect<boolean>) | undefined
      },
      read: (text: string) => void,
    ) =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const dirs = yield* scratch
        const seen = yield* Ref.make<ReadonlyArray<ExternalEvent>>([])
        const ran = yield* runExternalProcess(spawner, {
          binary: process.execPath,
          extraArgs: [dirs.fakeCli],
          cwd: dirs.workspace,
          environment: {},
          protocol: claudeCodeProtocol,
          prompt: 'write hello',
          sessionId: null,
          model: null,
          exportDir: null,
          approvalMode: options.approvalMode,
          askPermission: options.askPermission,
          // The questions plugin is loaded on this turn, so the CLI's stdin stays open on a full-access thread too: that
          // is how a `can_use_tool` ask reaches a turn whose approval card asks nobody.
          askQuestion: () => Effect.succeed([]),
          register: () => {},
          unregister: () => {},
          onEvents: events => Ref.update(seen, all => [...all, ...events]),
        })
        assert.strictEqual(ran.exitCode, 0, `the CLI exited ${ran.exitCode}: ${ran.stderr}`)
        read((yield* Ref.get(seen)).flatMap(event => (event._tag === 'Text' ? [event.text] : [])).join('\n'))
      })

    live(
      'answers a full-access thread’s ask with allow, in the mode that bypasses its own checks',
      () =>
        turn({ approvalMode: 'full-access' }, text => {
          assert.include(text, 'permission:allow mode:bypassPermissions')
          assert.notInclude(text, 'reason:')
        }),
      spawns(1),
    )

    live(
      'refuses a thread that is not full access, saying nobody was asked rather than claiming a person declined',
      () =>
        turn({ approvalMode: 'ask' }, text => {
          assert.include(text, "permission:deny mode:dontAsk reason:Nobody was asked about this call: this thread's approval mode is ask")
          assert.include(text, "Set this thread's approval mode to full access")
          assert.notInclude(text, 'declined')
        }),
      spawns(2),
    )

    live(
      'refuses a turn that read no mode at all, and names the approvals plugin as what could ask',
      () =>
        turn({ approvalMode: null }, text => {
          assert.include(text, 'permission:deny mode:dontAsk reason:Nobody was asked about this call')
          assert.include(text, 'the approvals plugin is not loaded')
        }),
      spawns(3),
    )

    live(
      'keeps a person’s refusal in its own words',
      () =>
        turn({ approvalMode: 'ask', askPermission: () => Effect.succeed(false) }, text => {
          assert.include(text, 'permission:deny mode:default reason:The person declined this call in notrecode.')
        }),
      spawns(4),
    )
  })
})
