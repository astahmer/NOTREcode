import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { PromptLinkInvalid, promptLinksMake, promptLinksOpen } from '../src/contracts.ts'
import { PromptLinksOptions } from '../src/settings.ts'
import { promptLinksPlugin } from '../src/index.ts'
import { readPromptLinkParams, withoutPromptLinkParams } from '../src/url.ts'

const projectsList = defineOperation({
  id: 'projects.list',
  kind: 'query',
  exposure: ['default'],
  description: 'fixture: the folders threads run in',
  input: Schema.Struct({ images: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({
    projects: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        name: Schema.String,
        lastUsedAt: Schema.Number,
      }),
    ),
  }),
})

const modelsList = defineOperation({
  id: 'models.list',
  kind: 'query',
  exposure: ['default'],
  description: 'fixture: the models this installation can call',
  input: Schema.Struct({ provider: Schema.optionalKey(Schema.String) }),
  output: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      provider: Schema.String,
      available: Schema.Boolean,
    }),
  ),
})

const agentExternalModels = defineOperation({
  id: 'agent.external.models',
  kind: 'query',
  exposure: ['default'],
  description: 'fixture: an external CLI’s model catalog',
  input: Schema.Struct({ agent: Schema.String }),
  output: Schema.Struct({
    choices: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        resolves: Schema.optionalKey(Schema.String),
        available: Schema.Boolean,
      }),
    ),
  }),
})

const webPublicOrigin = defineOperation({
  id: 'web.publicOrigin',
  kind: 'query',
  exposure: ['default'],
  description: 'fixture: the origin another machine reaches this server at',
  input: Schema.Struct({}),
  output: Schema.Struct({ origin: Schema.NullOr(Schema.String) }),
})

const threadsCreate = defineOperation({
  id: 'threads.create',
  kind: 'mutation',
  exposure: ['default'],
  description: 'fixture: a thread creation that a link must never call',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
})

const agentRun = defineOperation({
  id: 'agent.run',
  kind: 'mutation',
  exposure: ['default'],
  description: 'fixture: a run start that a link must never call',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
})

interface Fixture {
  readonly projects: ReadonlyArray<{ readonly path: string; readonly name: string; readonly lastUsedAt: number }>
  readonly models: ReadonlyArray<{ readonly id: string; readonly provider: string; readonly available: boolean }>
  readonly external?: ReadonlyArray<{ readonly id: string; readonly resolves?: string; readonly available: boolean }>
  readonly origin?: string | null
  readonly calls?: Array<string>
}

const fixture = (options: Fixture) =>
  definePlugin({
    id: 'prompt-links-fixture',
    version: '0.0.0',
    operations: [
      projectsList,
      modelsList,
      toolsExposed,
      threadsCreate,
      agentRun,
      ...(options.external === undefined ? [] : [agentExternalModels]),
      ...(options.origin === undefined ? [] : [webPublicOrigin]),
    ],
    setup: Effect.succeed([
      contribute(projectsList).impl({
        name: 'fixture',
        run: () => {
          options.calls?.push('projects.list')
          return Effect.succeed({ projects: options.projects })
        },
      }),
      contribute(modelsList).impl({
        name: 'fixture',
        run: () => {
          options.calls?.push('models.list')
          return Effect.succeed(options.models)
        },
      }),
      contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) }),
      contribute(threadsCreate).impl({
        name: 'fixture',
        run: () => {
          options.calls?.push('threads.create')
          return Effect.succeed({})
        },
      }),
      contribute(agentRun).impl({
        name: 'fixture',
        run: () => {
          options.calls?.push('agent.run')
          return Effect.succeed({})
        },
      }),
      ...(options.external === undefined
        ? []
        : [
            contribute(agentExternalModels).impl({
              name: 'fixture',
              run: () => Effect.succeed({ choices: options.external ?? [] }),
            }),
          ]),
      ...(options.origin === undefined
        ? []
        : [
            contribute(webPublicOrigin).impl({
              name: 'fixture',
              run: () => Effect.succeed({ origin: options.origin ?? null }),
            }),
          ]),
    ]),
  })

