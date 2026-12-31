import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type EventBus } from '@notrecode/events-bus'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type Plugin } from '@notrecode/kernel/plugin'
import { envSecrets, modelsConfig, modelsInvoke, type ModelsSettings, modelsPlugin, scriptedModels } from '@notrecode/models'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { fsRead, shellRun } from '@notrecode/tools-core/contracts'
import { Effect, FileSystem, Layer, Path, Stream } from 'effect'
import type { Prompt } from 'effect/ai'
import { Base64 } from 'effect/encoding'
import { FetchHttpClient } from 'effect/http'
import { artifactsDeliver, artifactsMaterialize, artifactsPut } from '../src/contracts.ts'
import { artifactsPlugin, type ArtifactsPluginOptions } from '../src/index.ts'
import { alice, scratch } from './harness.ts'

const encoder = new TextEncoder()

const agentIn = (thread: string): Invocation => ({
  participant: { id: 'claude', kind: 'agent', onBehalfOf: { id: 'alice', kind: 'human' } },
  scope: { thread },
  correlationId: `run-${thread}`,
})

const scripted = (prompts: Array<Prompt.Prompt>) =>
  scriptedModels({ turns: [{ text: ['seen'] }], repeat: true, vision: true, onPrompt: prompt => prompts.push(prompt) })

const services = (input: { readonly database: string; readonly workspace: string; readonly models: ModelsSettings }) =>
  Layer.mergeAll(
    NodeServices.layer,
    SqlitePlatform.node({ filename: input.database }),
    memoryUsageStore,
    modelsConfig(input.models),
    envSecrets,
    FetchHttpClient.layer,
    Workspace.layer(input.workspace),
    ShellJobs.layer,
  )

type Services = Layer.Success<ReturnType<typeof services>> | EventBus

const uploadKernel = (options: {
  readonly workspace: string
  readonly database: string
  readonly artifactsRoot: string
  readonly artifacts?: ArtifactsPluginOptions
  readonly providers?: ReadonlyArray<Plugin<Services>>
}) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(services({ database: options.database, workspace: options.workspace, models: {} }))
    const plugins: Array<Plugin<Services>> = [
      threadsPlugin,
      usagePlugin,
      modelsPlugin(),
      ...(options.providers ?? []),
      artifactsPlugin({ root: options.artifactsRoot, expose: false, localParticipant: alice.participant, ...options.artifacts }),
      toolsCorePlugin(),
    ]
    return yield* makeKernelWithBus(plugins).pipe(Effect.provideContext(context))
  })

