import { assert, describe, it } from '@effect/vitest'
import { ServerPriority } from '@notrecode/runtime-contracts/server-priority'
import { servePriority } from '../src/serve-priority.ts'

/**
 * A server keeps the priority of the shell that typed it, and nobody but root can raise it again: on 2026-12-24 a restart
 * typed in an agent's shell left the owner's server behind every build. The table below is the whole rule; the starts
 * themselves are in `serve-priority.system.test.ts`.
 */
const at = (niceness: number | undefined) => ({ niceness, idleClass: false })
const typed = { standing: at(10), allowed: false, successor: false, unattended: false, ownHome: true }

describe('a serve typed in a lowered shell', () => {
  it('is refused on the person\u2019s own home', () => {
    assert.strictEqual(servePriority.decide(typed), 'refuse')
    assert.strictEqual(servePriority.decide({ ...typed, standing: at(1) }), 'refuse')
  })

  it('starts with a warning when it is asked for, or when refusing would leave the home without a server', () => {
    assert.strictEqual(servePriority.decide({ ...typed, allowed: true }), 'warn')
    assert.strictEqual(servePriority.decide({ ...typed, successor: true }), 'warn')
    assert.strictEqual(servePriority.decide({ ...typed, unattended: true }), 'warn')
    assert.strictEqual(servePriority.decide({ ...typed, ownHome: false }), 'warn')
  })

  it('starts with a warning on a machine that lowers every `node` itself: no other terminal would help, only its rule', () => {
    const standing = { niceness: 16, idleClass: true }
    assert.strictEqual(servePriority.decide({ ...typed, standing }), 'warn')
    assert.strictEqual(servePriority.decide({ ...typed, standing: { niceness: 0, idleClass: true } }), 'warn')
    assert.include(ServerPriority.hint(standing, 'notre'), 'ananicy')
    assert.notInclude(ServerPriority.hint(standing, 'notre'), 'your own terminal')
  })

  it('says nothing at a normal or raised priority, or where the OS does not tell', () => {
    for (const niceness of [0, -5, undefined]) assert.strictEqual(servePriority.decide({ ...typed, standing: at(niceness) }), 'normal')
  })
})
