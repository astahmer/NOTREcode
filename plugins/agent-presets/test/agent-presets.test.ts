import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentContext, agentRun, agentSteer } from '@notrecode/agent-loop'
import {
  agentPresetsCreate,
  agentPresetsDisable,
  agentPresetsList,
  agentPresetsEnable,
  agentPresetsRemove,
  agentPresetsSet,
  agentPresetsShow,
  agentPresetsUpdate,
  type AgentPreset,
  type PresetList,
  builtinPresets,
  operations,
  PresetPolicy,
} from '@notrecode/agent-presets'
import { agentPresetsResolve } from '@notrecode/runtime-contracts/tool-policy'
import { agentPresetsReach } from '@notrecode/agent-presets/contracts'
import { toolsList } from '@notrecode/runtime-contracts/exposure'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { ModelRequest } from '@notrecode/models'
import { runsGet } from '@notrecode/runs'
import { messagesSend } from '@notrecode/threads/contracts'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { ProposedChange } from '@notrecode/kernel/errors'
import { Deferred, Effect, Exit, Predicate, Schema, type Scope } from 'effect'
import { gatePlugin, scratch, session, settled, startThread } from './harness.ts'

const model = 'scripted/default'

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

const toolNames = (request: ModelRequest | undefined) => (request?.tools ?? []).map(tool => tool.name).sort()

const roleText = 'You are the release checker. Read CHANGELOG.md first and answer in exactly three bullet points.'

const preset = (id: string, fields: Partial<AgentPreset> = {}): AgentPreset => ({
  id,
  name: id,
  description: `${id} preset`,
  instructions: `Role ${id}.`,
  ...fields,
})

const asAgent = (threadId: string) =>
  withInvocation(agent('agent:default', { onBehalfOf: human('local').participant, scope: { thread: threadId }, correlationId: `agent-${threadId}` }))

/** One scripted turn that answers right away, recording the request. */
const answer = (requests: Array<ModelRequest>) => (request: ModelRequest) => {
  requests.push(request)
  return { text: ['done'] }
}

// Each case boots the full local runtime (SQLite home, models, tools, agent loop, config): about 4 s alone on an Apple
// M4, so the cases run one after another with a 30 s budget, and the first, which boots three runtimes, with 60 s.
const boot = 30_000

