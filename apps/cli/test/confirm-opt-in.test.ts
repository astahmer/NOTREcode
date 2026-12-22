import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import type { AnyOperation } from '@notrecode/kernel/operation'
import { optInsOf } from '@notrecode/runtime-contracts/schema-fields'
import { serverReload } from '@notrecode/runtime-contracts/shared-server'
import { Effect, FileSystem, Path, Schema, Stdio } from 'effect'
import { contractRows } from '../src/contract-loaders.gen.ts'
import { runtimeContracts } from '../src/contracts.ts'
import { builtinOperations } from '../src/exposed/builtin-operations.gen.ts'
import { generatedInput } from '../src/exposed/call.ts'
import type { ExposedOperation } from '../src/exposed/manifest.ts'
import { exposedPlan } from '../src/exposed/plan.ts'

/**
 * Multiplayer M72 (D170, D171): the bug class M67 found. A generated command read the FIRST optional `true`-only input
 * field as its confirm opt-in, set by `--yes` or a terminal's "yes" with no flag of its own. So `notre threads mark
 * <thread> --pinned` asked "destructive?" and `--yes` marked the thread unread, `agent.run`'s `--yes` started a fresh CLI
 * session, `notre secrets set` asked before storing a new key and `--yes` overwrote one, and on `hosting.export` only
 * the order of two fields kept `--yes` from shipping a thread unredacted. The confirm is now the field named `confirm`
 * (or `yes`) or declared `ConfirmOptIn`; every other `true`-only field is a flag of its own, and the guard below fails
 * on one that is neither declared confirm nor declared a plain opt-in.
 */
const root = new URL('../../../', import.meta.url)

const exposed = (operation: string, inputSchema: Schema.Json, extra: Partial<ExposedOperation> = {}): ExposedOperation => ({
  operation,
  kind: 'mutation',
  description: `${operation} does it.`,
  readOnly: false,
  destructive: false,
  inputSchema,
  ...extra,
})

const documentOf = (operation: AnyOperation): Schema.Json => {
  const document = Schema.toJsonSchemaDocument(operation.input)
  return Schema.decodeUnknownSync(Schema.Json)(
    JSON.parse(JSON.stringify(Object.keys(document.definitions).length === 0 ? document.schema : { ...document.schema, $defs: document.definitions })),
  )
}

/** Every operation contract the CLI can reach: the generated rows, the runtime's own and the shared server's reload. */
const contracts = Effect.map(
  Effect.forEach(contractRows, row => Effect.promise(row.operations)),
  (lists): ReadonlyArray<AnyOperation> => [...lists.flat(), ...runtimeContracts, serverReload],
)

/** The command planned from the contract itself, or from the generated manifest for one the CLI only reaches through it. */
const commandFor = (all: ReadonlyArray<AnyOperation>, id: string) => {
  const operation = all.find(each => each.id === id)
  const inputSchema = operation === undefined ? builtinOperations.find(each => each.operation === id)?.inputSchema : documentOf(operation)
  assert.isDefined(inputSchema, `${id} is an operation the CLI reaches`)
  // No hand-written table: drop.send and devices.self have hand-written commands, and the plan under them is what is held.
  const [command] = exposedPlan.commands({
    operations: [exposed(id, inputSchema ?? {}, { cli: { path: ['m72', 'x'] } })],
    handWritten: { paths: new Set(), replaces: new Set() },
  })
  assert.isDefined(command, `${id} gets a command`)
  return command
}

const flags = (command: { readonly fields: ReadonlyArray<{ readonly flag: string }> } | undefined) => command?.fields.map(field => field.flag) ?? []

describe('the planner picks the confirm by name or declaration, never by position', () => {
  it('a `true`-only field declared before confirm is a flag, and --yes sets confirm', () => {
    const [command] = exposedPlan.commands({
      operations: [
        exposed('hosting.export', {
          type: 'object',
          properties: {
            resource: { type: 'string' },
            unredacted: { type: 'boolean', enum: [true] },
            confirm: { type: 'boolean', enum: [true] },
          },
          required: ['resource'],
        }),
      ],
    })
    assert.strictEqual(command?.confirmKey, 'confirm')
    assert.isTrue(command?.previewFirst)
    assert.deepStrictEqual(flags(command), ['resource', 'unredacted'])
  })

  it('an operation whose only `true`-only field means something else takes no --yes opt-in and asks nothing', () => {
    const [command] = exposedPlan.commands({
      operations: [exposed('agent.run', { type: 'object', properties: { thread: { type: 'string' }, freshSession: { type: 'boolean', enum: [true] } } })],
    })
    assert.isUndefined(command?.confirmKey)
    assert.isFalse(command?.destructive)
    assert.isFalse(command?.previewFirst)
    assert.deepStrictEqual(flags(command), ['thread', 'fresh-session'])
  })
})

