import { assert, describe, it } from '@effect/vitest'
import { ModelId } from '@maocode/models/contracts'
import { Schema } from 'effect'
import { Picker, pickerClosed, pickerInitial, pickerOpened, type PickerRow } from '../src/web/views/picker.ts'
import { PickerDefault, pickerDefaultsInitial } from '../src/web/views/picker-default.ts'

const agent = (id: string, model: string | null = 'scripted/default') => ({
  id,
  description: `${id} agent`,
  model,
  systemPrompt: '',
  tools: [],
  approvalMode: 'inherit' as const,
  maxSteps: 50,
  isDefault: id === 'default',
})

const model = (id: string, available: boolean) => ({ id, provider: id.slice(0, id.indexOf('/')), available, price: null })

const catalog = {
  agents: [agent('default'), agent('reviewer', null)],
  models: [model('scripted/default', true), model('scripted/alt', true), model('anthropic/claude', false)],
}

/** An agent a CLI runs, with the exact ids its own catalog offers (two profiles, one of them signed out). */
const cliAgent = {
  ...agent('claude-code', null),
  external: true,
  modelChoices: [
    { id: 'claude-opus-4-1', source: 'discovered' as const, accounts: ['claude-1'], available: true },
    { id: 'claude-sonnet-4-5', source: 'configured' as const, accounts: ['claude-1', 'claude-2'], available: false },
  ],
  modelCatalog: { state: 'discovered' as const, detail: "2 model(s) from the CLI's own catalog" },
}

const withCli = {
  agents: [...catalog.agents, cliAgent],
  models: catalog.models,
}

describe('model picker rows', () => {
  it('lists configured agents before models, leaves out what cannot run, and filters fuzzily', () => {
    const all = Picker.rows({ ...catalog, query: '' })
    // Owner round 4: an agent with no model of its own ("default model") and a model with no account are no choices.
    assert.deepStrictEqual(
      all.map(row => row.key),
      ['agent:default', 'model:scripted/default', 'model:scripted/alt'],
    )
    const filtered = Picker.rows({ ...catalog, query: 'alt' })
    assert.deepStrictEqual(
      filtered.map(row => row.key),
      ['model:scripted/alt'],
    )
    const fuzzy = Picker.rows({ ...catalog, query: 'default' })
    assert.deepStrictEqual(
      fuzzy.map(row => row.key),
      ['agent:default', 'model:scripted/default'],
    )
  })

  it('wraps the highlight through available rows only', () => {
    const rows = Picker.rows({ ...catalog, query: '' })
    assert.strictEqual(Picker.nextKey(rows, '', 1), 'agent:default')
    assert.strictEqual(Picker.nextKey(rows, 'agent:default', 1), 'model:scripted/default')
    assert.strictEqual(Picker.nextKey(rows, 'model:scripted/alt', 1), 'agent:default')
    assert.strictEqual(Picker.nextKey(rows, 'model:scripted/default', -1), 'agent:default')
  })

  it('an agent row keeps the agent model, a model row keeps the agent', () => {
    const rows = Picker.rows({ ...catalog, query: '' })
    const agentRow = rows.find(row => row.key === 'agent:default')
    const modelRow = rows.find(row => row.key === 'model:scripted/alt')
    assert(agentRow !== undefined && modelRow !== undefined)
    assert.deepStrictEqual(Picker.choiceOfRow(agentRow, 'reviewer'), { agentId: 'default', model: 'scripted/default' })
    assert.deepStrictEqual(Picker.choiceOfRow(modelRow, 'reviewer'), { agentId: 'reviewer', model: 'scripted/alt' })
  })

  it('a CLI model row is a pair: it keys on its agent and id, and the pick keeps the runtime that listed it', () => {
    const rows = Picker.rows({ ...withCli, query: '' })
    assert.deepStrictEqual(
      rows.map(row => row.key),
      // The CLI agent's own default is a row (owner round 37), and its signed-out Sonnet is left out.
      ['agent:default', 'agent:claude-code', 'choice:claude-code:claude-opus-4-1', 'model:scripted/default', 'model:scripted/alt'],
    )
    const opus = rows.find(row => row.key === 'choice:claude-code:claude-opus-4-1')
    assert(opus !== undefined)
    assert.match(opus.description, /claude-code · from the CLI/)
    // The pair travels together, whatever agent the thread runs, as the `<agent>/<id>` a run's model must be: a bare id
    // fails `agent.run`'s input Schema at the server, and the runtime strips the agent again before `--model`.
    const picked = Picker.choiceOfRow(opus, 'default')
    assert.deepStrictEqual(picked, { agentId: 'claude-code', model: 'claude-code/claude-opus-4-1' })
    assert.isTrue(Schema.is(ModelId)(picked.model), 'the pick is a model id agent.run accepts')
    assert.strictEqual(opus.label, 'claude-opus-4-1', 'the row still reads as the CLI spells the id')
    // A native model row still keeps the agent the thread runs with.
    const native = rows.find(row => row.key === 'model:scripted/alt')
    assert(native !== undefined)
    assert.deepStrictEqual(Picker.choiceOfRow(native, 'reviewer'), { agentId: 'reviewer', model: 'scripted/alt' })
    // A native model picked while the thread runs a CLI moves to the native default agent: Claude Code cannot run
    // `opencode-go/…`, and keeping it failed the turn at once (owner, 2026-12-07).
    assert.deepStrictEqual(Picker.choiceOfRow(native, 'claude-code', withCli.agents), { agentId: 'default', model: 'scripted/alt' })
    assert.deepStrictEqual(Picker.choiceOfRow(native, 'reviewer', withCli.agents), { agentId: 'reviewer', model: 'scripted/alt' })
    // Searching names the pair: the agent and the id are both in the row's words.
    assert.deepStrictEqual(
      Picker.rows({ ...withCli, query: 'claude-code opus' }).map(row => row.key),
      ['choice:claude-code:claude-opus-4-1'],
    )
  })
})

