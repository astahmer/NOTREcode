import { assert, describe, it } from '@effect/vitest'
import { defaultAgentCatalog } from '@maocode/agent-loop/settings'
import { serverCapabilities } from '@maocode/capability-builtins'
import { devAgent, webBuiltins } from '../src/server/profile.ts'

/**
 * The web dev entry is what a scratch instance serves, and `mao plugins list` on that home reads the CLI's defaults:
 * when the two profiles turn on different capabilities, the CLI lists a plugin (watchtower) the page never loads
 * (dogfood 2026-12-05 evening #10).
 */
describe('the web dev profile', () => {
  it('turns on every capability a `mao serve` server turns on', () => {
    const enabled = new Set(
      webBuiltins({ scriptedTurns: undefined, project: '/scratch/project', coreTools: false }).flatMap(entry => (entry.enabledByDefault ? [entry.id] : [])),
    )
    assert.isTrue(enabled.has('watchtower'), 'watchtower, which `mao plugins list` names enabled, loads on the page too')
    const ids = new Set(webBuiltins({ scriptedTurns: undefined, project: '/scratch/project', coreTools: false }).map(entry => entry.id))
    const missing = serverCapabilities.filter(capability => ids.has(capability) && !enabled.has(capability))
    assert.deepStrictEqual(missing, [], 'no capability the server loads is off in the dev entry')
  })

  it("keeps the default agent's catalog, so a scratch agent reaches a plugin's tools through tools_search as on `mao serve`", () => {
    // An agent that names its `tools` gets no catalog unless it names one too: the dev agent then had no tools_search,
    // and a scripted `whiteboard_draw` call on a scratch instance was refused as a tool the turn did not offer.
    assert.deepStrictEqual(devAgent(false).deferredTools, defaultAgentCatalog)
    assert.include(defaultAgentCatalog, '@exposed')
  })
})
