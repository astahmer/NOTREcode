import * as NodeServices from '@effect/platform-node/NodeServices'
import { distributionBuiltins } from '../../../packages/runtime/src/builtins.ts'
import { declaredKind, inferredKind } from '../../../packages/runtime/src/setting-kinds.ts'
import { settingKindKey, settingRequiresKey } from '@notrecode/runtime-contracts/settings'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

/**
 * Every model, secret and account setting declares what it holds (`x-kind`, `@notrecode/runtime-contracts/settings`), so a
 * form can draw that thing's picker instead of a text box: the owner's rule is that settings never ask a person to type
 * an id a list already knows. This guard reads every built-in config Schema as the settings registry sends it and fails on
 * a field whose name reads like a model id or a credential and that declares nothing (or something else).
 *
 * Five names read like one and are not: they sit in `allowed` below, each with the reason the Schema keeps.
 */

/** A JSON Schema node as the registry sends it: its keywords by name, a JSON value each. */
type JsonSchemaNode = { readonly [key: string]: Schema.Json }

const isObject = (value: Schema.Json | undefined): value is JsonSchemaNode => typeof value === 'object' && value !== null && !Array.isArray(value)

/** `allOf` carries a checked value's annotations: the merged node reads the same as one written whole. */
const merged = (node: JsonSchemaNode): JsonSchemaNode => (Array.isArray(node['allOf']) ? Object.assign({}, node, ...node['allOf'].filter(isObject)) : node)

/** Whether a node is a group, a list or a map: a name that reads like an id there names a whole value, not the id. */
const isWide = (node: Schema.Json | undefined): boolean => {
  const whole = isObject(node) ? merged(node) : node
  if (!isObject(whole)) return false
  if (whole['properties'] !== undefined || whole['items'] !== undefined) return true
  // `additionalProperties: true` is Effect's default on every struct: a map is one carrying a schema there.
  return isObject(whole['additionalProperties'])
}

interface Field {
  readonly path: string
  readonly name: string
  readonly schema: JsonSchemaNode
}

/**
 * Every field a config Schema declares, by dotted path (`review.model`, `agents.templates[].routes[].model`, a list's
 * rows as `[]`), a `$ref` resolved once: the paths a setting can carry.
 */
const fieldsOf = (root: Schema.Json | undefined): ReadonlyArray<Field> => {
  const document = isObject(root) ? root : {}
  const defs = isObject(document['$defs']) ? document['$defs'] : {}
  const seen = new Set<string>()
  const fields: Array<Field> = []
  // `path` is where the value sits, `name` the field it names: a struct's children are named, a list's rows are not.
  const visit = (raw: Schema.Json | undefined, path: string, name: string) => {
    if (!isObject(raw)) return
    const reference = raw['$ref']
    if (typeof reference === 'string') {
      if (seen.has(reference)) return
      seen.add(reference)
      visit(defs[reference.replace('#/$defs/', '')], path, name)
      return
    }
    const node = merged(raw)
    const here = path === '' ? name : `${path}.${name}`
    if (name !== '') fields.push({ path: here, name, schema: node })
    const properties = node['properties']
    if (isObject(properties)) for (const child of Object.keys(properties)) visit(properties[child], here, child)
    if (node['items'] !== undefined) visit(node['items'], `${here}[]`, name)
    const additional = node['additionalProperties']
    if (isObject(additional)) visit(additional, `${here}.*`, name)
    // A union's branches are alternatives of one value, so they sit where the value does; a branch that is only `null`
    // says nothing about it.
    for (const keyword of ['anyOf', 'oneOf']) {
      const members = node[keyword]
      if (!Array.isArray(members)) continue
      for (const member of members) {
        if (!isObject(member) || member['type'] === 'null') continue
        const literals = member['enum']
        if (Array.isArray(literals) && literals.every(literal => literal === null)) continue
        visit(member, path, name)
      }
    }
  }
  visit(document, '', '')
  return fields
}

/** What a config Schema declares, as `config.schema` sends it: the registry keeps the `x-` keys a form reads. */
const jsonSchemaOf = (schema: Schema.Top): Schema.Json =>
  Schema.decodeUnknownSync(Schema.Json)(
    Schema.toJsonSchemaDocument(schema, {
      includeAnnotationKey: key => key === settingKindKey || key === settingRequiresKey || key === 'x-unit' || key === 'x-source',
    }).schema,
  )

