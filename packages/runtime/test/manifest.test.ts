import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect } from 'effect'
import { assert, describe, it } from '@effect/vitest'
import { Cause, Exit, Schema } from 'effect'
import { PluginTag } from '@notrecode/runtime-contracts/plugin-tag'
import { SettingsCategory } from '@notrecode/runtime-contracts/settings-category'
import { distributionBuiltins } from '../src/builtins.ts'
import { PluginManifest, requiredPlugins } from '../src/manifest.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

const decode = (value: Schema.Json) => Schema.decodeUnknownExit(PluginManifest)(value, { onExcessProperty: 'error', errors: 'all' })

const failureMessage = (value: Schema.Json): string => {
  const exit = decode(value)
  assert.isTrue(Exit.isFailure(exit), `expected a decode failure for ${JSON.stringify(value)}`)
  return Exit.isFailure(exit) ? Cause.pretty(exit.cause) : ''
}

describe('PluginManifest requirements', () => {
  it('accepts a plugin id with a version, a plugin API range, resources and a placement', () => {
    const exit = decode({
      id: 'greeter',
      version: '0.1.0',
      requires: {
        plugins: ['threads', { id: 'greeter-fan', version: '^1.2' }],
        notrecode: '^1',
        resources: { binaries: ['git'], env: ['GITHUB_TOKEN'], memoryMb: 512 },
      },
      placement: 'worker',
    })
    assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : '')
  })

  it('accepts a manifest with no requirements at all', () => {
    assert.isTrue(Exit.isSuccess(decode({ id: 'plain' })))
  })

  it('rejects a plugin dependency whose version is not a range, naming the range', () => {
    assert.include(failureMessage({ id: 'g', requires: { plugins: [{ id: 'fan', version: 'abc' }] } }), 'version range')
  })

  it('rejects a plugin API range that is not a range', () => {
    assert.include(failureMessage({ id: 'g', requires: { notrecode: 'nope' } }), 'version range')
  })

  it('rejects an env var name that is not an identifier', () => {
    assert.include(failureMessage({ id: 'g', requires: { resources: { env: ['lower-case-bad'] } } }), 'environment variable name')
  })

  it('rejects a zero or fractional memory requirement', () => {
    assert.isTrue(Exit.isFailure(decode({ id: 'g', requires: { resources: { memoryMb: 0 } } })))
    assert.isTrue(Exit.isFailure(decode({ id: 'g', requires: { resources: { memoryMb: 1.5 } } })))
  })

  it('rejects an unknown placement', () => {
    assert.include(failureMessage({ id: 'g', placement: 'cloud' }), 'placement')
  })
})

describe('requiredPlugins', () => {
  it('turns ids and ranges into one shape', () => {
    const manifest = decode({ id: 'g', requires: { plugins: ['threads', { id: 'greeter', version: '^1.2' }] } })
    assert.isTrue(Exit.isSuccess(manifest))
    if (!Exit.isSuccess(manifest)) return
    assert.deepStrictEqual(requiredPlugins(manifest.value), [
      { id: 'threads', range: undefined },
      { id: 'greeter', range: '^1.2' },
    ])
  })
})

const budgetCommand = {
  path: ['budgets', 'set'],
  summary: 'Create a budget, or change one.',
  module: './cli/budgets',
  export: 'set',
  operations: ['budgets.get', 'budgets.set'],
  capabilities: [],
  json: '{entry: BudgetEntry}',
  replaces: ['budgets.set'],
}

const budgetScreen = { screen: 'budgets', title: 'Budgets', slash: 'budgets', module: './tui/budgets', operations: ['budgets.status'] }

/** A terminal feature row: an opaque id, the kind the shell draws, the module it loads and the operations it owns. */
const pairingFeature = { feature: 'pairing', kind: 'lease', title: 'Terminal pairing', module: './tui/pairing', operations: ['tui.pair', 'tui.offers'] }

