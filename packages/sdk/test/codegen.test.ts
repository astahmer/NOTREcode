import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Schema } from 'effect'
import { generateOperations } from '../src/codegen.ts'
import { firstPartyInstallation, firstPartyOptions, generateFromClient } from '../src/generate.ts'
import { connectLocal } from '../src/index.ts'
import { attempt, scratch, scoped } from './harness.ts'

const object = (properties: { readonly [key: string]: Schema.Json }, required: ReadonlyArray<string>): Schema.Json => ({ type: 'object', properties, required })

const participant = object({ id: { type: 'string' }, kind: { type: 'string', enum: ['human', 'agent'] } }, ['id', 'kind'])

const tools = [
  {
    operation: 'notes.list',
    kind: 'query' as const,
    inputSchema: object({ limit: { type: 'integer' } }, []),
    outputSchema: { type: 'array', items: object({ by: participant, text: { type: 'string' } }, ['by', 'text']) },
  },
  {
    operation: 'notes.add',
    kind: 'mutation' as const,
    inputSchema: object({ text: { type: 'string' }, tags: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] } }, ['text']),
    outputSchema: object({ by: participant, id: { type: 'string' }, 'odd-key': { const: 1 } }, ['by', 'id']),
  },
]

describe('sdk:gen', () => {
  it('renders sorted entries and hoists a repeated shape under the name of the property that holds it', () => {
    const source = generateOperations({ tools })
    assert.strictEqual(generateOperations({ tools: [...tools].reverse() }), source, 'input order does not matter')
    assert.include(source, 'export type By = { readonly id: string; readonly kind: "human" | "agent" }')
    assert.isBelow(source.indexOf('"notes.add"'), source.indexOf('"notes.list"'))
    assert.include(source, 'readonly input: { readonly text: string; readonly tags?: ReadonlyArray<string> | null }')
    assert.include(source, 'readonly "odd-key"?: 1')
    assert.include(source, 'readonly output: ReadonlyArray<{ readonly by: By; readonly text: string }>')
  })

  it('keeps the base type of a node whose allOf only adds checks', () => {
    const scope = {
      anyOf: [
        { type: 'string', enum: ['personal'] },
        { type: 'string', pattern: '^role:', allOf: [{ pattern: '^role:[a-z]+$' }] },
      ],
    }
    const source = generateOperations({
      tools: [{ operation: 'notes.scope', kind: 'query', inputSchema: object({ scope }, ['scope']), outputSchema: { type: 'string' } }],
    })
    assert.include(source, 'readonly input: { readonly scope: "personal" | string }')
  })

  it('types the entries of a record of any JSON as JSON, not as unknown', () => {
    const outputSchema = object({ values: { type: 'object', additionalProperties: { $ref: '#/$defs/Missing' } } }, ['values'])
    const source = generateOperations({ tools: [{ operation: 'notes.values', kind: 'query', inputSchema: object({}, []), outputSchema }] })
    assert.include(source, 'readonly values: { readonly [key: string]: Json }')
    assert.include(source, 'type Json =', 'the name it uses is declared')
  })

  it('writes a declaration-merging file for a plugin author', () => {
    const source = generateOperations({ tools, mode: 'augment' })
    assert.include(source, "declare module '@notrecode/sdk/registry' {")
    assert.include(source, '  interface OperationRegistry {')
    assert.notInclude(source, 'ExposedOperations')
    assert.notInclude(source, 'Skipped')
  })

  it('lists the ids it skipped in an augment header, so a collision is visible instead of TS2430', () => {
    const source = generateOperations({ tools, mode: 'augment', skipped: ['threads.list'] })
    assert.include(source, '// Skipped 1 operation id that @notrecode/sdk already exposes: "threads.list".')
    assert.notInclude(source, 'readonly "threads.list"', 'a skipped id must not be re-declared')
  })

  it.layer(NodeServices.layer)(it => {
    it.effect(
      'the generated registry covers every exposed operation of a configured installation, not only the default one',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          // `backlog` ships off by default: turning it on makes the live `tools.list` differ from the checked-in registry.
          yield* dirs.writeInstallation({ ...firstPartyInstallation, plugins: { builtin: { backlog: { enabled: true } } } })
          const client = yield* scoped(() => connectLocal(firstPartyOptions(dirs.home)))
          const listed = yield* attempt(() => client.tools.list())
          const generated = yield* attempt(() => generateFromClient(client))
          const ids = listed.tools.map(tool => tool.operation)
          assert.include(ids, 'backlog.list', 'the configured installation exposes more than a fresh one')
          // Every operation the installation exposes is typed in the module `sdk:gen` writes; a dropped one is a gap.
          for (const id of ids) assert.include(generated.source, `readonly ${JSON.stringify(id)}:`, id)
        }).pipe(Effect.scoped),
      // Boots a configured runtime (backlog on) and renders the whole registry: one bigger boot than the fresh one.
      20_000,
    )

    it.effect(
      'the checked-in registry is what the generator produces from a fresh installation, run after run',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const dirs = yield* scratch
          yield* dirs.writeInstallation(firstPartyInstallation)
          const client = yield* scoped(() => connectLocal(firstPartyOptions(dirs.home)))
          const first = yield* attempt(() => generateFromClient(client))
          const second = yield* attempt(() => generateFromClient(client))
          assert.strictEqual(second.source, first.source, 'deterministic')
          const file = path.join(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))), '..', 'src', 'generated', 'operations.ts')
          assert.strictEqual(yield* fs.readFileString(file), first.source, 'stale: run `pnpm run sdk:gen` and commit the result')
          assert.include((yield* attempt(() => generateFromClient(client, { only: ['threads.*'], mode: 'augment' }))).source, "'@notrecode/sdk/registry'")
        }).pipe(Effect.scoped),
      // Boots a runtime with every first-party built-in to read tools.list.
      10_000,
    )
  })
})