const withPlatform = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('prompt links', () => {
  it.effect('opens a prompt link into a draft with its prompt, project and model, never starting a run', () =>
    withPlatform(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-prompt-links-' })
        const widget = path.join(root, 'acme', 'widget')
        const other = path.join(root, 'acme', 'other')
        yield* fs.makeDirectory(path.join(widget, '.git'), { recursive: true })
        yield* fs.makeDirectory(path.join(other, '.git'), { recursive: true })
        yield* fs.writeFileString(path.join(widget, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:Acme/Widget.git\n')
        yield* fs.writeFileString(path.join(other, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/other.git\n')
        const calls: Array<string> = []
        const kernel = yield* makeKernel([
          promptLinksPlugin(),
          fixture({
            projects: [
              { path: other, name: 'other', lastUsedAt: 2_000 },
              { path: widget, name: 'widget', lastUsedAt: 1_000 },
            ],
            models: [
              { id: 'scripted/default', provider: 'scripted', available: true },
              { id: 'scripted/alt', provider: 'scripted', available: true },
            ],
            calls,
          }),
        ])
        const draft = yield* kernel.invoke(promptLinksOpen, {
          prompt: 'Fix the failing build\u200b now',
          repo: 'acme/widget',
          provider: 'scripted',
          model: 'alt',
        })
        assert.strictEqual(draft.prompt, 'Fix the failing build now')
        assert.strictEqual(draft.hiddenCharacters, 1)
        assert.deepStrictEqual(draft.project, { path: widget, name: 'widget' })
        assert.deepStrictEqual(draft.model, { model: 'scripted/alt', provider: 'scripted', agent: '' })
        assert.deepStrictEqual(
          draft.notes.map(note => note.code),
          ['hidden-characters'],
        )
        assert.include(draft.notes[0]?.message ?? '', '1 hidden character')
        assert.include(draft.notes[0]?.hint ?? '', 'press Send')
        assert.deepStrictEqual(calls, ['projects.list', 'models.list'], 'no thread is created and no run started')
        assert.notInclude(calls, 'threads.create')
        assert.notInclude(calls, 'agent.run')
      }),
    ),
  )

  it.effect('names an unknown project or model in a note with a next step instead of failing the draft', () =>
    withPlatform(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([
          promptLinksPlugin(),
          fixture({
            projects: [],
            models: [{ id: 'scripted/default', provider: 'scripted', available: true }],
          }),
        ])
        const draft = yield* kernel.invoke(promptLinksOpen, {
          prompt: 'Check the deploy',
          repo: 'someone/missing',
          provider: 'nope',
          model: 'ghost',
        })
        assert.strictEqual(draft.prompt, 'Check the deploy')
        assert.isNull(draft.project)
        assert.isNull(draft.model)
        assert.deepStrictEqual(
          draft.notes.map(note => note.code),
          ['project-unknown', 'model-unknown'],
        )
        assert.include(draft.notes[0]?.hint ?? '', 'notre projects add')
        assert.include(draft.notes[1]?.hint ?? '', 'notre models list')
      }),
    ),
  )

  it.effect('refuses malformed parameters with a hint, and caps the prompt at the configured length', () =>
    withPlatform(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([promptLinksPlugin(), fixture({ projects: [], models: [] })])
        const missing = yield* Effect.flip(kernel.invoke(promptLinksOpen, { repo: 'acme/widget' }))
        assert.instanceOf(missing, PromptLinkInvalid)
        assert.strictEqual(missing._tag, 'PromptLinkInvalid')
        assert.include(missing.hint, 'prompt=')
        const long = yield* Effect.flip(kernel.invoke(promptLinksOpen, { prompt: 'x'.repeat(8_001) }))
        assert.include(long.hint, '8000')
        const badRepo = yield* Effect.flip(kernel.invoke(promptLinksOpen, { prompt: 'hi', repo: 'not a repo!' }))
        assert.include(badRepo.hint, 'owner/name')
        const badPr = yield* Effect.flip(kernel.invoke(promptLinksOpen, { prompt: 'hi', pr: 'nope' }))
        assert.include(badPr.hint, 'owner/name/123')
        const capped = yield* makeKernel([promptLinksPlugin({ maxPromptLength: 5 }), fixture({ projects: [], models: [] })])
        const over = yield* Effect.flip(capped.invoke(promptLinksOpen, { prompt: 'sixsix' }))
        assert.include(over.hint, '5')
        const makeOver = yield* Effect.flip(capped.invoke(promptLinksMake, { prompt: 'sixsix' }))
        assert.include(makeOver.hint, '5')
        const badOrigin = yield* Effect.flip(
          makeKernel([promptLinksPlugin(), fixture({ projects: [], models: [] })]).pipe(
            Effect.flatMap(live => live.invoke(promptLinksMake, { prompt: 'hi', origin: 'ftp://elsewhere' })),
          ),
        )
        assert.include(badOrigin.hint, 'http')
      }),
    ),
  )

  it.effect('builds a link that opens to the same draft fields', () =>
    withPlatform(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-prompt-links-' })
        const widget = path.join(root, 'widget')
        yield* fs.makeDirectory(path.join(widget, '.git'), { recursive: true })
        yield* fs.writeFileString(path.join(widget, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/widget\n')
        const kernel = yield* makeKernel([
          promptLinksPlugin(),
          fixture({
            projects: [{ path: widget, name: 'widget', lastUsedAt: 1 }],
            models: [{ id: 'scripted/alt', provider: 'scripted', available: true }],
            origin: 'https://public.example/',
          }),
        ])
        const made = yield* kernel.invoke(promptLinksMake, {
          prompt: 'Fix the build',
          repo: 'acme/widget',
          provider: 'scripted',
          model: 'alt',
        })
        assert.include(made.url, 'https://public.example/?')
        const parsed = new URL(made.url)
        assert.strictEqual(parsed.pathname, '/')
        const params = readPromptLinkParams(parsed.search)
        assert.deepStrictEqual(params, {
          prompt: 'Fix the build',
          repo: 'acme/widget',
          provider: 'scripted',
          model: 'alt',
        })
        const opened = yield* kernel.invoke(promptLinksOpen, params ?? {})
        assert.strictEqual(opened.prompt, 'Fix the build')
        assert.deepStrictEqual(opened.project, { path: widget, name: 'widget' })
        assert.deepStrictEqual(opened.model, { model: 'scripted/alt', provider: 'scripted', agent: '' })
        const local = yield* makeKernel([promptLinksPlugin(), fixture({ projects: [], models: [] })])
        const relative = yield* local.invoke(promptLinksMake, { prompt: 'Fix the build' })
        assert.isTrue(relative.url.startsWith('/?prompt=Fix+the+build') || relative.url.startsWith('/?prompt=Fix%20the%20build'))
        const explicit = yield* kernel.invoke(promptLinksMake, { prompt: 'Fix', origin: 'https://notre.example/' })
        assert.isTrue(explicit.url.startsWith('https://notre.example/?prompt=Fix'))
        assert.strictEqual(withoutPromptLinkParams('?thread=t1&prompt=hi&repo=a%2Fb&panel=p1'), '?thread=t1&panel=p1')
      }),
    ),
  )

  it.effect('exposes both operations as tools on every channel', () =>
    withPlatform(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([promptLinksPlugin(), fixture({ projects: [], models: [] })])
        const exposed = yield* kernel.invoke(toolsExposed, {})
        const entries = exposed.flatMap(entry =>
          entry._tag === 'Tool' && entry.operation.startsWith('promptLinks.') ? [[entry.operation, entry.cli?.path, entry.omit ?? null]] : [],
        )
        assert.deepStrictEqual(entries, [
          ['promptLinks.open', ['prompt-links', 'open'], null],
          ['promptLinks.make', ['prompt-links', 'make'], null],
        ])
        assert.strictEqual(promptLinksOpen.kind, 'query')
        assert.strictEqual(promptLinksMake.kind, 'query')
        assert.deepStrictEqual(promptLinksOpen.exposure, ['default'])
        assert.deepStrictEqual(promptLinksMake.exposure, ['default'])
      }),
    ),
  )

  it('takes an optional prompt cap, defaulting to 8,000 characters', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(PromptLinksOptions)({}), {})
    assert.strictEqual(Schema.decodeUnknownSync(PromptLinksOptions)({ maxPromptLength: 10 }).maxPromptLength, 10)
    assert.throws(() => Schema.decodeUnknownSync(PromptLinksOptions)({ maxPromptLength: 0 }))
  })
})