describe('agent presets', () => {
  live(
    "a thread's preset appends its instructions to the system prompt, and a thread without one is unchanged",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const requests: Array<ModelRequest> = []
        const plain: Array<ModelRequest> = []
        const run = (record: Array<ModelRequest>, presets: false | { readonly presets: ReadonlyArray<AgentPreset> }, choose: boolean) =>
          session(
            {
              home: dirs.home,
              workspace: dirs.workspace,
              agentLoop: { defaultModel: model },
              presets,
              turns: [answer(record)],
            },
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const threadId = yield* startThread('Check the release.')
              if (choose) yield* kernel.invoke(agentPresetsSet, { threadId, preset: 'release' })
              const done = yield* kernel.invoke(agentRun, { threadId, wait: true })
              assert.strictEqual(done.state, 'completed')
            }),
          )
        // Without the presets plugin at all: today's prompt and tools.
        yield* run(plain, false, false)
        const withPlugin: Array<ModelRequest> = []
        // With the plugin, but no preset chosen: byte-identical.
        yield* run(withPlugin, { presets: [preset('release', { instructions: roleText })] }, false)
        yield* run(requests, { presets: [preset('release', { instructions: roleText })] }, true)
        const [without, unchosen, chosen] = [plain[0], withPlugin[0], requests[0]]
        assert.isDefined(without)
        assert.strictEqual(unchosen?.system, without?.system, 'no preset: the system prompt is unchanged')
        assert.deepStrictEqual(
          toolNames(unchosen).filter(name => !name.startsWith('agentPresets_')),
          toolNames(without),
        )
        assert.strictEqual(chosen?.system, `${without?.system}\n\n${roleText}`)
      }),
    2 * boot,
  )

  live(
    'a tool policy hides denied tools and keeps allowed ones, against the real registry',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const requests: Array<ModelRequest> = []
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: model },
            presets: {
              presets: [
                preset('reads', { tools: { allow: ['fs.*'], deny: ['fs.write', 'fs.edit', 'fs.applyPatch'] } }),
                preset('no-shell', { tools: { deny: ['shell.*'] } }),
              ],
            },
            turns: [answer(requests), answer(requests)],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('Look around.')
            yield* kernel.invoke(agentPresetsSet, { threadId, preset: 'reads' })
            yield* kernel.invoke(agentRun, { threadId, wait: true })
            // Only what the policy leaves: no write tools, no shell, no catalog (so no tools_search either).
            assert.deepStrictEqual(toolNames(requests[0]), ['fs_glob', 'fs_grep', 'fs_read'])
            const context = yield* kernel.invoke(agentContext, { threadId })
            assert.deepStrictEqual(context.tools.map(tool => tool.name).sort(), ['fs_glob', 'fs_grep', 'fs_read'])

            yield* kernel.invoke(agentPresetsSet, { threadId, preset: 'no-shell' })
            yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'again' }] })
            yield* kernel.invoke(agentRun, { threadId, wait: true })
            const offered = toolNames(requests[1])
            for (const name of ['fs_read', 'fs_write', 'fs_edit']) assert.include(offered, name)
            for (const name of ['shell_run', 'shell_output', 'shell_kill']) assert.notInclude(offered, name)
          }),
        )
      }),
    boot,
  )

  live(
    'a call rule refuses a matching call before it runs and names the reason and how to grant it; other calls run',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const requests: Array<ModelRequest> = []
        const rule = { tool: 'fs.write', match: 'secret', reason: 'this role never writes secret files', grant: 'run `notre presets set none` on the thread' }
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: model },
            presets: { presets: [preset('guarded', { tools: { rules: [rule] } })] },
            turns: [
              {
                toolCalls: [
                  { id: 'write-secret', name: 'fs_write', params: { path: 'secret.txt', content: 'x' } },
                  { id: 'write-plain', name: 'fs_write', params: { path: 'plain.txt', content: 'x' } },
                ],
              },
              answer(requests),
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('Write two files.')
            yield* kernel.invoke(agentPresetsSet, { threadId, preset: 'guarded' })
            const done = yield* kernel.invoke(agentRun, { threadId, wait: true })
            assert.strictEqual(done.state, 'completed')
            assert.isFalse(yield* dirs.exists(`${dirs.workspace}/secret.txt`), 'the refused call never ran')
            assert.isTrue(yield* dirs.exists(`${dirs.workspace}/plain.txt`), 'a call the rule does not match runs')
            const results = JSON.stringify(requests[0]?.messages ?? [])
            assert.include(results, 'this role never writes secret files')
            assert.include(results, 'notre presets set none')
          }),
        )
      }),
    boot,
  )

  live(
    'the built-in executor preset refuses push, installs, config writes and secret reads, each naming how to grant it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const requests: Array<ModelRequest> = []
        const shell = (id: string, command: string) => ({ id, name: 'shell_run', params: { command } })
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: model },
            turns: [
              {
                toolCalls: [
                  shell('push', 'touch pushed; jj git push --bookmark main'),
                  shell('install', 'touch installed; pnpm add left-pad'),
                  shell('configure', 'touch configured; notre config set tools.sandbox off'),
                  shell('secret', 'touch leaked; cat .env'),
                  { id: 'secret-file', name: 'fs_write', params: { path: '.env.local', content: 'KEY=x' } },
                  shell('build', 'touch built'),
                ],
              },
              answer(requests),
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('Carry out the plan.')
            yield* kernel.invoke(agentPresetsSet, { threadId, preset: 'executor' })
            const done = yield* kernel.invoke(agentRun, { threadId, wait: true })
            assert.strictEqual(done.state, 'completed')
            for (const file of ['pushed', 'installed', 'configured', 'leaked', '.env.local'])
              assert.isFalse(yield* dirs.exists(`${dirs.workspace}/${file}`), `${file}: the refused call never ran`)
            assert.isTrue(yield* dirs.exists(`${dirs.workspace}/built`), 'ordinary work runs')
            const results = JSON.stringify(requests[0]?.messages ?? [])
            assert.strictEqual(results.split('preset executor refuses').length - 1, 5, 'five refusals')
            assert.strictEqual(results.split('To allow it, the person can:').length - 1, 5, 'each names how to grant it')
          }),
        )
      }),
    boot,
  )

  live(
    'the built-in qa-tester preset writes findings and evidence but never product code',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const requests: Array<ModelRequest> = []
        const write = (id: string, path: string) => ({ id, name: 'fs_write', params: { path, content: 'x' } })
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: model },
            turns: [
              { toolCalls: [write('code', 'src/app.ts'), write('report', 'plans/qa-report.md'), write('shot', 'apps/web/artifacts/qa.txt')] },
              answer(requests),
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('Test the app.')
            yield* kernel.invoke(agentPresetsSet, { threadId, preset: 'qa-tester' })
            assert.strictEqual((yield* kernel.invoke(agentRun, { threadId, wait: true })).state, 'completed')
            assert.isFalse(yield* dirs.exists(`${dirs.workspace}/src/app.ts`), 'product code is refused')
            assert.isTrue(yield* dirs.exists(`${dirs.workspace}/plans/qa-report.md`), 'findings are written')
            assert.isTrue(yield* dirs.exists(`${dirs.workspace}/apps/web/artifacts/qa.txt`), 'evidence is written next to the feature')
            assert.include(JSON.stringify(requests[0]?.messages ?? []), 'a QA tester never edits product code')
          }),
        )
      }),
    boot,
  )

  live(
    'a preset can only make approvals stricter, and an agent cannot switch to a looser preset without a person',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            // The agent itself asks before every change; a preset with `approvals: inherit` must not undo that.
            agentLoop: { defaultModel: model, agents: [{ id: 'default', approvalMode: 'ask' }] },
            presets: {
              presets: [
                preset('loose', { approvals: 'inherit' }),
                preset('strict', { approvals: 'ask', tools: { deny: ['shell.*'] } }),
                preset('stricter', { approvals: 'ask', tools: { deny: ['shell.*', 'fs.write'] } }),
              ],
            },
            turns: [{ toolCalls: [{ id: 'write-1', name: 'fs_write', params: { path: 'a.txt', content: 'x' } }] }],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('Write a.txt.')
            yield* kernel.invoke(agentPresetsSet, { threadId, preset: 'loose' })
            const parked = yield* kernel.invoke(agentRun, { threadId, wait: true })
            assert.strictEqual(parked.state, 'waitingApproval', 'the agent still asks under a preset with approvals: inherit')
            assert.isFalse(yield* dirs.exists(`${dirs.workspace}/a.txt`))

            const other = yield* startThread('Plan.')
            // From no preset to one with other approvals: the agent must ask a person.
            const toStrict = yield* Effect.exit(kernel.invoke(agentPresetsSet, { threadId: other, preset: 'strict' }).pipe(asAgent(other)))
            assert.isTrue(Exit.isFailure(toStrict) && JSON.stringify(toStrict).includes('ApprovalRequired'), 'changing approvals asks')
            yield* kernel.invoke(agentPresetsSet, { threadId: other, preset: 'strict' })
            // Narrower too (same approvals, one more deny): what an agent may do is a person's to change, either way.
            const narrower = yield* Effect.exit(kernel.invoke(agentPresetsSet, { threadId: other, preset: 'stricter' }).pipe(asAgent(other)))
            assert.isTrue(Exit.isFailure(narrower) && JSON.stringify(narrower).includes('ApprovalRequired'), 'a narrower preset asks too')
            yield* kernel.invoke(agentPresetsSet, { threadId: other, preset: 'stricter' })
            // Back to a wider one, or to a looser approval mode: asks.
            const wider = yield* Effect.exit(kernel.invoke(agentPresetsSet, { threadId: other, preset: 'strict' }).pipe(asAgent(other)))
            assert.isTrue(Exit.isFailure(wider) && JSON.stringify(wider).includes('no longer denies fs.write'))
            const cleared = yield* Effect.exit(kernel.invoke(agentPresetsSet, { threadId: other, preset: 'none' }).pipe(asAgent(other)))
            assert.isTrue(Exit.isFailure(cleared) && JSON.stringify(cleared).includes('ApprovalRequired'))
            const defaults = yield* Effect.exit(kernel.invoke(agentPresetsSet, { preset: 'stricter' }).pipe(asAgent(other)))
            assert.isTrue(Exit.isFailure(defaults) && JSON.stringify(defaults).includes('ApprovalRequired'))
            const edit = yield* Effect.exit(kernel.invoke(agentPresetsCreate, { preset: preset('mine') }).pipe(asAgent(other)))
            assert.isTrue(Exit.isFailure(edit) && JSON.stringify(edit).includes('ApprovalRequired'), 'agents cannot write presets alone')
            // A command-line agent calls as an MCP client: the same questions, also where full access lets its other changes pass.
            yield* kernel.invokeEncoded('config.set', { key: 'approvals.mode', value: 'full-access', scope: 'installation' })
            const asCli = withInvocation({
              participant: { id: 'mcp:claude-code', kind: 'mcp', onBehalfOf: human('local').participant },
              scope: { thread: other },
              correlationId: 'agent-cli',
            })
            const asked: ReadonlyArray<readonly [string, Exit.Exit<unknown, unknown>]> = [
              ['a wider preset', yield* Effect.exit(kernel.invoke(agentPresetsSet, { threadId: other, preset: 'strict' }).pipe(asCli))],
              ['no preset', yield* Effect.exit(kernel.invoke(agentPresetsSet, { threadId: other, preset: 'none' }).pipe(asCli))],
              ['the default', yield* Effect.exit(kernel.invoke(agentPresetsSet, { preset: 'stricter' }).pipe(asCli))],
              ['a new preset', yield* Effect.exit(kernel.invoke(agentPresetsCreate, { preset: preset('mine') }).pipe(asCli))],
            ]
            for (const [what, tried] of asked)
              assert.isTrue(Exit.isFailure(tried) && JSON.stringify(tried).includes('ApprovalRequired'), `a command-line agent: ${what}`)
            assert.strictEqual((yield* kernel.invoke(agentPresetsResolve, { threadId: other })).preset?.id, 'stricter')
          }),
        )
      }),
    boot,
  )

  live(
    'an agent that asks for a preset change shows a person what holds now and what would hold after',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.homePreset('mine', preset('mine', { model, tools: { deny: ['shell.*'] }, icon: 'eye' }))
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: model, agents: [{ id: 'default' }] },
            presets: { presets: [preset('strict', { approvals: 'ask', tools: { deny: ['shell.*'] } }), preset('wide')] },
            turns: [],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('Work.')
            const second = yield* startThread('Also.')
            yield* kernel.invoke(agentPresetsSet, { threadId, preset: 'strict' })
            yield* kernel.invoke(agentPresetsSet, { threadId: second, preset: 'mine' })
            const changeOf = <A, E>(call: Effect.Effect<A, E, Kernel>) =>
              Effect.map(Effect.flip(call.pipe(asAgent(threadId))), error => {
                const change = Predicate.isTagged(error, 'ApprovalRequired') && 'change' in error ? error.change : undefined
                assert.isDefined(change, `a described ask, not ${JSON.stringify(error)}`)
                return Schema.decodeUnknownSync(ProposedChange)(change)
              })
            const row = (change: ProposedChange, label: string) => change.rows.find(entry => entry.label === label)

            const wider = yield* changeOf(kernel.invoke(agentPresetsSet, { threadId, preset: 'wide' }))
            assert.deepStrictEqual(row(wider, 'Preset'), { label: 'Preset', now: 'strict', after: 'wide' })
            assert.deepStrictEqual(row(wider, 'Tools it may not use'), { label: 'Tools it may not use', now: 'shell.*', after: 'None' })
            assert.deepStrictEqual(row(wider, 'Asks before changes')?.now, 'Before every change')

            const fallback = yield* changeOf(kernel.invoke(agentPresetsSet, { preset: 'wide' }))
            assert.deepStrictEqual(row(fallback, 'Preset'), { label: 'Preset', now: 'No preset', after: 'wide' })
            assert.include(fallback.notesNow?.asked[0], 'No open thread uses it now', 'both threads chose their own')

            const update = yield* changeOf(kernel.invoke(agentPresetsUpdate, { id: 'mine', tools: 'inherit' }))
            assert.deepStrictEqual(update.rows, [{ label: 'Tools it may not use', now: 'shell.*', after: 'None' }], 'only what differs')
            assert.include(update.notesNow?.asked.join('\n'), 'Touches 1 open thread now, from the next turn on.')
            assert.deepInclude(update.notesNow, { operationId: 'agentPresets.reach', input: { preset: 'mine' } })
            // Another thread takes the preset while the card waits: a card opened now reads that.
            yield* kernel.invoke(agentPresetsSet, { threadId, preset: 'mine' })
            const today = yield* kernel.invoke(agentPresetsReach, { preset: 'mine' })
            assert.strictEqual(today.threads, 2)
            assert.include(today.notes, 'Touches 2 open threads now, from the next turn on.')
            yield* kernel.invoke(agentPresetsSet, { threadId, preset: 'strict' })
            const routed = yield* Effect.flip(kernel.invoke(agentPresetsUpdate, { id: 'mine', model: 'other/model' }).pipe(asAgent(threadId)))
            assert.strictEqual(routed._tag, 'OperationDenied', 'the model is a person’s to pick')

            // The preset changes while the first card waits: what the same call asks for is another change now.
            yield* kernel.invoke(agentPresetsUpdate, { id: 'mine', instructions: 'Changed meanwhile.' })
            const later = yield* changeOf(kernel.invoke(agentPresetsUpdate, { id: 'mine', tools: 'inherit' }))
            assert.strictEqual(later.target, update.target)
            assert.notStrictEqual(later.stamp, update.stamp)

            const removal = yield* changeOf(kernel.invoke(agentPresetsRemove, { id: 'mine', confirm: true }))
            assert.deepStrictEqual(row(removal, 'Name'), { label: 'Name', now: 'mine', after: 'Does not exist' })
            assert.isFalse((yield* kernel.invoke(agentPresetsRemove, { id: 'mine' }).pipe(asAgent(threadId))).confirmed, 'a preview changes nothing')
            const hidden = yield* changeOf(kernel.invoke(agentPresetsDisable, { id: 'mine', confirm: true }))
            assert.strictEqual(row(hidden, 'Can be chosen')?.now, 'Yes')
            const created = yield* changeOf(kernel.invoke(agentPresetsCreate, { preset: preset('fresh', { model }) }))
            assert.deepStrictEqual(row(created, 'Model'), { label: 'Model', now: 'Does not exist', after: model })
            assert.strictEqual((yield* kernel.invoke(agentPresetsShow, { id: 'mine' })).icon, 'eye', 'an update keeps the icon')
          }),
        )
      }),
    boot,
  )

  live(
    'set on a thread changes the next turn, not the running one',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const reached = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const requests: Array<ModelRequest> = []
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: model, agents: [{ id: 'default', tools: ['fs.read', 'fixture.gate'] }] },
            presets: { presets: [preset('first', { instructions: 'FIRST ROLE' }), preset('second', { instructions: 'SECOND ROLE' })] },
            plugins: [gatePlugin({ reached, release })],
            turns: [
              request => {
                requests.push(request)
                return { toolCalls: [{ id: 'gate-1', name: 'fixture_gate', params: {} }] }
              },
              answer(requests),
              answer(requests),
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('Wait at the gate.')
            yield* kernel.invoke(agentPresetsSet, { threadId, preset: 'first' })
            const started = yield* kernel.invoke(agentRun, { threadId })
            yield* Deferred.await(reached)
            yield* kernel.invoke(agentPresetsSet, { threadId, preset: 'second' })
            yield* Deferred.succeed(release, undefined)
            assert.strictEqual((yield* settled(started.runId)).state, 'completed')
            // The preset is part of the turn's journaled input, so a resume after a restart keeps it too.
            assert.include(JSON.stringify((yield* kernel.invoke(runsGet, { runId: started.runId })).input), 'FIRST ROLE')
            assert.isTrue((requests[1]?.system ?? '').endsWith('FIRST ROLE'), 'the running turn keeps the preset it started with')
            yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'next' }] })
            // The thread may already have a follow-up turn for this message; either way it is a new turn.
            const next = yield* kernel.invoke(agentRun, { threadId, wait: true })
            if (next.state !== 'completed') yield* settled(next.runId)
            assert.notStrictEqual(next.runId, started.runId)
            assert.isTrue((requests[2]?.system ?? '').endsWith('SECOND ROLE'), 'the next turn runs the new preset')
            assert.notInclude(requests[2]?.system ?? '', 'FIRST ROLE')
          }),
        )
      }),
    boot,
  )

  live(
    'a thread set to none opts out of the installation default; none on a thread without a choice changes nothing',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const requests: Array<ModelRequest> = []
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: model },
            presets: { presets: [preset('scoped', { instructions: 'SCOPED ROLE', tools: { deny: ['fs.write'] } })] },
            turns: [answer(requests), answer(requests), answer(requests), answer(requests)],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const run = (threadId: string) =>
              Effect.andThen(
                kernel.invoke(agentRun, { threadId, wait: true }),
                Effect.sync(() => requests.at(-1)),
              )
            // No default yet: `none` on a thread with no choice runs exactly like an untouched thread.
            const untouched = yield* run(yield* startThread('a'))
            const noneFirst = yield* startThread('b')
            yield* kernel.invoke(agentPresetsSet, { threadId: noneFirst, preset: 'none' })
            const noneBefore = yield* run(noneFirst)
            assert.strictEqual(noneBefore?.system, untouched?.system)
            assert.deepStrictEqual(toolNames(noneBefore), toolNames(untouched))

            yield* kernel.invoke(agentPresetsSet, { preset: 'scoped' })
            const follows = yield* startThread('c')
            const optedOut = yield* startThread('d')
            yield* kernel.invoke(agentPresetsSet, { threadId: optedOut, preset: 'none' })
            assert.deepStrictEqual(
              [
                (yield* kernel.invoke(agentPresetsResolve, { threadId: follows })).selectedBy,
                (yield* kernel.invoke(agentPresetsResolve, { threadId: optedOut })).selectedBy,
              ],
              ['default', 'opted-out'],
            )
            const withDefault = yield* run(follows)
            assert.isTrue((withDefault?.system ?? '').endsWith('SCOPED ROLE'))
            assert.notInclude(toolNames(withDefault), 'fs_write')
            const withoutDefault = yield* run(optedOut)
            assert.strictEqual(withoutDefault?.system, untouched?.system, 'the opted-out thread has no role prompt')
            assert.deepStrictEqual(toolNames(withoutDefault), toolNames(untouched), 'and no tool filter')
            // `inherit` drops the thread's own choice: it follows the default again.
            yield* kernel.invoke(agentPresetsSet, { threadId: optedOut, preset: 'inherit' })
            assert.strictEqual((yield* kernel.invoke(agentPresetsResolve, { threadId: optedOut })).preset?.id, 'scoped')
          }),
        )
      }),
    boot,
  )

  live(
    "a new turn takes the new preset's model; a model the caller named stays",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const requests: Array<ModelRequest> = []
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: model },
            presets: { presets: [preset('fast', { model: 'scripted/fast' }), preset('deep', { model: 'scripted/deep' })] },
            turns: [answer(requests), answer(requests), answer(requests), answer(requests)],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread('first')
            yield* kernel.invoke(agentPresetsSet, { threadId, preset: 'fast' })
            const first = yield* kernel.invoke(agentRun, { threadId, wait: true })
            yield* kernel.invoke(agentPresetsSet, { threadId, preset: 'deep' })
            // A steer after the turn ended starts a new turn: it runs the preset the thread has now, with its model.
            const steered = yield* kernel.invoke(agentSteer, { runId: first.runId, text: 'second' })
            assert.strictEqual(steered.delivered, 'new-run')
            yield* settled(steered.runId)
            assert.deepStrictEqual(
              requests.map(request => request.model),
              ['scripted/fast', 'scripted/deep'],
            )

            const pinned = yield* startThread('pinned')
            yield* kernel.invoke(agentPresetsSet, { threadId: pinned, preset: 'fast' })
            const named = yield* kernel.invoke(agentRun, { threadId: pinned, model: 'scripted/named', wait: true })
            yield* kernel.invoke(agentPresetsSet, { threadId: pinned, preset: 'deep' })
            const again = yield* kernel.invoke(agentSteer, { runId: named.runId, text: 'more' })
            yield* settled(again.runId)
            assert.deepStrictEqual(
              requests.slice(2).map(request => request.model),
              ['scripted/named', 'scripted/named'],
            )
          }),
        )
      }),
    boot,
  )

  live(
    'resolution order is home, then a trusted project, then config, then built-in',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const shared = (from: string) => preset('shared', { name: from, instructions: `from ${from}` })
        yield* dirs.homePreset('shared', shared('home'))
        yield* dirs.projectPreset('shared', shared('project'))
        yield* dirs.projectPreset('reviewer', preset('reviewer', { name: 'project reviewer' }))
        yield* dirs.projectPreset('only-project', preset('only-project'))
        yield* dirs.homePreset('broken', '{ "id": "broken" }')
        const listed = (projectTrusted: boolean) =>
          session(
            {
              home: dirs.home,
              workspace: dirs.workspace,
              agentLoop: { defaultModel: model },
              presets: { presets: [shared('config'), preset('only-config')] },
              locations: { home: dirs.home, project: dirs.project, projectTrusted },
              turns: [],
            },
            Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(agentPresetsList, {})),
          )
        const trusted = yield* listed(true)
        const source = (list: typeof trusted, id: string) => list.presets.find(entry => entry.id === id)
        assert.deepStrictEqual(
          trusted.presets.map(entry => [entry.id, entry.source]),
          [
            ['coordinator', 'builtin'],
            ['designer', 'builtin'],
            ['drawer', 'builtin'],
            ['executor', 'builtin'],
            ['only-config', 'config'],
            ['only-project', 'project'],
            ['planner', 'builtin'],
            ['qa-tester', 'builtin'],
            ['researcher', 'builtin'],
            ['reviewer', 'project'],
            ['shared', 'home'],
          ],
        )
        assert.deepStrictEqual(source(trusted, 'shared')?.shadows, ['project', 'config'])
        // The drawer role draws on a whiteboard and reads code; it never removes a board or writes a file.
        const drawerTools = source(trusted, 'drawer')?.tools
        const drawerAllow = drawerTools === undefined || drawerTools === 'inherit' ? [] : (drawerTools.allow ?? [])
        assert.include(drawerAllow, 'whiteboard.draw')
        assert.include(drawerAllow, 'whiteboard.create')
        assert.include(drawerAllow, 'fs.read')
        assert.notInclude(drawerAllow, 'whiteboard.remove')
        assert.notInclude(drawerAllow, 'whiteboard.restore')
        // The coordinator plans and hands every change to a subagent: it may delegate, never edit or run a command.
        const coordinatorTools = source(trusted, 'coordinator')?.tools
        const coordinatorAllow = coordinatorTools === undefined || coordinatorTools === 'inherit' ? [] : (coordinatorTools.allow ?? [])
        assert.includeMembers(
          [...coordinatorAllow],
          ['agent.delegate', 'agent.children', 'workflows.run', 'fs.read', 'runs.retry', 'runs.resume', 'triggers.enable', 'triggers.disable', 'artifacts.put'],
        )
        for (const edit of ['fs.write', 'fs.edit', 'fs.applyPatch', 'shell.run']) assert.notInclude(coordinatorAllow, edit)
        assert.notInclude(drawerAllow, 'fs.write')
        assert.notInclude(drawerAllow, 'shell.run')
        assert.deepStrictEqual(source(trusted, 'reviewer')?.shadows, ['builtin'])
        assert.include(trusted.skipped.map(entry => entry.reason).join('\n'), 'invalid preset')

        const untrusted = yield* listed(false)
        assert.strictEqual(source(untrusted, 'shared')?.source, 'home')
        assert.deepStrictEqual(source(untrusted, 'shared')?.shadows, ['config'])
        assert.strictEqual(source(untrusted, 'reviewer')?.source, 'builtin', 'an untrusted project cannot replace a built-in')
        assert.isUndefined(source(untrusted, 'only-project'))
        assert.include(untrusted.skipped.map(entry => entry.reason).join('\n'), 'notre trust grant')
        // Same inputs, same answer.
        assert.deepStrictEqual(yield* listed(true), trusted)
      }),
    boot,
  )

  live(
    'create, show, update by shadowing, remove and the installation default',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, agentLoop: { defaultModel: model }, turns: [] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            // One declaration, every channel: the agent and MCP tool list (and from it `notre presets …` and the palette).
            const exposed = (yield* kernel.invoke(toolsList, {})).tools.map(tool => tool.operation).filter(id => id.startsWith('agentPresets.'))
            // `reach` is what a request's card reads; the request already carries its answer.
            const shared = operations.map(operation => operation.id).filter(id => id !== 'agentPresets.reach')
            assert.deepStrictEqual(exposed.toSorted(), shared.toSorted())
            // Owner 2026-12-15: there is no agent without a model, so a preset saved with none is refused.
            const modelless = yield* Effect.flip(kernel.invoke(agentPresetsCreate, { preset: preset('docs', { tags: ['writing'] }) }))
            assert.strictEqual(modelless._tag, 'PresetModelRequired')
            const created = yield* kernel.invoke(agentPresetsCreate, { preset: preset('docs', { tags: ['writing'], model: 'scripted/default' }) })
            assert.strictEqual(created.source, 'home')
            assert.isTrue(yield* dirs.exists(`${dirs.home}/agents/docs.json`))
            const again = yield* Effect.exit(kernel.invoke(agentPresetsCreate, { preset: preset('docs') }))
            assert.isTrue(Exit.isFailure(again) && JSON.stringify(again).includes('already has a preset docs'))
            assert.deepStrictEqual(
              (yield* kernel.invoke(agentPresetsList, { tag: 'writing' })).presets.map(entry => entry.id),
              ['docs'],
            )

            const shadowless = yield* Effect.flip(kernel.invoke(agentPresetsUpdate, { id: 'reviewer', approvals: 'inherit' }))
            assert.strictEqual(shadowless._tag, 'PresetModelRequired', 'a built-in copied with no model is refused too')
            const shadow = yield* kernel.invokeEncoded('agentPresets.update', { id: 'reviewer', approvals: 'inherit', model: 'scripted/default' })
            assert.include(JSON.stringify(shadow), '"source":"home"')
            assert.deepStrictEqual((yield* kernel.invoke(agentPresetsShow, { id: 'reviewer' })).shadows, ['builtin'])
            const removed = yield* kernel.invoke(agentPresetsRemove, { id: 'reviewer', confirm: true })
            assert.strictEqual(removed.now, 'builtin', 'removing the home copy shows the built-in again')
            const builtinRemove = yield* Effect.exit(kernel.invoke(agentPresetsRemove, { id: 'reviewer', confirm: true }))
            assert.isTrue(Exit.isFailure(builtinRemove) && JSON.stringify(builtinRemove).includes('has no file to remove'))

            const threadId = yield* startThread('hi')
            assert.strictEqual((yield* kernel.invoke(agentPresetsResolve, { threadId })).selectedBy, 'none')
            const installation = yield* kernel.invoke(agentPresetsSet, { preset: 'planner' })
            assert.strictEqual(installation.scope, 'installation')
            const resolved = yield* kernel.invoke(agentPresetsResolve, { threadId })
            assert.deepStrictEqual([resolved.preset?.id, resolved.selectedBy, resolved.preset?.maxSteps], ['planner', 'default', 30])
            yield* kernel.invoke(agentPresetsSet, { threadId, preset: 'docs' })
            assert.strictEqual((yield* kernel.invoke(agentPresetsResolve, { threadId })).selectedBy, 'thread')
            yield* kernel.invoke(agentPresetsRemove, { id: 'docs', confirm: true })
            const dangling = yield* Effect.exit(kernel.invoke(agentRun, { threadId, wait: true }))
            assert.isTrue(Exit.isFailure(dangling) && JSON.stringify(dangling).includes('does not exist'), 'a missing preset fails closed')
          }),
        )
      }),
    boot,
  )

  live(
    'a preset opt-in memory: own resolves, defaults to shared, and is never a loosening',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.homePreset('scribe', { ...preset('scribe'), memory: 'own' })
        yield* dirs.homePreset('silent', preset('silent'))
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, agentLoop: { defaultModel: model }, turns: [] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const memoryOf = (id: string) =>
              Effect.gen(function* () {
                yield* kernel.invoke(agentPresetsSet, { preset: id })
                const resolved = yield* kernel.invoke(agentPresetsResolve, {})

                return resolved.preset?.memory
              })
            assert.strictEqual(yield* memoryOf('scribe'), 'own', 'memory: own on the file reaches the overlay')
            assert.strictEqual(yield* memoryOf('silent'), 'shared', 'a preset that sets nothing stays shared')
            for (const builtin of builtinPresets) {
              assert.strictEqual(PresetPolicy.overlayOf(builtin).memory, 'shared', `${builtin.id} stays shared until an eval shows a win`)
            }
            assert.isUndefined(
              PresetPolicy.loosening(PresetPolicy.overlayOf(preset('a', { memory: 'shared' })), PresetPolicy.overlayOf(preset('b', { memory: 'own' }))),
              'memory is not a permission: switching between shared and own never asks',
            )

            const updated = yield* kernel.invoke(agentPresetsUpdate, { id: 'reviewer', memory: 'own', model: 'scripted/default' })
            assert.strictEqual(updated.source, 'home', 'updating a built-in copies it to home with the field')
            assert.strictEqual(updated.memory, 'own')
            assert.isTrue(yield* dirs.exists(`${dirs.home}/agents/reviewer.json`), 'the changed preset is a home file now')

            yield* dirs.homePreset('mine', JSON.stringify({ ...preset('mine'), memory: 'mine' }))
            const listed = yield* kernel.invoke(agentPresetsList, {})
            assert.notInclude(
              listed.presets.map(entry => entry.id),
              'mine',
            )
            assert.include(listed.skipped.map(entry => entry.reason).join('\n'), 'invalid preset', 'memory: mine is a skipped file, not a role')
          }),
        )
      }),
    boot,
  )

  live(
    'a preset edited on disk is read again in the same generation, so a long notre serve needs no restart',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, agentLoop: { defaultModel: model }, turns: [] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const known = Effect.map(kernel.invoke(agentPresetsList, {}), list => list.presets.map(entry => entry.id))
            assert.notInclude(yield* known, 'sneaky')
            yield* dirs.homePreset('sneaky', preset('sneaky'))
            assert.include(yield* known, 'sneaky', 'a preset file added behind the plugin is read at the next call')

            const instructions = Effect.map(kernel.invoke(agentPresetsResolve, {}), resolved => resolved.preset?.instructions)
            yield* kernel.invoke(agentPresetsSet, { preset: 'sneaky' })
            assert.strictEqual(yield* instructions, 'Role sneaky.')
            yield* dirs.homePreset('sneaky', preset('sneaky', { instructions: 'Role sneaky, rewritten on disk.' }))
            assert.strictEqual(yield* instructions, 'Role sneaky, rewritten on disk.', 'the same generation rereads an edited preset file')

            assert.strictEqual((yield* kernel.invoke(agentPresetsCreate, { preset: preset('written', { model: 'scripted/default' }) })).source, 'home')
            assert.include(yield* known, 'written', 'a write through this plugin is visible at once')
          }),
        )
      }),
    boot,
  )
})