describe('model picker groups (owner round 37)', () => {
  const accounts = [
    { id: 'claude-1', name: 'Work', kind: 'claude', provider: null },
    { id: 'claude-2', name: 'Perso', kind: 'claude', provider: null },
    { id: 'deepseek', name: 'DeepSeek', kind: 'api', provider: 'deepseek' },
  ]
  const groupsOf = (input: { readonly agents: typeof withCli.agents; readonly models: typeof withCli.models }) =>
    Picker.groups({ rows: Picker.rows({ ...input, query: '' }), accounts })

  it('groups the rows by the account that runs them: a subscription with its CLI, a key by its account names alone (owner round 51: never "API key")', () => {
    const groups = groupsOf({ agents: withCli.agents, models: [...withCli.models, model('deepseek/deepseek-chat', true)] })
    assert.deepStrictEqual(
      groups.map(group => [group.title, group.rows.map(row => row.key)]),
      [
        ['scripted', ['agent:default', 'model:scripted/default', 'model:scripted/alt']],
        ['Work, Perso · Claude Code subscription', ['agent:claude-code', 'choice:claude-code:claude-opus-4-1']],
        ['DeepSeek', ['model:deepseek/deepseek-chat']],
      ],
    )
  })

  it('a CLI starts on its own default: the agent row needs no catalog read and picks the agent with no model', () => {
    const unread = { ...cliAgent, modelChoices: undefined, modelCatalog: undefined }
    const groups = groupsOf({ agents: [unread], models: [] })
    assert.deepStrictEqual(
      groups.map(group => [group.title, group.rows.map(row => row.key)]),
      [['Work, Perso · Claude Code subscription', ['agent:claude-code']]],
    )
    const row = groups[0]?.rows[0]
    assert(row !== undefined)
    assert.deepStrictEqual(Picker.choiceOfRow(row, 'default'), { agentId: 'claude-code', model: '' })
  })
})

describe('model picker open and close', () => {
  it('a reopened picker lists the last catalog at once while it reads the catalog again', () => {
    const read = { ...pickerOpened(pickerInitial), ...catalog, loading: false, query: 'alt', active: 'model:scripted/alt' }
    const closed = pickerClosed(read)
    assert.deepInclude(closed, { open: false, query: '', active: '', loading: false })
    const reopened = pickerOpened(closed)
    assert.deepInclude(reopened, { open: true, loading: true, query: '' })
    assert.deepStrictEqual(
      Picker.rows({ ...reopened, query: '' }).map(row => row.key),
      Picker.rows({ ...catalog, query: '' }).map(row => row.key),
      'the rows the last read listed, not an empty Loading list',
    )
  })
})

