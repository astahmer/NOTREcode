import { assert, describe, it } from '@effect/vitest'
import { applyHotUpdate, HotUpdate } from '../src/serve-restart.ts'
import { Schema } from 'effect'

const change = {
  at: 1_797_888_000_000,
  kind: 'plugin' as const,
  what: '@notrecode/launcher',
  file: 'plugins/launcher/src/ui-metadata.ts',
  result: 'reloaded' as const,
  detail: '120 ms',
}

describe('the hot update state', () => {
  it('keeps the last change through a web rebuild’s phase, and replaces it when a new change is reported', () => {
    const idle = applyHotUpdate({ phase: 'idle', problem: null, last: null }, { last: change })
    assert.deepStrictEqual(idle, { phase: 'idle', problem: null, last: change })
    const updating = applyHotUpdate(idle, { phase: 'updating', problem: null })
    assert.deepStrictEqual(updating, { phase: 'updating', problem: null, last: change })
    const failed = applyHotUpdate(updating, { phase: 'failed', problem: 'build failed' })
    assert.deepStrictEqual(failed, { phase: 'failed', problem: 'build failed', last: change })
    const next = { ...change, kind: 'web' as const, what: 'Web UI', file: null, result: 'built' as const, detail: '840 ms' }
    assert.deepStrictEqual(applyHotUpdate(failed, { phase: 'idle', problem: null, last: next }), {
      phase: 'idle',
      problem: null,
      last: next,
    })
  })

  it('decodes the last change with its plugin or file and result', () => {
    const decoded = Schema.decodeUnknownSync(HotUpdate)({ phase: 'idle', problem: null, last: change })
    assert.deepStrictEqual(decoded.last, change)
    assert.strictEqual(decoded.last?.result, 'reloaded')
  })
})
