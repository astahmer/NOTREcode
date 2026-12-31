import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentLoopPlugin } from '@notrecode/agent-loop'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { isLoaded, Kernel } from '@notrecode/kernel/kernel-service'
import { modelsPlugin, scriptedModels } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { builtin, local } from '@notrecode/runtime'
import { type Message, messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { triggersRunNow, triggersGet } from '@notrecode/triggers/contracts'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, Schema, type Scope, Stream } from 'effect'
import { decide, prStewardCheck, prStewardList, prStewardMerge, prStewardStatus, prStewardStop, prStewardWatch } from '../src/index.ts'
import { summarize } from '../src/decide.ts'
import { PrView } from '../src/gh.ts'

const NoConfig = Schema.Struct({})

/** The agent answers with what woke it, so the test reads the steward's context in the reply. */
const echo = (request: ModelRequest) => {
  const last = request.messages.findLast(message => message.role === 'user')
  return { text: [`awake: ${last?.role === 'user' ? last.content : ''}`] }
}

const alice = human('alice', { correlationId: 'test' })
const agentCaller = agent('coder', { correlationId: 'test' })

const session = <A, E>(home: string, use: Effect.Effect<A, E, Kernel | Scope.Scope>, triggers = true) => {
  const extra = [
    builtin({
      id: 'models',
      description: 'Scripted models.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [modelsPlugin(), scriptedModels({ turns: Array.from({ length: 10 }, () => echo) })],
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [agentLoopPlugin({ defaultModel: 'scripted/default', agents: [{ id: 'default', model: 'scripted/default', tools: [] }] })],
    }),
  ]
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => [...distribution, ...extra],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
  // The steward is off in a new installation; `triggers` false is a person who switched that plugin off.
  const switches = { 'pr-steward': { enabled: true }, ...(triggers ? {} : { triggers: { enabled: false } }) }

  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFileString(`${home}/config.json`, JSON.stringify({ plugins: { builtin: switches } }))

    return yield* use.pipe(Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment))), Effect.provideService(CurrentInvocation, alice))
  })
}

/**
 * A fake `gh`: `pr view` prints `pr.json` next to it, every call is appended to `gh.log`. POSIX sh builtins only (no
 * PATH lookups), so it runs the same under any PATH.
 */
const fakeGh = `#!/bin/sh
dir=\${0%/*}
case "$1 $2" in
  "event listen") exit 1 ;;
esac
printf '%s\\n' "$*" >> "$dir/gh.log"
case "$1 $2" in
  "pr view") while IFS= read -r line || [ -n "$line" ]; do printf '%s\\n' "$line"; done < "$dir/pr.json" ;;
  "pr update-branch") printf 'updated\\n' ;;
  "pr merge") printf 'merged\\n' ;;
  *) printf 'unknown gh call: %s\\n' "$*" >&2; exit 1 ;;
esac
`

