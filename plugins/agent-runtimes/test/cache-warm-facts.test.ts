import { assert, describe, it } from '@effect/vitest'
import { Option } from 'effect'
import { readCacheWarm } from '../src/cache-warm-facts.ts'

/**
 * The facts a keep-warm ping rebuilds its launch from: a record written by a turn reads back the same, and a record that
 * lacks one of the required parts reads as none, so a restart skips it rather than guessing.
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
  cachedAt: 1_000,
}

describe('cache-warm facts', () => {
  it('reads back a record a turn wrote', () => {
    const read = readCacheWarm(written)
    assert.isTrue(Option.isSome(read))
    assert.strictEqual(Option.getOrThrow(read).sessionId, 'session-1')
    assert.deepStrictEqual(Option.getOrThrow(read).directories, ['/extra'])
  })

  it('a record without the code-mode field reads as the normal list, and one with it as code mode', () => {
    assert.isUndefined(Option.getOrThrow(readCacheWarm(written)).codeMode)
    assert.strictEqual(Option.getOrThrow(readCacheWarm({ ...written, codeMode: true })).codeMode, true)
  })

  it('reads a record without a required part as none', () => {
    const { sessionId: _sessionId, ...lacking } = written
    assert.isTrue(Option.isNone(readCacheWarm(lacking)))
  })
})
