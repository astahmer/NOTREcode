import { Effect } from 'effect'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { defaultAgentCatalog, defaultTools } from '@notrecode/agent-loop/settings'
import { builtin, distributionBuiltins, ServerStarts } from '@notrecode/runtime'
import { Schema } from 'effect'
import { devAgent, webBuiltins } from '../src/server/profile.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

/**
 * The web dev entry is what a scratch instance serves, and `notre plugins list` on that home reads the CLI's defaults:
 * when the two profiles turn on different capabilities, the CLI lists a plugin (watchtower) the page never loads
 * (dogfood 2026-12-05 evening #10).
 */
describe('the web dev profile', () => {
  it('turns on every entry a `notre serve` server turns on', () => {
    const enabled = new Set(
      webBuiltins({ scriptedTurns: undefined, project: '/scratch/project' })(builtinPlugins).flatMap(entry => (entry.enabledByDefault ? [entry.id] : [])),
    )
    assert.isTrue(enabled.has('watchtower'), 'watchtower, which `notre plugins list` names enabled, loads on the page too')
    const ids = new Set(webBuiltins({ scriptedTurns: undefined, project: '/scratch/project' })(builtinPlugins).map(entry => entry.id))
    const missing = ServerStarts.ids(builtinPlugins, { project: true }).filter(id => ids.has(id) && !enabled.has(id))
    assert.deepStrictEqual(missing, [], 'no capability the server loads is off in the dev entry')
  })

  it('keeps the entries that read the project off when it serves none (the dev app without --project)', () => {
    const enabled = new Set(
      webBuiltins({ scriptedTurns: undefined, project: null })(builtinPlugins).flatMap(entry => (entry.enabledByDefault ? [entry.id] : [])),
    )
    assert.deepStrictEqual(
      builtinPlugins.flatMap(entry => (entry.startsOnServer === 'with-project' && enabled.has(entry.id) ? [entry.id] : [])),
      [],
    )
    assert.isTrue(enabled.has('workspace'), 'thread workspaces stay: each thread names its own folder')
  })

  it('starts what each entry declares with startsOnServer, with no list naming it (w3h8vn5r)', () => {
    // A built-in from outside this repository says by its own entry that it starts on a server: no list in the runtime
    // or the web app names it, yet the page turns it on, and a page without a project leaves a project reader off.
    const declared = (id: string, startsOnServer: 'always' | 'with-project') =>
      builtin({ id, description: id, enabledByDefault: false, startsOnServer, config: Schema.Struct({}), load: async () => [] })
    const listed = [...builtinPlugins, declared('outside-always', 'always'), declared('outside-project', 'with-project')]
    const enabledOn = (project: string | null) =>
      new Set(webBuiltins({ scriptedTurns: undefined, project })(listed).flatMap(entry => (entry.enabledByDefault ? [entry.id] : [])))
    const withProject = enabledOn('/scratch/project')
    const without = enabledOn(null)
    assert.isTrue(withProject.has('outside-always') && withProject.has('outside-project'))
    assert.isTrue(without.has('outside-always'))
    assert.isFalse(without.has('outside-project'), 'a project reader stays off on a page that serves no project')
  })

  it("keeps the default agent's catalog, so a scratch agent reaches a plugin's tools through tools_search as on `notre serve`", () => {
    // An agent that names its `tools` gets no catalog unless it names one too: the dev agent then had no tools_search,
    // and a scripted `whiteboard_draw` call on a scratch instance was refused as a tool the turn did not offer.
    assert.deepStrictEqual(devAgent().deferredTools, defaultAgentCatalog)
    assert.include(defaultAgentCatalog, '@exposed')
  })

  it('offers the tools a `notre serve` agent starts with, so a scripted fs or shell call runs on the scratch entry', () => {
    // The demo tools alone left `shell_run` out of the model call: a scripted turn on the scratch entry got
    // "unknown tool shell_run", while the same turn on `notre serve` ran it. One list, so the two never drift again.
    assert.deepStrictEqual(devAgent().tools, [
      ...defaultTools,
      'demo.write',
      'demo.notify',
      'goals.get',
      'goals.create',
      'goals.complete',
      'goals.block',
      'goals.extend',
    ])
    assert.include(devAgent().tools, 'shell.run')
  })
})
