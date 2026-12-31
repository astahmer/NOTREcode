import { assert, describe, it } from '@effect/vitest'
import { agent as agentCaller } from '@notrecode/kernel-test/invocation'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { OnlyReads } from '@notrecode/runtime-contracts/only-reads'
import { ConfigStore, LiveConfig } from '@notrecode/runtime-contracts/services'
import { lockedThreads } from '@notrecode/threads/ancestry'
import { threadsArchive, threadsCreate, threadsFork, threadsList, threadsDelete } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Layer, Option } from 'effect'
import { local, type ProfileOptions } from '../src/index.ts'
import { environment, platform, scratch } from './harness.ts'

/** The plugins that ask before a call: with neither of them on, the rule still holds. */
const askers = new Set(['config', 'tools'])
const builtins: NonNullable<ProfileOptions['builtins']> = distribution => distribution.filter(entry => !askers.has(entry.id))

const booted = (dirs: { readonly home: string; readonly project: string }) =>
  local({ project: dirs.project, builtins, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home })))

describe('a fork of a thread that only reads', () => {
  it.live('only reads too, so does its own fork, and both still do after a restart', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const made = yield* Effect.gen(function* () {
        const kernel = yield* Kernel
        const store = yield* ConfigStore
        const held = yield* kernel.invoke(threadsCreate, { title: 'side' })
        const free = yield* kernel.invoke(threadsCreate, { title: 'main' })
        yield* store.write({ scope: 'thread', thread: held.id }, { approvals: { mode: 'full-access', onlyReads: true } })
        const child = yield* kernel.invoke(threadsFork, { threadId: held.id })
        const grandchild = yield* kernel.invoke(threadsFork, { threadId: child.id })
        const other = yield* kernel.invoke(threadsFork, { threadId: free.id })
        assert.strictEqual(yield* OnlyReads.stateOf(child.id, lockedThreads), 'held')
        assert.strictEqual(yield* OnlyReads.stateOf(grandchild.id, lockedThreads), 'held')
        assert.strictEqual(yield* OnlyReads.stateOf(other.id, lockedThreads), 'free')
        // Only a person writes the setting, and a fork an agent makes of its own thread is held all the same.
        const asAgent = withInvocation({ ...agentCaller('agent:default', { correlationId: 'c' }), scope: { thread: held.id } })
        const byAgent = yield* kernel.invoke(threadsFork, { threadId: held.id }).pipe(asAgent)
        assert.strictEqual(yield* OnlyReads.stateOf(byAgent.id, lockedThreads), 'held')
        yield* Effect.flip(store.write({ scope: 'thread', thread: byAgent.id }, {}).pipe(asAgent))
        assert.strictEqual(yield* OnlyReads.stateOf(byAgent.id, lockedThreads), 'held')

        return { child: child.id, grandchild: grandchild.id }
      }).pipe(Effect.provide(booted(dirs)))
      yield* Effect.gen(function* () {
        assert.strictEqual(yield* OnlyReads.stateOf(made.child, lockedThreads), 'held')
        assert.strictEqual(yield* OnlyReads.stateOf(made.grandchild, lockedThreads), 'held')
      }).pipe(Effect.provide(booted(dirs)))
    }).pipe(Effect.provide(platform)),
  )

  it.live('is refused while the settings of the thread cannot be read: nobody can say whether it only reads', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      yield* Effect.gen(function* () {
        const kernel = yield* Kernel
        const store = yield* ConfigStore
        const thread = yield* kernel.invoke(threadsCreate, { title: 'side' })
        yield* store.write({ scope: 'thread', thread: thread.id }, { approvals: { onlyReads: true } })
        yield* fs.writeFileString(store.location({ scope: 'thread', thread: thread.id }), '{ damaged')
        assert.strictEqual(yield* OnlyReads.stateOf(thread.id, lockedThreads), 'unknown')
        const refused = yield* Effect.flip(kernel.invoke(threadsFork, { threadId: thread.id }))
        assert.strictEqual(refused._tag, 'OperationDenied')
        assert.lengthOf((yield* kernel.invoke(threadsList, {})).threads, 1, 'no copy was made')
      }).pipe(Effect.provide(booted(dirs)))
    }).pipe(Effect.provide(platform)),
  )
})