describe('uploads in the thread workspace', () => {
  it.live('delivery by path asks for a folder when tools-core is enabled but the thread has none', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const kernel = yield* uploadKernel({ workspace: dir.dir, database: dir.database, artifactsRoot: dir.root })
      const { id } = yield* kernel.invoke(threadsCreate, { title: 'No folder' }).pipe(withInvocation(alice))
      const inThread = withInvocation(agentIn(id))
      const refused = yield* Effect.flip(kernel.invoke(artifactsDeliver, { files: [{ path: 'report.md' }] }).pipe(inThread))
      assert(refused._tag === 'ArtifactRejected')
      assert.strictEqual(refused.reason, 'blocked-path')
      assert.include(refused.message, 'no folder')
      assert.include(refused.hint, 'Choose a folder')
      assert.notInclude(refused.hint, 'tools-core')

      const { files } = yield* kernel.invoke(artifactsDeliver, { files: [{ text: 'Ready', name: 'report.md' }] }).pipe(inThread)
      assert.deepInclude(files[0], { name: 'report.md', source: null })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live(
    'materializes an upload under .notrecode/uploads and shell and fs.read reach the same file',
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const workspace = dir.join('workspace')
        yield* fs.makeDirectory(workspace, { recursive: true })
        const kernel = yield* uploadKernel({ workspace, database: dir.database, artifactsRoot: dir.root })
        const content = 'hello upload\n'
        const { id: thread } = yield* kernel.invoke(threadsCreate, { title: 'uploads', project: workspace }).pipe(withInvocation(alice))
        const artifact = yield* kernel
          .invoke(artifactsPut, { base64: Base64.encode(encoder.encode(content)), name: 'notes.txt', thread })
          .pipe(withInvocation(alice))
        const materialized = yield* kernel.invoke(artifactsMaterialize, { artifactId: artifact.id, name: 'notes.txt' }).pipe(withInvocation(agentIn(thread)))
        const expected = `.notrecode/uploads/${artifact.id.slice('sha256:'.length, 'sha256:'.length + 16)}-notes.txt`
        assert.strictEqual(materialized.path, expected)
        assert.strictEqual(materialized.bytes, content.length)
        assert.strictEqual(yield* fs.readFileString(path.join(workspace, expected)), content)
        assert.strictEqual(yield* fs.readFileString(path.join(workspace, '.notrecode/uploads/.gitignore')), '*\n')

        const read = yield* kernel.invoke(fsRead, { path: expected }).pipe(withInvocation(agentIn(thread)))
        assert.strictEqual(read.content, '1: hello upload')
        const realWorkspace = yield* fs.realPath(workspace)
        const shell = yield* kernel.invoke(shellRun, { command: `pwd -P; /bin/cat '${expected}'` }).pipe(withInvocation(agentIn(thread)))
        assert.isTrue(shell._tag === 'Completed')
        if (shell._tag !== 'Completed') return
        assert.strictEqual(shell.exitCode, 0)
        assert.strictEqual(shell.stdout, `${realWorkspace}\n${content}`)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    'tells the model the workspace path only when materializeUploads is on',
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const workspace = dir.join('workspace')
        yield* fs.makeDirectory(workspace, { recursive: true })
        const content = 'hello upload\n'

        const prompts: Array<Prompt.Prompt> = []
        const withPath = yield* uploadKernel({
          workspace,
          database: dir.database,
          artifactsRoot: dir.root,
          artifacts: { materializeUploads: true },
          providers: [scripted(prompts)],
        })
        const { id: thread } = yield* withPath.invoke(threadsCreate, { title: 'uploads', project: workspace }).pipe(withInvocation(alice))
        const artifact = yield* withPath
          .invoke(artifactsPut, { base64: Base64.encode(encoder.encode(content)), name: 'notes.txt', thread })
          .pipe(withInvocation(alice))
        yield* Stream.runCollect(
          withPath.stream(modelsInvoke, {
            model: 'scripted/default',
            messages: [
              { role: 'user', content: 'read it', attachments: [{ _tag: 'Ref', uri: artifact.uri, mediaType: artifact.mediaType, name: 'notes.txt' }] },
            ],
          }),
        ).pipe(withInvocation(agentIn(thread)))
        const expected = `.notrecode/uploads/${artifact.id.slice('sha256:'.length, 'sha256:'.length + 16)}-notes.txt`
        const texts = prompts[0]?.content.flatMap(message =>
          message.role === 'user' ? message.content.flatMap(part => (part.type === 'text' ? [part.text] : [])) : [],
        )
        assert.isTrue(
          texts?.some(text => text.includes(expected) && text.includes('in this workspace at')),
          'the model is told the path',
        )
        assert.strictEqual(yield* fs.readFileString(path.join(workspace, expected)), content)

        const offPrompts: Array<Prompt.Prompt> = []
        const offDir = yield* scratch
        const offWorkspace = offDir.join('workspace')
        yield* fs.makeDirectory(offWorkspace, { recursive: true })
        const offKernel = yield* uploadKernel({
          workspace: offWorkspace,
          database: offDir.database,
          artifactsRoot: offDir.root,
          providers: [scripted(offPrompts)],
        })
        const { id: offThread } = yield* offKernel.invoke(threadsCreate, { title: 'uploads', project: offWorkspace }).pipe(withInvocation(alice))
        const offArtifact = yield* offKernel
          .invoke(artifactsPut, { base64: Base64.encode(encoder.encode(content)), name: 'notes.txt', thread: offThread })
          .pipe(withInvocation(alice))
        yield* Stream.runCollect(
          offKernel.stream(modelsInvoke, {
            model: 'scripted/default',
            messages: [
              { role: 'user', content: 'read it', attachments: [{ _tag: 'Ref', uri: offArtifact.uri, mediaType: offArtifact.mediaType, name: 'notes.txt' }] },
            ],
          }),
        ).pipe(withInvocation(agentIn(offThread)))
        assert.isFalse(yield* fs.exists(path.join(offWorkspace, '.notrecode')), 'off by default, the thread tree is untouched')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )
})