const basePr: PrView = {
  state: 'OPEN',
  isDraft: false,
  title: 'Add durable sagas',
  url: 'https://github.com/acme/app/pull/12',
  reviewDecision: 'REVIEW_REQUIRED',
  mergeStateStatus: 'CLEAN',
  headRefOid: 'aaaaaaa1111',
  statusCheckRollup: [
    { name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' },
    { name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' },
  ],
  comments: [],
  reviews: [],
}

const textOf = (message: Message) => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')

const config = { repo: 'acme/app', number: 12 }

describe('pr-steward decisions', () => {
  it('requires isDraft in a gh pr view document', () => {
    const decode = Schema.decodeUnknownOption(Schema.fromJsonString(PrView))
    const { isDraft: _omitted, ...withoutDraft } = basePr
    assert.isTrue(Option.isNone(decode(JSON.stringify(withoutDraft))))
    assert.isTrue(Option.isSome(decode(JSON.stringify(basePr))))
  })

  it('wakes once per fact: failing checks per head, new feedback, a behind branch per head; merged stops; never merges', () => {
    const steward = { ...config, threadId: 't1' }
    const first = decide({ previous: null, view: basePr, config: steward })
    assert.strictEqual(first.plan._tag, 'Act')
    assert.include(first.plan._tag === 'Act' ? first.plan.wake : '', 'Failing checks on aaaaaaa: lint')
    const same = decide({ previous: first.seen, view: basePr, config: steward })
    assert.deepStrictEqual(same.plan, { _tag: 'Act', wake: null, updateBranch: false }, 'the same failing head does not wake twice')

    const reviewed: PrView = {
      ...basePr,
      reviewDecision: 'CHANGES_REQUESTED',
      statusCheckRollup: [{ name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      reviews: [{ author: { login: 'bob' }, state: 'CHANGES_REQUESTED', body: 'Please journal the compensation.' }],
      mergeStateStatus: 'BEHIND',
    }
    const second = decide({ previous: same.seen, view: reviewed, config: steward })
    assert.deepStrictEqual(second.plan._tag === 'Act' ? [second.plan.wake?.split('\n')[1], second.plan.updateBranch] : [], [
      'Review feedback (review: CHANGES_REQUESTED):',
      true,
    ])
    const again = decide({ previous: second.seen, view: reviewed, config: { ...steward, keepBranchUpdated: true } })
    assert.deepStrictEqual(again.plan, { _tag: 'Act', wake: null, updateBranch: false }, 'one update per head')
    const quiet = decide({ previous: null, view: basePr, config: { ...steward, wakeOnChecks: false } })
    assert.deepStrictEqual(quiet.plan, { _tag: 'Act', wake: null, updateBranch: false })
    assert.deepStrictEqual(decide({ previous: first.seen, view: { ...basePr, state: 'MERGED' }, config: steward }).plan, { _tag: 'Stop', phase: 'merged' })
  })

  it('says nothing about a review GitHub has no decision for: `gh` prints an empty one', () => {
    const steward = { ...config, threadId: 't1' }
    const { seen } = decide({ previous: null, view: { ...basePr, reviewDecision: '' }, config: steward })
    assert.strictEqual(seen?.pr.review, null)
    assert.notInclude(summarize(steward, 'watching', seen?.pr ?? null), 'review')
  })
})

describe('pr-steward', () => {
  it.effect('without Triggers a manual check sees the latest PR and explains how to check again', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-pr-steward-manual-' })
      const bin = path.join(home, 'fake-gh')
      yield* fs.makeDirectory(bin)
      const gh = path.join(bin, 'gh')
      yield* fs.writeFileString(gh, fakeGh)
      yield* fs.chmod(gh, 0o755)
      yield* fs.writeFileString(path.join(bin, 'pr.json'), JSON.stringify(basePr))

      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.isFalse(yield* isLoaded(kernel, 'triggers.create'))
          const thread = yield* kernel.invoke(threadsCreate, { title: 'manual check' })
          const watched = yield* kernel.invoke(prStewardWatch, { ...config, threadId: thread.id, gh, wakeOnChecks: false })
          assert.deepStrictEqual(watched.triggerIds, [])
          assert.isTrue(watched.actions.some(action => action.detail.includes('call prSteward.check yourself')))
          yield* fs.writeFileString(path.join(bin, 'pr.json'), JSON.stringify({ ...basePr, state: 'MERGED' }))
          const checked = yield* kernel.invoke(prStewardCheck, { id: watched.id })
          assert.strictEqual(checked.phase, 'merged')
        }),
        false,
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect(
    'one watch call starts a steward for every repository of a multi-repo project',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-pr-steward-multi-' })
        const bin = path.join(home, 'fake-gh')
        yield* fs.makeDirectory(bin)
        const gh = path.join(bin, 'gh')
        yield* fs.writeFileString(gh, fakeGh)
        yield* fs.chmod(gh, 0o755)
        yield* fs.writeFileString(path.join(bin, 'pr.json'), JSON.stringify(basePr))

        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'two PRs' })
            const watched = yield* kernel.invoke(prStewardWatch, {
              ...config,
              threadId: thread.id,
              gh,
              every: '5m',
              also: [{ repo: 'acme/lib', number: 4 }],
            })
            assert.strictEqual(watched.id, 'acme/app#12')
            assert.deepStrictEqual(
              watched.also?.map(entry => [entry.id, entry.repo, entry.number, entry.phase]),
              [['acme/lib#4', 'acme/lib', 4, 'watching']],
            )
            // Both are real stewards with their own poll trigger, watched from the same thread.
            const listed = yield* kernel.invoke(prStewardList, {})
            assert.deepStrictEqual(listed.map(status => status.id).sort(), ['acme/app#12', 'acme/lib#4'])
            assert.isTrue((yield* kernel.invoke(triggersGet, { id: 'pr-steward-acme-lib-4' })).enabled)

            return Option.none()
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000,
  )

  it.effect(
    'watches a PR through a github.pr trigger: wakes the agent on failing CI and on review feedback, updates a behind branch, refuses an agent merge, a person merges, then it stops',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-pr-steward-' })
        const bin = path.join(home, 'fake-gh')
        yield* fs.makeDirectory(bin)
        const gh = path.join(bin, 'gh')
        yield* fs.writeFileString(gh, fakeGh)
        yield* fs.chmod(gh, 0o755)
        const setPr = (view: PrView) => fs.writeFileString(path.join(bin, 'pr.json'), JSON.stringify(view))
        const ghLog = Effect.map(fs.readFileString(path.join(bin, 'gh.log')), text => text.trim().split('\n'))
        yield* setPr(basePr)

        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'PR 12' })
            const replies = (count: number) =>
              kernel.stream(messagesWatch, { thread: thread.id }).pipe(
                Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
                Stream.filter(message => message.author.kind === 'agent' && textOf(message).startsWith('awake')),
                Stream.take(count),
                Stream.runCollect,
              )

            const watched = yield* kernel.invoke(prStewardWatch, { ...config, threadId: thread.id, gh, every: '5m' })
            assert.strictEqual(watched.id, 'acme/app#12')
            assert.strictEqual(
              watched.summary,
              'pull request acme/app#12 "Add durable sagas": OPEN · review REVIEW_REQUIRED · checks failing (lint) · 0 feedback · watching',
            )
            assert.deepStrictEqual(watched.triggerIds, ['pr-steward-acme-app-12'])
            const trigger = yield* kernel.invoke(triggersGet, { id: 'pr-steward-acme-app-12' })
            assert.deepStrictEqual(
              [trigger.source.type, trigger.action],
              ['github.pr', { _tag: 'Invoke', operation: 'prSteward.check', input: { id: 'acme/app#12', threadId: thread.id } }],
            )
            const [ciReply] = yield* replies(1)
            assert.include(ciReply === undefined ? '' : textOf(ciReply), 'Failing checks on aaaaaaa: lint')

            const elsewhere = yield* Effect.flip(kernel.invoke(prStewardCheck, { id: 'acme/app#12', threadId: 'another-thread' }))
            assert.strictEqual(elsewhere._tag, 'StewardNotFound', 'a call that names a thread the steward does not wake checks nothing')

            // A review lands and the base moved: the trigger's action (fired here as its source would) checks again.
            yield* setPr({
              ...basePr,
              reviewDecision: 'CHANGES_REQUESTED',
              mergeStateStatus: 'BEHIND',
              reviews: [{ author: { login: 'bob' }, state: 'CHANGES_REQUESTED', body: 'Please journal the compensation.' }],
            })
            const fire = yield* kernel.invoke(triggersRunNow, { id: 'pr-steward-acme-app-12', summary: 'PR acme/app#12 review' })
            assert.strictEqual(fire.outcome, 'fired')
            const replied = yield* replies(2)
            const reviewReply = replied[1]
            assert.include(reviewReply === undefined ? '' : textOf(reviewReply), '- @bob (CHANGES_REQUESTED): Please journal the compensation.')
            assert.include((yield* ghLog).join('\n'), 'pr update-branch 12 --repo acme/app')

            const refused = yield* Effect.flip(
              kernel.invoke(prStewardMerge, { id: 'acme/app#12', approved: true }).pipe(Effect.provideService(CurrentInvocation, agentCaller)),
            )
            assert.strictEqual(refused._tag, 'MergeRefused')
            assert.notInclude((yield* ghLog).join('\n'), 'pr merge')

            yield* setPr({ ...basePr, isDraft: true })
            const draft = yield* Effect.flip(kernel.invoke(prStewardMerge, { id: 'acme/app#12', approved: true }))
            assert.strictEqual(draft._tag, 'MergeRefused')
            assert.strictEqual(draft.message, 'Pull request #12 is still a draft, so it was not merged.')
            assert.strictEqual(draft.hint, 'Wait until its author marks it ready for review, then merge it again.')
            assert.notInclude((yield* ghLog).join('\n'), 'pr merge')
            yield* setPr(basePr)

            const stopped = yield* kernel.invoke(prStewardStop, { id: 'acme/app#12' })
            assert.strictEqual(stopped.phase, 'stopped')
            assert.isFalse((yield* kernel.invoke(triggersGet, { id: 'pr-steward-acme-app-12' })).enabled)
            const resumed = yield* kernel.invoke(prStewardWatch, { ...config, threadId: thread.id, gh, every: '5m' })
            assert.strictEqual(resumed.phase, 'watching')

            yield* kernel.invoke(prStewardMerge, { id: 'acme/app#12', approved: true, method: 'squash' }).pipe(
              Effect.tap(() => setPr({ ...basePr, state: 'MERGED' })),
              Effect.catchTag('MergeRefused', error => Effect.die(error.message)),
            )
            assert.include((yield* ghLog).join('\n'), 'pr merge --squash 12 --repo acme/app')
            const done = yield* kernel.invoke(prStewardCheck, { id: 'acme/app#12' })
            assert.strictEqual(done.phase, 'merged')
            assert.isFalse((yield* kernel.invoke(triggersGet, { id: 'pr-steward-acme-app-12' })).enabled)
            const status = yield* kernel.invoke(prStewardStatus, { id: 'acme/app#12' })

            assert.deepStrictEqual(status.actions.map(action => action.kind).reverse(), [
              'watched',
              'woke-agent',
              'updated-branch',
              'woke-agent',
              'merge-refused',
              'merge-refused',
              'stopped',
              'watched',
              'merged',
              'stopped',
            ])
            const relayed = yield* Effect.flip(
              kernel
                .invoke(prStewardMerge, { id: 'acme/app#12', approved: true })
                .pipe(Effect.provideService(CurrentInvocation, human('bob', { onBehalfOf: { id: 'alice', kind: 'human' } }))),
            )
            assert.strictEqual(relayed._tag, 'MergeRefused')
            assert.include(relayed.message, 'only a person merges')

            return Option.none()
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime with the agent loop and runs three scripted agent turns.
    10_000,
  )
})