describe('each command M72 fixed', () => {
  it.effect('hosting.export: --yes sets confirm only; unredacted is --unredacted, never set by --yes', () =>
    Effect.gen(function* () {
      const command = commandFor(yield* contracts, 'hosting.export')
      assert.strictEqual(command.confirmKey, 'confirm')
      assert.include(flags(command), 'unredacted')
      const resource = command.fields.findIndex(field => field.flag === 'resource')
      const unredacted = command.fields.findIndex(field => field.flag === 'unredacted')
      const values = command.fields.map((_, index) => (index === resource ? 'thread:t1' : undefined))
      const plain = yield* generatedInput({ command, values, positionals: [], input: undefined })
      assert.notProperty(plain, 'unredacted', 'no --unredacted: the move keeps the redaction rules, with or without --yes')
      const asked = yield* generatedInput({
        command,
        values: values.map((value, index) => (index === unredacted ? true : value)),
        positionals: [],
        input: undefined,
      })
      assert.strictEqual(asked['unredacted'], true)
    }).pipe(Effect.provide(Stdio.layerTest({}))),
  )

  it.effect('agent.run, threads.mark, memory.apply, secrets.set, drop.send and server.reload take no --yes opt-in; their flags are their own', () =>
    Effect.gen(function* () {
      const all = yield* contracts
      const cases: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
        ['agent.run', ['fresh-session', 'retry']],
        ['threads.mark', ['unread']],
        ['memory.apply', ['all']],
        ['secrets.set', ['replace']],
        ['drop.send', ['approve-secret']],
        ['server.reload', ['now']],
      ]
      for (const [id, own] of cases) {
        const command = commandFor(all, id)
        assert.isUndefined(command.confirmKey, `${id}: --yes must set nothing`)
        assert.isFalse(command.destructive, `${id} is no destructive call: a terminal must not ask first`)
        for (const flag of own) assert.include(flags(command), flag, `${id} has --${flag}`)
      }
    }),
  )

  it.effect('a confirm under another name is declared, so --yes still sets it (mergeHomes, import, devices.self)', () =>
    Effect.gen(function* () {
      const all = yield* contracts
      const cases: ReadonlyArray<readonly [string, string, boolean]> = [
        ['accounts.mergeHomes', 'apply', true],
        ['threads.import', 'asNew', false],
        ['devices.self', 'revoke', true],
      ]
      for (const [id, key, previewFirst] of cases) {
        const command = commandFor(all, id)
        assert.strictEqual(command.confirmKey, key, id)
        assert.strictEqual(command.previewFirst, previewFirst, id)
        assert.notInclude(flags(command), key, `${id}: the confirm has no flag of its own`)
      }
    }),
  )
})

/** `file: operation field` for each `true`-only input field that is neither the declared confirm nor a declared opt-in. */
const undeclared = (id: string, inputSchema: Schema.Json) => {
  const found = optInsOf(inputSchema)
  const confirms = found.filter(each => each.role === 'confirm').map(each => each.key)
  return [
    ...found.filter(each => each.role === 'undeclared').map(each => `${id} ${each.key}`),
    ...(confirms.length > 1 ? [`${id} declares ${confirms.length} confirms (${confirms.join(', ')}): --yes sets one`] : []),
  ]
}

/** Text from `start` (an opening bracket) to its closing one, skipping strings and comments. */
const balanced = (text: string, start: number): number => {
  let depth = 0
  for (let index = start; index < text.length; index++) {
    const char = text[index]
    if (char === '/' && text[index + 1] === '/') index = text.indexOf('\n', index) === -1 ? text.length : text.indexOf('\n', index)
    else if (char === '/' && text[index + 1] === '*') index = text.indexOf('*/', index + 2) + 1
    else if (char === "'" || char === '"' || char === '`') {
      for (index++; index < text.length && text[index] !== char; index++) if (text[index] === '\\') index++
    } else if (char === '(' || char === '{' || char === '[') depth++
    else if (char === ')' || char === '}' || char === ']') {
      depth--
      if (depth === 0) return index
    }
  }
  return text.length
}

/**
 * The expression after `input:` in one `defineOperation({...})` and the same-file constants it names, as text. A property
 * key is no reference, and a constant that is itself an operation (or a list of them) is held by its own call.
 */
