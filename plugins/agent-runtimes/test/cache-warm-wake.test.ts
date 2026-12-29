import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option } from 'effect'
import { type CacheWarmFacts, readCacheWarm } from '../src/cache-warm-facts.ts'
import { CacheWarmLaunch } from '../src/cache-warm-launch.ts'
import { plainLaunch } from '../src/launch-files.ts'
import { claudeCodeProtocol } from '../src/protocols.ts'
import { isLaunchOf, wakeFactsOf } from '../src/cache-warm-wake.ts'

/**
 * A wake turn carries on the facts of the turn that started its CLI session: under its own run, with what it measured, and
 * with the first launch kept in `launchedBy` (the input its appended text is read from). A chain of wakes keeps that first
 * launch. A wake that measured no size, or knows no limit, says so: the launch's reading is older than its session.
 */
const written = {
  agent: 'claude-code',
  threadId: 'thread-1',
  runId: 'run-1',
  user: { id: 'person-1', kind: 'human' },
  account: 'work',
  project: 'project-1',
  sessionId: 'session-1',
  cwd: '/project',
  approvalMode: 'full-access',
  editsAllowed: false,
  isolation: null,
  ownsHome: false,
  directories: ['/extra'],
  onlyReads: null,
  toolList: null,
  presetSignature: null,
  agentPreset: null,
  model: 'claude-opus-5-6',
  effort: null,
  askPermission: false,
  askQuestion: false,
  askCall: false,
  askMissed: false,
  gatewayRunId: true,
  instructionsRun: true,
  appendedHash: 'abc',
  session: { inputTokens: 1, outputTokens: 2, cachedTokens: 3, costMicros: 4 },
  promptTokens: 60000,
  compactAt: 150000,
  cachedAt: 1_000,
}

const measured = (runId: string, cachedAt: number) => ({
  runId,
  session: { inputTokens: 5, outputTokens: 6, cachedTokens: 7, costMicros: 8 },
  promptTokens: 61000,
  compactAt: undefined,
  cachedAt,
})

const launch = Option.getOrThrow(readCacheWarm(written))

describe('which journaled facts a wake turn resumes', () => {
  it('match the same session in the same account', () => {
    assert.isTrue(isLaunchOf(launch, { sessionId: 'session-1', account: 'work' }))
  })

  it('do not match another session of the same account', () => {
    assert.isFalse(isLaunchOf(launch, { sessionId: 'session-2', account: 'work' }))
  })

  it('do not match the same session in another account', () => {
    assert.isFalse(isLaunchOf(launch, { sessionId: 'session-1', account: 'acct-2' }))
  })
})

describe('the facts a wake turn journals', () => {
  it('carry the launch on under the wake run, keeping the launching run in launchedBy', () => {
    const wake = wakeFactsOf(launch, measured('wake-1', 9_000))
    assert.strictEqual(wake.runId, 'wake-1')
    assert.strictEqual(wake.launchedBy, 'run-1')
    assert.strictEqual(wake.sessionId, 'session-1')
    assert.strictEqual(wake.account, 'work')
    assert.strictEqual(wake.cachedAt, 9_000)
    assert.strictEqual(wake.promptTokens, 61000)
  })

  it('carry the launch’s output cap and its folder on, so a wake pings with the same --add-dir and hook', () => {
    const capped = Option.getOrThrow(readCacheWarm({ ...written, outputCap: { cap: 8000, folder: '/home/output-cap/thread-1' } }))
    const wake = wakeFactsOf(capped, measured('wake-1', 9_000))
    assert.deepStrictEqual(wake.outputCap, { cap: 8000, folder: '/home/output-cap/thread-1' })
  })

  it('carry the launch’s skill names on, so a wake pings with the same overrides its session has', () => {
    const named = Option.getOrThrow(readCacheWarm({ ...written, skillNamesOnly: true }))
    assert.strictEqual(wakeFactsOf(named, measured('wake-1', 9_000)).skillNamesOnly, true)
    assert.isUndefined(wakeFactsOf(launch, measured('wake-1', 9_000)).skillNamesOnly, 'a session started without the names pings without them')
  })

  it.effect('the keep-warm ping is launched with the names its session was launched with, and without them otherwise', () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem
      const pingOf = (facts: CacheWarmFacts) =>
        CacheWarmLaunch.request(
          {
            binary: 'claude',
            args: [],
            protocol: claudeCodeProtocol,
            localLaunch: Effect.succeed(plainLaunch),
            launchPriority: null,
            keeperHome: null,
            mcpGateway: undefined,
            fileSystem,
          },
          facts,
          { environment: {}, appended: '' },
        )
      assert.strictEqual((yield* pingOf(Option.getOrThrow(readCacheWarm({ ...written, skillNamesOnly: true })))).skillNamesOnly, true)
      assert.isUndefined((yield* pingOf(launch)).skillNamesOnly)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it('carry the launch’s code-mode list on, so a wake pings with the one listed tool', () => {
    const coded = Option.getOrThrow(readCacheWarm({ ...written, codeMode: true }))
    assert.strictEqual(wakeFactsOf(coded, measured('wake-1', 9_000)).codeMode, true)
  })

  it('keep the first launch through a chain of wakes', () => {
    const first = wakeFactsOf(launch, measured('wake-1', 9_000))
    const second = wakeFactsOf(first, measured('wake-2', 12_000))
    assert.strictEqual(second.runId, 'wake-2')
    assert.strictEqual(second.launchedBy, 'run-1')
  })

  it('never take the launch’s size or limit for the wake’s own', () => {
    const wake = wakeFactsOf(launch, { ...measured('wake-1', 9_000), promptTokens: undefined })
    assert.strictEqual(wake.promptTokens, 0, 'not measured')
    assert.isUndefined(wake.compactAt)
  })

  it('take the wake reading and its compaction point when it measured them', () => {
    const wake = wakeFactsOf(launch, { ...measured('wake-1', 9_000), compactAt: 170000 })
    assert.strictEqual(wake.promptTokens, 61000)
    assert.strictEqual(wake.compactAt, 170000)
  })
})
