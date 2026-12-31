import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { ToolPolicy, type PresetToolPolicy } from '../src/tool-policy.ts'

const policy = (overrides: Partial<PresetToolPolicy> = {}): PresetToolPolicy => ({
  allow: null,
  deny: [],
  ...overrides,
})

const preset = (tools: PresetToolPolicy) => ({ id: 'coordinator', tools })
const operations = { wake: 'wake.me', send: 'agents.send', shell: 'shell.run' } as const

describe('preset tool policy', () => {
  it('permits only what the allow list keeps and the deny list does not remove', () => {
    assert.isTrue(ToolPolicy.permits(policy(), 'fs.read'))
    assert.isTrue(ToolPolicy.permits(policy({ allow: ['fs.*'] }), 'fs.read'))
    assert.isFalse(ToolPolicy.permits(policy({ allow: ['fs.*'] }), 'shell.run'))
    assert.isFalse(ToolPolicy.permits(policy({ deny: ['shell.*'] }), 'shell.run'))
    assert.isFalse(ToolPolicy.permits(policy({ allow: ['fs.*'], deny: ['fs.write'] }), 'fs.write'))
    assert.isTrue(ToolPolicy.permits(policy({ allow: ['fs.*'], deny: ['fs.write'] }), 'fs.read'))
  })

  it('knows when a policy lists tools at all', () => {
    assert.isFalse(ToolPolicy.hasList(policy()))
    assert.isTrue(ToolPolicy.hasList(policy({ allow: [] })))
    assert.isTrue(ToolPolicy.hasList(policy({ deny: ['shell.run'] })))
  })

  it.effect('refuses the first matching rule, a broken pattern failing closed and the empty pattern refusing every call', () =>
    Effect.gen(function* () {
      const refusal = yield* ToolPolicy.ruleRefusal(
        preset({
          ...policy(),
          rules: [
            { tool: 'shell.run', match: '', reason: 'no shell', grant: 'ask the user' },
            { tool: 'shell.*', match: 'git push', reason: 'never push', grant: 'ask the lead' },
          ],
        }),
        'shell.run',
        { command: 'git push' },
      )
      assert.include(refusal ?? '', 'preset coordinator refuses this shell.run call: no shell')
      assert.include(refusal ?? '', 'To allow it, the person can: ask the user')
      const matched = yield* ToolPolicy.ruleRefusal(
        preset({ ...policy(), rules: [{ tool: 'vcs.*', match: 'push', reason: 'never push', grant: 'ask the lead' }] }),
        'vcs.push',
        { note: 'push' },
      )
      assert.include(matched ?? '', 'never push')
      const unsupported = yield* ToolPolicy.ruleRefusal(
        preset(policy({ rules: [{ tool: 'vcs.*', match: 'push(?= )', reason: 'protected', grant: 'ask the lead' }] })),
        'vcs.push',
        { note: 'other' },
      )
      assert.include(unsupported ?? '', 'Write it without that part')
      const broken = yield* ToolPolicy.ruleRefusal(
        preset({ ...policy(), rules: [{ tool: 'vcs.push', match: '(', reason: 'bad pattern', grant: 'fix it' }] }),
        'vcs.push',
        {},
      )
      assert.include(broken ?? '', 'bad pattern')
      assert.isUndefined(
        yield* ToolPolicy.ruleRefusal(preset({ ...policy(), rules: [{ tool: 'vcs.push', match: 'nope', reason: 'unused', grant: 'none' }] }), 'vcs.push', {
          note: 'ok',
        }),
      )
    }),
  )

  it.effect('only the target path can exempt a write and an invalid exception fails closed', () =>
    Effect.gen(function* () {
      const check = (input: Schema.Json, unlessPath = '^plans/') =>
        ToolPolicy.ruleRefusal(
          preset(policy({ rules: [{ tool: 'fs.write', match: '', unlessPath, reason: 'notes only', grant: 'write a note' }] })),
          'fs.write',
          input,
        )
      assert.isUndefined(yield* check({ path: 'plans/note.md' }))
      assert.isDefined(yield* check({ path: 'src/code.ts', nested: { path: 'plans/note.md' } }))
      assert.isDefined(yield* check({ path: 'plans/../src/code.ts' }))
      assert.isDefined(yield* check({ path: 'plans/note.md' }, '(?=plans/)'))
    }),
  )

  it('knows whether any call rule names an operation', () => {
    assert.isFalse(ToolPolicy.hasRule(policy(), 'shell.run'))
    assert.isTrue(ToolPolicy.hasRule(policy({ rules: [{ tool: 'shell.*', match: '', reason: 'x', grant: 'y' }] }), 'shell.run'))
  })

  it('a tool list refuses wake.me naming another agent or a command source it does not permit, and run-addressed mail', () => {
    const listed = policy({ allow: ['wake.me', 'agent.delegate'] })
    const timer = Schema.decodeUnknownSync(Schema.Json)({ on: 'timer', threadId: 't-1' })
    const wake = (p: PresetToolPolicy, input: Schema.Json, ownAgent = 'agent:coordinator') =>
      ToolPolicy.listRefusal({ preset: preset(p), operationId: 'wake.me', input, ownAgent, operations })
    assert.isUndefined(wake(listed, timer))
    assert.isUndefined(wake(listed, Schema.decodeUnknownSync(Schema.Json)({ on: 'timer' })))
    assert.include(wake(listed, Schema.decodeUnknownSync(Schema.Json)({ on: 'timer', agent: 'other' })) ?? '', 'names agent other')
    assert.isUndefined(wake(listed, Schema.decodeUnknownSync(Schema.Json)({ on: 'timer', agent: 'coordinator' })))
    assert.isUndefined(wake(listed, Schema.decodeUnknownSync(Schema.Json)({ agent: 'agent:coordinator', on: 'timer' })), 'field order does not matter')
    for (const on of ['poll', 'script'] as const)
      assert.include(wake(listed, Schema.decodeUnknownSync(Schema.Json)({ on })) ?? '', `source ${on} runs a command`)
    const withShell = policy({ allow: ['wake.me', 'shell.run'] })
    for (const on of ['poll', 'script'] as const) assert.isUndefined(wake(withShell, Schema.decodeUnknownSync(Schema.Json)({ on }), undefined))
    // No list at all: the list rule does not apply (call rules still do, separately).
    assert.isUndefined(
      wake(
        policy({ rules: [{ tool: 'wake.me', match: '', reason: 'x', grant: 'y' }] }),
        Schema.decodeUnknownSync(Schema.Json)({ on: 'script', agent: 'other' }),
      ),
    )
    const send = (p: PresetToolPolicy, input: Schema.Json) =>
      ToolPolicy.listRefusal({ preset: preset(p), operationId: 'agents.send', input, ownAgent: 'agent:coordinator', operations })
    assert.include(send(policy({ allow: ['agents.send'] }), Schema.decodeUnknownSync(Schema.Json)({ to: 'run:r-1' })) ?? '', 'a run address')
    assert.isUndefined(send(policy({ allow: ['agents.send'] }), Schema.decodeUnknownSync(Schema.Json)({ to: 'run:r-1', wake: false })))
    assert.isUndefined(send(policy({ allow: ['agents.send'] }), Schema.decodeUnknownSync(Schema.Json)({ to: 'thread:t-1' })))
    assert.include(send(policy({ allow: ['agents.send'] }), Schema.decodeUnknownSync(Schema.Json)({ to: 'run:r-1', agent: 'other' })) ?? '', 'a run address')
    assert.isUndefined(
      ToolPolicy.listRefusal({ preset: preset(policy()), operationId: 'agents.send', input: { to: 'run:r-1' }, ownAgent: 'agent:coordinator', operations }),
    )
  })

  it('refuses a wake or a send even when a field the operation does not read is malformed', () => {
    const json = Schema.decodeUnknownSync(Schema.Json)
    const wake = (input: Schema.Json) =>
      ToolPolicy.listRefusal({
        preset: preset(policy({ allow: ['wake.me', 'agent.delegate'] })),
        operationId: 'wake.me',
        input,
        ownAgent: 'agent:coordinator',
        operations,
      })
    const send = (input: Schema.Json) =>
      ToolPolicy.listRefusal({
        preset: preset(policy({ allow: ['agents.send'] })),
        operationId: 'agents.send',
        input,
        ownAgent: 'agent:coordinator',
        operations,
      })
    assert.include(wake(json({ on: 'poll', target: 'x', wake: 'x' })) ?? '', 'source poll runs a command')
    assert.include(send(json({ to: 'run:r-1', body: 'b', agent: 5 })) ?? '', 'a run address')
    assert.include(wake(json({ on: 'timer', agent: 'other', to: 5 })) ?? '', 'names agent other')
  })
})