const inputTexts = (text: string, body: string): ReadonlyArray<string> => {
  const at = /(?:^|[\s,{])input\s*:/u.exec(body)
  if (at === null) return []
  const from = at.index + at[0].length
  const open = body.slice(from).search(/[({[]/u)
  const comma = body.slice(from).search(/,\s*\n\s*(?:output|error|exposure|description|kind|id)\s*:/u)
  const end = comma === -1 ? body.length : from + comma
  const expression = open !== -1 && from + open < end ? body.slice(from, Math.max(end, balanced(body, from + open) + 1)) : body.slice(from, end)
  const seen = new Set<string>()
  const resolve = (source: string, depth: number): ReadonlyArray<string> =>
    depth > 3
      ? [source]
      : [
          source,
          ...[...source.matchAll(/\b([A-Za-z_]\w*)\b(?!\s*:)/gu)].flatMap(([, name]) => {
            if (name === undefined || seen.has(name)) return []
            seen.add(name)
            const declared = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?const\\s+${name}\\s*=\\s*`, 'u').exec(text)
            if (declared === null) return []
            const start = declared.index + declared[0].length
            const opening = text.slice(start).search(/[({[]/u)
            const stop = text.slice(start).search(/\n(?=\S)/u)
            const until = opening !== -1 && (stop === -1 || opening < stop) ? balanced(text, start + opening) + 1 : stop === -1 ? text.length : start + stop
            const definition = text.slice(start, until)
            return definition.includes('defineOperation(') ? [] : resolve(definition, depth + 1)
          }),
        ]
  return resolve(expression, 0)
}

const literalTrueField = /\b(\w+)\s*:\s*Schema\.(?:optionalKey|optional)\(\s*Schema\.Literal\(\s*true\s*\)|\b(\w+)\s*:\s*Schema\.Literal\(\s*true\s*\)/gu

describe('guard: no `true`-only input field is read as a confirm it is not', () => {
  it.effect('every operation the CLI reaches declares each `true`-only input field as the confirm or a plain opt-in', () =>
    Effect.gen(function* () {
      const fromContracts = (yield* contracts).flatMap(operation => undeclared(operation.id, documentOf(operation)))
      const fromManifest = builtinOperations.flatMap(operation => undeclared(operation.operation, operation.inputSchema))
      assert.deepStrictEqual(
        [...new Set([...fromContracts, ...fromManifest])].sort(),
        [],
        'name the field `confirm`, declare it ConfirmOptIn or PlainOptIn (@notrecode/kernel/operation), or make it a Boolean with a flag of its own',
      )
    }),
  )

  // reason: reads every source file that defines an operation (about 200), so a plugin the CLI table does not list is held too
  it.effect(
    'no source file defines an operation input with an undeclared `true`-only field',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const project = yield* path.fromFileUrl(root)
        const sources = (yield* Effect.forEach(['plugins', 'packages', 'apps'], top =>
          Effect.flatMap(fs.readDirectory(path.join(project, top)), names =>
            Effect.forEach(names, name => {
              const source = path.join(project, top, name, 'src')
              return Effect.flatMap(fs.exists(source), exists =>
                exists
                  ? Effect.map(fs.readDirectory(source, { recursive: true }), files =>
                      files.filter(file => file.endsWith('.ts') && !file.endsWith('.gen.ts')).map(file => path.join(source, file)),
                    )
                  : Effect.succeed([]),
              )
            }),
          ),
        )).flat(2)
        const offenders: Array<string> = []
        let scanned = 0
        for (const file of sources) {
          const text = yield* fs.readFileString(file)
          if (!text.includes('defineOperation(')) continue
          scanned++
          for (const call of text.matchAll(/defineOperation\(\s*\{/gu)) {
            const open = call.index + call[0].length - 1
            const body = text.slice(open, balanced(text, open) + 1)
            const id = /\bid\s*:\s*['"]([^'"]+)['"]/u.exec(body)?.[1] ?? '?'
            for (const input of inputTexts(text, body))
              for (const match of input.matchAll(literalTrueField)) {
                const field = match[1] ?? match[2] ?? ''
                if (field !== 'confirm' && field !== 'yes') offenders.push(`${path.relative(project, file)}: ${id} ${field}`)
              }
          }
        }
        assert.isAbove(scanned, 150, 'the scan reads every file that defines an operation')
        assert.deepStrictEqual(
          [...new Set(offenders)].sort(),
          [],
          'a `true`-only input field that is not `confirm` must be declared ConfirmOptIn or PlainOptIn (@notrecode/kernel/operation), or be a Boolean',
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )
})