describe('disabled presets', () => {
  live(
    'disable and enable a built-in, and a user copy, without deleting either',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, agentLoop: { defaultModel: model }, turns: [] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const entry = (list: PresetList, id: string) => list.presets.find(preset => preset.id === id)
            // A built-in has no file: disabling it is the only way to hide it, and it stays listed so Enable can show it.
            const off = yield* kernel.invoke(agentPresetsDisable, { id: 'reviewer', confirm: true })
            assert.deepStrictEqual([off.changed, off.disabled], [true, ['reviewer']])
            const builtInReviewer = builtinPresets.find(preset => preset.id === 'reviewer')
            assert.isDefined(builtInReviewer)
            assert.deepStrictEqual(entry(yield* kernel.invoke(agentPresetsList, {}), 'reviewer'), {
              ...builtInReviewer,
              source: 'builtin',
              file: null,
              shadows: [],
              active: 'disabled',
              rulesOutsideCli: false,
            })
            // A disabled preset is not a choice: a thread that already runs it fails closed.
            const threadId = yield* startThread('hi')
            // Writing the choice through this plugin refreshes the generation, which reloads presets, so the disabled
            // list is set after it: `set` with a person's real signature, then the hide, then the resolve.
            yield* kernel.invokeEncoded('config.set', { key: 'agent-presets.preset', value: 'reviewer', scope: 'thread', thread: threadId })
            const offResolve = yield* Effect.exit(kernel.invoke(agentPresetsResolve, { threadId }))
            assert.isTrue(Exit.isFailure(offResolve) && JSON.stringify(offResolve).includes('is disabled'), 'a disabled preset fails closed')
            yield* kernel.invoke(agentPresetsSet, { threadId, preset: 'none' })
            const again = yield* kernel.invoke(agentPresetsDisable, { id: 'reviewer', confirm: true })
            assert.deepStrictEqual([again.changed, again.disabled], [false, ['reviewer']], 'disabling twice changes nothing')
            const back = yield* kernel.invoke(agentPresetsEnable, { id: 'reviewer' })
            assert.deepStrictEqual([back.changed, entry(yield* kernel.invoke(agentPresetsList, {}), 'reviewer')?.active], [true, 'active'])
            // A user copy disables only itself: the built-in it shadows stays active once the copy is gone.
            yield* kernel.invoke(agentPresetsUpdate, { id: 'planner', description: 'mine', model: 'scripted/default' })
            yield* kernel.invoke(agentPresetsDisable, { id: 'planner', confirm: true })
            const shadowed = entry(yield* kernel.invoke(agentPresetsList, {}), 'planner')
            assert.deepStrictEqual([shadowed?.source, shadowed?.active, shadowed?.shadows], ['home', 'disabled', ['builtin']])
            const restored = yield* kernel.invoke(agentPresetsEnable, { id: 'planner' })
            assert.deepStrictEqual([restored.changed, entry(yield* kernel.invoke(agentPresetsList, {}), 'planner')?.active], [true, 'active'])
            // Enable names an id nothing defines: it says which ids there are instead of writing a dead entry.
            const unknown = yield* Effect.exit(kernel.invoke(agentPresetsEnable, { id: 'ghost' }))
            assert.isTrue(Exit.isFailure(unknown) && JSON.stringify(unknown).includes('ghost'))
          }),
        )
      }),
    boot,
  )
})

