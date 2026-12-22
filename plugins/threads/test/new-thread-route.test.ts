// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { vi } from 'vitest'
import { newThreadRouteKey } from '../src/ui/new-thread-route.ts'

/**
 * What this browser's new threads start on is published to the plugins that read it (`composerSeat.newThread`, a backlog
 * item's Start agent) as the threads plugin's page module loads — a reload that shows no new-thread page still tells them,
 * as the shell's boot read did before the pick moved here (4c-seams).
 */

const pick = { agent: 'codex', model: 'codex/gpt-6-sol', effort: 'high', account: 'codex-work', accountName: 'Codex Work' }

/** A page start: the modules load once, against what this browser keeps. */
const loaded = async () => {
  vi.resetModules()
  await import('../src/ui/new-thread-route.ts')
  const { composerSeat } = await import('@notrecode/web-plugin/composer-route')

  return composerSeat
}

describe('the model this browser keeps for its new threads', () => {
  it('reaches a plugin that reads it as the page loads, before any new-thread page opens', async () => {
    globalThis.localStorage.setItem(newThreadRouteKey, JSON.stringify(pick))
    const composerSeat = await loaded()
    assert.deepStrictEqual(composerSeat.newThread.current(), pick, 'a reload that shows no new-thread page still publishes it')
    globalThis.localStorage.removeItem(newThreadRouteKey)
  })

  it('is null for a plugin reading it once nothing is kept, or the stored one no longer decodes', async () => {
    globalThis.localStorage.removeItem(newThreadRouteKey)
    assert.isNull((await loaded()).newThread.current())
    globalThis.localStorage.setItem(newThreadRouteKey, JSON.stringify({ model: 42 }))
    assert.isNull((await loaded()).newThread.current(), 'a stored value of another shape reads as none')
    globalThis.localStorage.removeItem(newThreadRouteKey)
  })
})