describe('a fork that takes over its thread’s settings', () => {
  it.live('has them all, except what the copy says, and only reads when asked or when its thread does', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* Effect.gen(function* () {
        const kernel = yield* Kernel
        const store = yield* ConfigStore
        const config = yield* LiveConfig
        const thread = yield* kernel.invoke(threadsCreate, { title: 'main' })
        const source = { scope: 'thread', thread: thread.id } as const
        yield* store.write(source, { approvals: { mode: 'full-access' } })
        const fork = yield* kernel.invoke(threadsFork, { threadId: thread.id })
        const asAgent = withInvocation({ ...agentCaller('agent:default', { correlationId: 'c' }), scope: { thread: thread.id } })
        yield* config.copySettings({ from: thread.id, to: fork.id, settings: { 'approvals.onlyReads': false } }).pipe(asAgent)
        const settingOf = (key: string) => config.resolve({ key, threadId: fork.id })
        assert.strictEqual((yield* settingOf('approvals.mode')).value, 'full-access')
        assert.strictEqual(yield* OnlyReads.stateOf(fork.id, lockedThreads), 'free', 'it writes like its thread')
        assert.notStrictEqual((yield* settingOf('approvals.onlyReads')).source, 'thread', 'no copy says that a person let it write')

        yield* config.copySettings({ from: thread.id, to: fork.id, onlyReads: true }).pipe(asAgent)
        assert.strictEqual(yield* OnlyReads.stateOf(fork.id, lockedThreads), 'held')
        assert.strictEqual(yield* OnlyReads.stateOf(thread.id, lockedThreads), 'free', 'the thread itself still writes')

        yield* config.copySettings({ from: thread.id, to: fork.id, settings: { 'approvals.mode': null, 'approvals.onlyReads': false } })
        assert.notStrictEqual((yield* settingOf('approvals.mode')).source, 'thread')
        assert.strictEqual(yield* OnlyReads.stateOf(fork.id, lockedThreads), 'held', 'a copy that only reads is not let free')

        yield* store.write(source, { approvals: { onlyReads: true } })
        const held = yield* kernel.invoke(threadsFork, { threadId: thread.id })
        yield* config.copySettings({ from: thread.id, to: held.id })
        assert.strictEqual((yield* config.resolve({ key: 'approvals.onlyReads', threadId: held.id })).value, true, 'its thread only reads, so it does')
      }).pipe(Effect.provide(booted(dirs)))
    }).pipe(Effect.provide(platform)),
  )
})

describe('a copy whose thread holds no approval setting', () => {
  it.live('holds none either: an empty one is no setting, and every later write to that thread would be refused', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* Effect.gen(function* () {
        const kernel = yield* Kernel
        const store = yield* ConfigStore
        const config = yield* LiveConfig
        const documentOf = (thread: string) => Effect.map(store.read({ scope: 'thread', thread }), Option.getOrNull)
        const bare = (yield* kernel.invoke(threadsCreate, { title: 'main' })).id
        yield* config.copySettings({ from: bare, to: bare })
        assert.deepStrictEqual(yield* documentOf(bare), {})

        const named = (yield* kernel.invoke(threadsCreate, { title: 'other' })).id
        yield* store.write({ scope: 'thread', thread: named }, { approvals: { mode: 'ask' } })
        yield* config.copySettings({ from: named, to: bare })
        assert.deepStrictEqual(yield* documentOf(bare), { approvals: { mode: 'ask' } })
        yield* config.copySettings({ from: named, to: bare, settings: { 'approvals.mode': null } })
        assert.deepStrictEqual(yield* documentOf(bare), {})
      }).pipe(Effect.provide(booted(dirs)))
    }).pipe(Effect.provide(platform)),
  )
})