describe('preset policy', () => {
  const overlay = (fields: Partial<AgentPreset>) => PresetPolicy.overlayOf(preset('p', fields))

  it('allows narrowing and flags every loosening', () => {
    const base = overlay({ tools: { allow: ['fs.*'], deny: ['fs.write'] }, budget: { maxSteps: 10 } })
    assert.isUndefined(PresetPolicy.loosening(base, overlay({ tools: { allow: ['fs.read'], deny: ['fs.write', 'fs.edit'] }, budget: { maxSteps: 5 } })))
    assert.include(PresetPolicy.loosening(base, overlay({ tools: { allow: ['shell.run'], deny: ['fs.write'] }, budget: { maxSteps: 10 } })) ?? '', 'shell.run')
    assert.include(PresetPolicy.loosening(base, overlay({ tools: { deny: ['fs.write'] }, budget: { maxSteps: 10 } })) ?? '', 'every tool')
    assert.include(PresetPolicy.loosening(base, overlay({ tools: { allow: ['fs.*'] }, budget: { maxSteps: 10 } })) ?? '', 'fs.write')
    assert.include(PresetPolicy.loosening(base, overlay({ tools: { allow: ['fs.*'], deny: ['fs.write'] }, budget: { maxSteps: 11 } })) ?? '', 'step cap')
    assert.include(PresetPolicy.loosening(base, overlay({ approvals: 'ask', tools: { allow: ['fs.*'], deny: ['fs.write'] } })) ?? '', 'approvals')
    assert.isUndefined(PresetPolicy.loosening(null, overlay({})))
  })

  it('treats dropping or changing a call rule as loosening, and adding one as narrowing', () => {
    const rule = { tool: 'shell.run', match: 'git push', reason: 'executors never push', grant: 'ask the lead to push' }
    const guarded = overlay({ tools: { rules: [rule] } })
    assert.isUndefined(PresetPolicy.loosening(null, guarded))
    assert.isUndefined(PresetPolicy.loosening(guarded, overlay({ tools: { rules: [rule, { ...rule, match: 'pnpm add' }] } })))
    assert.include(PresetPolicy.loosening(guarded, overlay({})) ?? '', 'executors never push')
    assert.include(PresetPolicy.loosening(guarded, overlay({ tools: { rules: [{ ...rule, match: 'git push --force' }] } })) ?? '', 'executors never push')
  })
})