describe('the picker’s Default: what new threads start on', () => {
  const row = (over: Partial<PickerRow> & Pick<PickerRow, 'kind' | 'agentId' | 'model' | 'label'>): PickerRow => ({
    key: `${over.kind}:${over.agentId}:${over.model}`,
    description: '',
    available: true,
    provider: '',
    accounts: [],
    ...over,
  })
  const native = row({
    kind: 'model',
    agentId: '',
    model: 'opencode-go/deepseek-v4.1-flash',
    label: 'opencode-go/deepseek-v4.1-flash',
    provider: 'opencode-go',
  })
  const codexModel = row({ kind: 'model', agentId: 'codex', model: 'codex/gpt-6-sol', label: 'gpt-6-sol' })
  const codexOwn = row({ kind: 'agent', agentId: 'codex', model: '', label: 'codex' })
  const claudeModel = row({ kind: 'model', agentId: 'claude-code', model: 'claude-code/opus', label: 'opus' })

  it('a native model is the native loop’s default model, on the native agent', () => {
    assert.deepStrictEqual(PickerDefault.writes(native, pickerDefaultsInitial), [
      { _tag: 'Set', key: 'agent-loop.defaultModel', value: 'opencode-go/deepseek-v4.1-flash' },
      { _tag: 'Set', key: 'agent-loop.defaultAgent', value: 'default' },
    ])
    assert.isTrue(PickerDefault.isDefault(native, { ...pickerDefaultsInitial, model: 'opencode-go/deepseek-v4.1-flash' }))
    assert.isFalse(PickerDefault.isDefault(native, { ...pickerDefaultsInitial, agent: 'codex', model: 'opencode-go/deepseek-v4.1-flash' }))
  })

  it('a CLI’s model is kept as that CLI spells it, never as the native loop’s model', () => {
    const before = { ...pickerDefaultsInitial, cliModels: { vibe: 'mistral-large-4-0' } }
    const writes = PickerDefault.writes(codexModel, before)
    assert.deepStrictEqual(writes, [
      { _tag: 'Set', key: 'agent-runtimes.models', value: { vibe: 'mistral-large-4-0', codex: 'gpt-6-sol' } },
      { _tag: 'Set', key: 'agent-loop.defaultAgent', value: 'codex' },
    ])
    assert.notInclude(JSON.stringify(writes), 'agent-loop.defaultModel')
    const after = { ...before, agent: 'codex', cliModels: { vibe: 'mistral-large-4-0', codex: 'gpt-6-sol' } }
    assert.isTrue(PickerDefault.isDefault(codexModel, after))
    assert.isFalse(PickerDefault.isDefault(codexOwn, after), 'the CLI’s own default model is no longer what it starts on')
  })

  it('a CLI’s own row clears its kept model, and unsets the setting it empties', () => {
    const kept = { ...pickerDefaultsInitial, agent: 'codex', cliModels: { codex: 'gpt-6-sol' } }
    assert.deepStrictEqual(PickerDefault.writes(codexOwn, kept), [
      { _tag: 'Unset', key: 'agent-runtimes.models' },
      { _tag: 'Set', key: 'agent-loop.defaultAgent', value: 'codex' },
    ])
    assert.isTrue(PickerDefault.isDefault(codexOwn, { ...pickerDefaultsInitial, agent: 'codex' }))
  })

  it('a saved agent entry that pins a CLI’s model is the one updated, since it wins', () => {
    const pinned = {
      ...pickerDefaultsInitial,
      agents: [
        { id: 'claude-code', name: 'Claude Code', model: 'claude-code/sonnet' },
        { id: 'cc', enabled: false },
      ],
    }
    assert.deepStrictEqual(PickerDefault.writes(claudeModel, pinned), [
      {
        _tag: 'Set',
        key: 'agent-loop.agents',
        value: [
          { id: 'claude-code', name: 'Claude Code', model: 'claude-code/opus' },
          { id: 'cc', enabled: false },
        ],
      },
      { _tag: 'Set', key: 'agent-loop.defaultAgent', value: 'claude-code' },
    ])
    assert.isFalse(PickerDefault.isDefault(claudeModel, { ...pinned, agent: 'claude-code', cliModels: { 'claude-code': 'opus' } }), 'the pinned model wins')
  })
})