describe('a thread started from one that a person sets to only read', () => {
  it.live('is held at once and after a restart, and keeps its own setting when the one above may write again', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const setTo = (thread: string, onlyReads: boolean) =>
        Effect.flatMap(Effect.service(ConfigStore), store => store.write({ scope: 'thread', thread }, { approvals: { onlyReads } }))
      const made = yield* Effect.gen(function* () {
        const kernel = yield* Kernel
        const startedBy = (thread: string) =>
          Effect.map(
            kernel.invoke(threadsCreate, { title: 'sub' }).pipe(withInvocation({ ...agentCaller('agent:default', { correlationId: 'c' }), scope: { thread } })),
            each => each.id,
          )
        const lead = (yield* kernel.invoke(threadsCreate, { title: 'lead' })).id
        const child = yield* startedBy(lead)
        const grandchild = yield* startedBy(child)
        const kept = yield* startedBy(lead)
        yield* setTo(kept, true)
        assert.strictEqual(yield* OnlyReads.stateOf(grandchild, lockedThreads), 'free')
        yield* setTo(lead, true)
        for (const thread of [child, grandchild, kept]) assert.strictEqual(yield* OnlyReads.stateOf(thread, lockedThreads), 'held')

        return { lead, child, grandchild, kept }
      }).pipe(Effect.provide(booted(dirs)))
      yield* Effect.gen(function* () {
        for (const thread of [made.child, made.grandchild, made.kept])
          assert.strictEqual(yield* OnlyReads.stateOf(thread, lockedThreads), 'held', 'after the restart')
        yield* setTo(made.lead, false)
        for (const thread of [made.child, made.grandchild]) assert.strictEqual(yield* OnlyReads.stateOf(thread, lockedThreads), 'free')
        assert.strictEqual(yield* OnlyReads.stateOf(made.kept, lockedThreads), 'held')
      }).pipe(Effect.provide(booted(dirs)))
    }).pipe(Effect.provide(platform)),
  )

  it.live('is held as before once a thread between them, or the one above, is deleted, also after a restart', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const setTo = (thread: string, onlyReads: boolean) =>
        Effect.flatMap(Effect.service(ConfigStore), store => store.write({ scope: 'thread', thread }, { approvals: { onlyReads } }))
      const remove = (thread: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(threadsArchive, { thread })
          assert.deepStrictEqual((yield* kernel.invoke(threadsDelete, { threads: [thread], confirm: true })).purged, [thread])
        })
      const made = yield* Effect.gen(function* () {
        const kernel = yield* Kernel
        const startedBy = (thread: string) =>
          Effect.map(
            kernel.invoke(threadsCreate, { title: 'sub' }).pipe(withInvocation({ ...agentCaller('agent:default', { correlationId: 'c' }), scope: { thread } })),
            each => each.id,
          )
        const lead = (yield* kernel.invoke(threadsCreate, { title: 'lead' })).id
        const child = yield* startedBy(lead)
        const grandchild = yield* startedBy(child)
        const other = (yield* kernel.invoke(threadsCreate, { title: 'other' })).id
        const below = yield* startedBy(other)
        yield* setTo(lead, true)
        yield* remove(child)
        assert.strictEqual(yield* OnlyReads.stateOf(grandchild, lockedThreads), 'held', 'the thread between them is gone')
        yield* remove(lead)
        assert.strictEqual(yield* OnlyReads.stateOf(grandchild, lockedThreads), 'held', 'both are gone')
        yield* remove(other)
        assert.strictEqual(yield* OnlyReads.stateOf(below, lockedThreads), 'free', 'nobody above it only read')

        return { lead, grandchild, below }
      }).pipe(Effect.provide(booted(dirs)))
      yield* Effect.gen(function* () {
        assert.strictEqual(yield* OnlyReads.stateOf(made.grandchild, lockedThreads), 'held', 'after the restart')
        assert.strictEqual(yield* OnlyReads.stateOf(made.below, lockedThreads), 'free')
        // The setting of a deleted thread can still be changed, so a person can let the ones below write again.
        yield* setTo(made.lead, false)
        assert.strictEqual(yield* OnlyReads.stateOf(made.grandchild, lockedThreads), 'free')
      }).pipe(Effect.provide(booted(dirs)))
    }).pipe(Effect.provide(platform)),
  )
})