describe('a setting that holds a model, a secret or an account declares it (x-kind)', () => {
  it.effect('every built-in config Schema annotates the fields whose names read like one', () =>
    Effect.sync(() => {
      const problems: Array<string> = []
      // A field whose value names no id is named here, with why: a path with a group (a model summary's own `model` is a
      // child of it), a number (a rate counts tokens) or a credential file (a path to a store, not a reference).
      const allowed = new Set([
        'handoff: modelSummary',
        'evals: accounts[].accounts.credentials',
        'evals: tasks[].tasks.tokenGuess',
        'secret-vaults: secret-cli',
        'pools: rates.token',
        // A count of tries, not a model.
        'models: attemptsPerModel',
        // Lists that define names rather than pick them: what a custom server serves, what the scripted provider
        // answers as, what a CLI's own picker shows.
        'models: accounts[].accounts.models[].models',
        'models: scripted.models[].models',
        'ai-accounts: cli.claude.models[].models',
        'ai-accounts: cli.codex.models[].models',
        'ai-accounts: cli.opencode.models[].models',
        'ai-accounts: cli.copilot.models[].models',
        'ai-accounts: cli.vibe.models[].models',
        'ai-accounts: cli.antigravity.models[].models',
        'ai-accounts: vibeAppServer.models[].models',
        'ai-accounts: cli.claude.extraModels[].extraModels',
        'ai-accounts: cli.codex.extraModels[].extraModels',
        'ai-accounts: cli.opencode.extraModels[].extraModels',
        'ai-accounts: cli.copilot.extraModels[].extraModels',
        'ai-accounts: cli.vibe.extraModels[].extraModels',
        'ai-accounts: cli.antigravity.extraModels[].extraModels',
        'ai-accounts: vibeAppServer.extraModels[].extraModels',
        // Alias names the owner machine holds, never stored here: a local secret picker would offer the wrong set.
        'secret-sharing: ownerMachine.secrets[].secrets',
        // A switch: whether to read DSH's stored keys, not a credential.
        'ai-accounts: dshCredentials',
        // A switch: whether a row draws the logo of the model's maker, not a model.
        'threads: listDisplay.modelLogos',
        // A switch: whether Claude Code may move a flagged turn to a fallback model, not a model (set on every CLI's override).
        ...['claude', 'codex', 'opencode', 'copilot', 'vibe', 'antigravity'].map(kind => `ai-accounts: cli.${kind}.switchModelsOnFlag`),
        'ai-accounts: vibeAppServer.switchModelsOnFlag',
        // A switch: whether the judge turn may decide what the rules leave open, not a model.
        'decide: rules.modelFallback',
        // A switch: whether purify asks a judge about its residue notes, not a model id (the route it asks is
        // `purifyModelName`, which declares its kind).
        'memory: purifyModel',
      ])
      for (const entry of builtinPlugins) {
        if (entry.configSchema === undefined) continue
        for (const field of fieldsOf(jsonSchemaOf(entry.configSchema))) {
          if (field.name === '') continue
          const named = inferredKind(field.name)
          const declared = declaredKind(field.schema)
          // A `participant` id is a local or remote person, not an AI account; nothing to pick.
          if (field.name === 'participant') continue
          if (named === undefined) continue
          // A group or a list (`modelSummary`, `tokenGuess`, `secret-cli`): its name is not its value.
          if (isWide(field.schema)) continue
          // The same field reached twice names one finding, and an allowed one names none.
          const reported = `${entry.id}: ${field.path.replaceAll('[]', '')} reads like a ${named}, declares ${declared ?? 'nothing'}`
          // A declaration narrower than the name is what the rule wants: `title-model` holds a route where a `model` id
          // would sit, and its control picks all three (the model, the account, the effort).
          const refines = declared !== undefined && declared.endsWith(`-${named}`)
          if (declared === named || refines || allowed.has(`${entry.id}: ${field.path}`) || problems.includes(reported)) continue
          problems.push(reported)
        }
      }
      assert.deepStrictEqual(problems, [], 'annotate the Schema with `[settingKindKey]: <model|secret|account>` so the form draws the picker')
    }),
  )

  it.effect('the inferrer names models and credentials by whole word, and never an account', () =>
    Effect.sync(() => {
      for (const name of ['model', 'modelSummary', 'defaultModel', 'models', 'modelId']) assert.strictEqual(inferredKind(name), 'model', name)
      for (const name of ['apiKey', 'token', 'secret', 'credential', 'discordToken', 'relayToken']) assert.strictEqual(inferredKind(name), 'secret', name)
      for (const name of ['account', 'maxOutputTokens', 'tokens', 'endpoint', 'agentSecrets', 'credentialFile'])
        assert.notStrictEqual(inferredKind(name), 'secret', name)
      assert.strictEqual(inferredKind('modelSummaryText'), 'model', 'a model named after what it says is still a model')
      assert.isUndefined(inferredKind('account'), 'an account is declared, never inferred')
    }),
  )

  it.effect('the vision helper declares that the model it names must read images (x-requires)', () =>
    Effect.sync(() => {
      const schema = builtinPlugins.find(entry => entry.id === 'vision')?.configSchema
      assert.isDefined(schema, 'vision is a built-in with a config Schema')
      if (schema === undefined) return
      const model = fieldsOf(jsonSchemaOf(schema)).find(field => field.name === 'model')
      // An unset `vision.model` runs the cheapest model with vision, so the picker offers those first and reads that
      // default, never a blind model (`id-picker-component.ts` in web-plugin).
      assert.deepStrictEqual(model?.schema['x-requires'], ['vision'])
      assert.strictEqual(model?.schema['x-kind'], 'model')
    }),
  )

  it.effect('a declared kind is read through the bodies Effect writes it into', () =>
    Effect.sync(() => {
      assert.strictEqual(declaredKind({ type: 'string', allOf: [{ minLength: 1, [settingKindKey]: 'model' }] }), 'model')
      assert.strictEqual(declaredKind({ anyOf: [{ type: 'null' }, { type: 'string', [settingKindKey]: 'secret' }] }), 'secret')
      assert.isUndefined(declaredKind({ type: 'string' }))
    }),
  )
})