describe('PluginManifest command and screen declarations', () => {
  it('accepts a cli command and a tui screen as data, so help never loads the plugin module', () => {
    const exit = decode({ id: 'budgets', cli: [budgetCommand], tui: [budgetScreen] })
    assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : '')
    if (!Exit.isSuccess(exit)) return
    assert.strictEqual(exit.value.cli?.[0]?.module, './cli/budgets')
    const [row] = exit.value.tui ?? []
    assert.isTrue(row !== undefined && 'screen' in row, 'a tui row is a screen when it names one')
    assert.strictEqual(row !== undefined && 'screen' in row ? row.screen : undefined, 'budgets')
  })

  it('accepts a tui feature row beside the screens, naming the kind the shell draws and no plugin', () => {
    const exit = decode({ id: 'tui-mcp', tui: [pairingFeature] })
    assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : '')
    if (!Exit.isSuccess(exit)) return
    const [row] = exit.value.tui ?? []
    assert.isTrue(row !== undefined && 'feature' in row, 'a row carrying a feature id is a feature')
    assert.strictEqual(row !== undefined && 'feature' in row ? row.feature : undefined, 'pairing')
  })

  it('rejects a feature kind no shell can draw, since the id alone says nothing about the drawing', () => {
    assert.include(failureMessage({ id: 'tui-mcp', tui: [{ ...pairingFeature, kind: 'pairing-chip' }] }), 'lease')
  })

  it('rejects a kind nothing draws, so no plugin ships a feature the terminal would silently drop', () => {
    for (const kind of ['search-source', 'command-catalog', 'row-actions']) {
      assert.include(failureMessage({ id: 'tui-mcp', tui: [{ ...pairingFeature, kind }] }), 'lease', `${kind} is not a kind the shell draws`)
    }
  })

  it('accepts the minimal command entry: a path, a summary, a module, operations and the JSON shape', () => {
    assert.isTrue(Exit.isSuccess(decode({ id: 'g', cli: [{ path: ['greet'], summary: 'Say hello.', module: './cli/greet', operations: [], json: 'null' }] })))
  })

  it("rejects a module outside the plugin's ./cli or ./tui exports, naming the expected path", () => {
    assert.include(failureMessage({ id: 'g', cli: [{ ...budgetCommand, module: '../cli/budgets' }] }), './cli/')
    assert.include(failureMessage({ id: 'g', tui: [{ ...budgetScreen, module: './screen' }] }), './tui/')
  })

  it('rejects a command path that is not lower-case words, so help and dispatch can index it', () => {
    assert.include(failureMessage({ id: 'g', cli: [{ ...budgetCommand, path: ['Budgets'] }] }), 'lower-case letters')
    assert.isTrue(Exit.isFailure(decode({ id: 'g', cli: [{ ...budgetCommand, path: [] }] })))
  })

  it('leaves capabilities absent when a command needs the full profile, and reads [] as the core profile', () => {
    const minimal = { path: ['greet'], summary: 'Say hello.', module: './cli/greet', operations: [], json: 'null' }
    const read = decode({ id: 'g', cli: [minimal] })
    assert.isTrue(Exit.isSuccess(read))
    if (!Exit.isSuccess(read)) return
    assert.isUndefined(read.value.cli?.[0]?.capabilities, 'a write that a plugin file may decorate boots the full profile')
    const narrowed = decode({ id: 'g', cli: [{ ...minimal, capabilities: [] }] })
    assert.isTrue(Exit.isSuccess(narrowed))
    if (!Exit.isSuccess(narrowed)) return
    assert.deepStrictEqual(narrowed.value.cli?.[0]?.capabilities, [], 'a read that needs no capability turns them all off')
  })

  it('rejects a command with no JSON shape, so `--json` documents what a script reads', () => {
    assert.isTrue(Exit.isFailure(decode({ id: 'g', cli: [{ ...budgetCommand, json: '' }] })))
  })

  it('rejects an off-state key: a disabled plugin answers from its own module, not from the manifest', () => {
    assert.isTrue(Exit.isFailure(decode({ id: 'g', cli: [{ ...budgetCommand, whenOff: 'guide' }] })))
  })

  it('rejects an unknown key in a command entry instead of ignoring a typo', () => {
    assert.isTrue(Exit.isFailure(decode({ id: 'g', cli: [{ ...budgetCommand, capabilites: [] }] })))
  })

  it('reads a localOnly command as local, and refuses a reasonless or misspelled one', () => {
    const local = decode({ id: 'config', cli: [{ ...budgetCommand, remote: { localOnly: 'opens $EDITOR on a local file' } }] })
    assert.isTrue(Exit.isSuccess(local))
    if (!Exit.isSuccess(local)) return
    assert.deepStrictEqual(local.value.cli?.[0]?.remote, { localOnly: 'opens $EDITOR on a local file' })
    const plain = decode({ id: 'config', cli: [budgetCommand] })
    assert.isTrue(Exit.isSuccess(plain))
    if (!Exit.isSuccess(plain)) return
    assert.isUndefined(plain.value.cli?.[0]?.remote, 'omitted: it reaches a server')
    assert.isTrue(Exit.isFailure(decode({ id: 'config', cli: [{ ...budgetCommand, remote: { localOnly: '' } }] })))
    assert.isTrue(Exit.isFailure(decode({ id: 'config', cli: [{ ...budgetCommand, remote: { local: 'typo' } }] })))
  })
})

