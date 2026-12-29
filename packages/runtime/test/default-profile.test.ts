import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect } from 'effect'
import { assert, describe, it } from '@effect/vitest'
import { distributionBuiltins } from '../src/builtins.ts'
import { distributionProfile } from '../src/config.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

/**
 * The profile a release ships is the out-of-box experience: the base layer under every installation, every user
 * profile and every project. It is neutral (no account, theme or person), mostly minimal (the daily core, not the
 * full kit), and the plugins it keeps off are off for a reason a stranger would agree with: they need another person,
 * another machine, an AI account, or they spend money or run foreign code.
 */
const switches = distributionProfile.document.config?.plugins?.builtin ?? {}

/** Whether the shipped default loads `id`: an explicit switch wins, then the entry's own default. */
const on = (id: string) => switches[id]?.enabled ?? builtinPlugins.find(entry => entry.id === id)?.enabledByDefault === true

describe('the shipped default profile', () => {
  it('is the neutral standard set, not one person’s profile', () => {
    const document = distributionProfile.document
    assert.strictEqual(document.name, 'standard')
    // Accounts, a theme and a layout are a person's; the runtime refuses accounts in a committed document anyway.
    assert.isUndefined(document.accounts)
    assert.isUndefined(document.theme)
    assert.isUndefined(document.layout)
    assert.isUndefined(document.extends)
    assert.isUndefined(document.use)
  })

  it('keeps the whole daily core on: chat, threads, runs, files and the web panels', () => {
    for (const id of [
      'threads',
      'runs',
      'inbox',
      'notification-routing',
      'mcp',
      'usage',
      'decisions',
      'health',
      'agent-presets',
      'agents',
      'skills',
      'web',
      'web-app',
      'web-auth',
      'server-clients',
      'tui-mcp',
      'themes',
      'ui-host',
      'docklayout',
      'timestamps',
      'activity',
      'catch-up',
      'side-chat',
      'leftovers',
      'doctor',
      'toolchain',
      'backup',
      'disk',
      'artifacts',
      'secrets',
      'secret-stores',
      'plans',
      'goals',
      'reviews',
      'delegation',
      'workflows',
      'annotations',
      'comments',
      'compositions',
      'diagrams',
      'keep-awake',
      'self-improve',
      'host-open',
      'project-scripts',
      // Land arrives through `landing.enqueue`, which only this plugin implements: off, a fresh install could not land.
      'integration-queue',
    ])
      assert.isTrue(on(id), `${id} is part of the daily core`)
  })

  it('keeps off what needs another person, another machine, an account or money', () => {
    for (const id of ['presence', 'tunnel', 'vision'])
      assert.isFalse(on(id), `${id} needs another person, host or account, so the shipped default keeps it off`)
    // The owner's inbox hears sign-in requests and guest links redeem only through members and invites.
    for (const id of ['members', 'invites']) assert.isTrue(on(id), `${id} backs sign-in and guest links, so the shipped default keeps it on`)
    // It lets an agent drive a person's page, so it waits for that person's switch.
    assert.isFalse(on('webmcp'), 'webmcp is off until a person turns it on')
    // Names in drafts reads the page and the file list: off until a person turns it on (owner, 2026-12-28).
    assert.isFalse(on('draft-names'), 'draft-names is off until a person turns it on')
    for (const id of [
      'swarm',
      'evals',
      'chat-bridge',
      'pairing',
      'relay',
      'carrier-lan',
      'carrier-iroh',
      'tailscale',
      'pools',
      'federation-discovery',
      'pr-steward',
      'share-links',
      'portals',
      'team',
      'drop',
      'secret-sharing',
      'secret-vaults',
    ])
      assert.isFalse(on(id), `${id} stays off out of the box`)
  })

  it('names only built-ins this build declares, in one boot order', () => {
    const declared = new Set(builtinPlugins.map(entry => entry.id))
    const named = Object.keys(switches)
    assert.isAtLeast(named.length, 1)
    assert.deepStrictEqual(
      named.filter(id => !declared.has(id)),
      [],
      'an id the profile names that no entry declares is a broken distribution',
    )
    assert.deepStrictEqual(new Set(named).size, named.length, 'one entry per built-in: the keys of this record are the boot order')
  })
})
