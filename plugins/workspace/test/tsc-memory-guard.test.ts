import { assert, describe, it } from '@effect/vitest'
import { uncappedTscOf } from '../src/tsc-memory-guard.ts'

describe('uncappedTscOf', () => {
  it('refuses tsc started without GOMEMLIMIT, directly or through a package runner', () => {
    assert.strictEqual(uncappedTscOf('npx tsc --noEmit -p tsconfig.json'), 'npx tsc --noEmit -p tsconfig.json')
    assert.strictEqual(uncappedTscOf('pnpm exec tsc --noEmit -p .'), 'pnpm exec tsc --noEmit -p .')
    assert.strictEqual(uncappedTscOf('pnpm -C plugins/disk exec tsc -p .'), 'pnpm -C plugins/disk exec tsc -p .')
    assert.strictEqual(uncappedTscOf('./node_modules/.bin/tsc -p tsconfig.json'), './node_modules/.bin/tsc -p tsconfig.json')
    assert.strictEqual(uncappedTscOf('timeout 300 node_modules/.bin/tsc -p plugins/fleet'), 'timeout 300 node_modules/.bin/tsc -p plugins/fleet')
    assert.strictEqual(uncappedTscOf('cd plugins/disk && npx oxlint src 2>&1 | tail -2; npx tsc --noEmit -p . 2>&1 | rg error'), 'npx tsc --noEmit -p . 2>&1')
    assert.strictEqual(uncappedTscOf('(npx tsc -w --noEmit -p .tmp/x/tsconfig.json > log 2>&1 &)'), 'npx tsc -w --noEmit -p .tmp/x/tsconfig.json > log 2>&1 &)')
  })

  it('allows tsc capped on its own segment or exported earlier on the line', () => {
    assert.strictEqual(uncappedTscOf('GOMEMLIMIT=4GiB npx tsc --noEmit -p plugins/disk'), undefined)
    assert.strictEqual(uncappedTscOf('timeout 300 env GOMEMLIMIT=4GiB node_modules/.bin/tsc -p .'), undefined)
    assert.strictEqual(uncappedTscOf('export GOMEMLIMIT=4GiB; npx tsc -p plugins/disk | tail -3'), undefined)
  })

  it('allows commands that only mention tsc or only ask it a question', () => {
    assert.strictEqual(uncappedTscOf('npx tsc --version'), undefined)
    assert.strictEqual(uncappedTscOf('rg "tsc --noEmit" AGENTS.md'), undefined)
    assert.strictEqual(uncappedTscOf('node --run typecheck'), undefined)
    assert.strictEqual(uncappedTscOf('pnpm exec tsrs --noEmit -p .'), undefined)
    assert.strictEqual(uncappedTscOf('GOMEMLIMIT=lots npx tsrs -p .'), undefined)
  })

  it('a limit on one segment does not cap a later one', () => {
    assert.strictEqual(uncappedTscOf('GOMEMLIMIT=4GiB npx tsc -p a && npx tsc -p b'), 'npx tsc -p b')
  })
})