describe('PluginManifest presentation: area, icon, screenshots, core', () => {
  it('accepts an area from the Settings headings, an icon name, declared screenshots and core', () => {
    const exit = decode({
      id: 'budgets',
      area: 'advanced',
      icon: 'gauge',
      core: false,
      screenshots: [
        { file: 'artifacts/budgets-desktop-1.png', caption: 'Budgets at 80 %', surface: 'desktop' },
        { file: 'artifacts/budgets-phone-1.png', caption: 'On a phone', surface: 'phone' },
      ],
    })
    assert.isTrue(Exit.isSuccess(exit), Exit.isFailure(exit) ? Cause.pretty(exit.cause) : '')
  })

  it('rejects an area that is not a Settings heading', () => {
    assert.include(failureMessage({ id: 'g', area: 'conversation' }), 'general')
  })

  it('rejects a screenshot outside the package or not an image, naming the rule', () => {
    assert.include(failureMessage({ id: 'g', screenshots: [{ file: '../secrets.png', caption: 'x', surface: 'desktop' }] }), 'relative image path')
    assert.include(failureMessage({ id: 'g', screenshots: [{ file: '/etc/passwd.png', caption: 'x', surface: 'desktop' }] }), 'relative image path')
    assert.include(failureMessage({ id: 'g', screenshots: [{ file: 'artifacts/notes.txt', caption: 'x', surface: 'desktop' }] }), 'relative image path')
  })
})

describe('built-in areas', () => {
  it('every built-in declares the Settings heading it sits under (dshfiles bundle-categories)', () => {
    const missing = builtinPlugins.filter(entry => entry.manifest?.area === undefined).map(entry => entry.id)
    assert.deepStrictEqual(missing, [], `give each of these a manifest area (${SettingsCategory.literals.join(', ')})`)
  })
})

describe('built-in tags', () => {
  it('every built-in declares what it is about beyond its area, so the Plugins page can filter by it (owner r26 #1)', () => {
    const missing = builtinPlugins.filter(entry => (entry.manifest?.tags ?? []).length === 0).map(entry => entry.id)
    assert.deepStrictEqual(missing, [], `give each of these manifest tags (${PluginTag.literals.join(', ')})`)
  })

  it('rejects a tag outside the closed list', () => {
    assert.include(failureMessage({ id: 'g', tags: ['shiny'] }), 'agents')
  })
})
