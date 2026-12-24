import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { InvalidInput } from '@notrecode/kernel/errors'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { local } from '@notrecode/runtime'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { type Authenticated, layerStaticTokens, serve } from '@notrecode/transport'
import { connect } from '@notrecode/transport/client'
import { ConfigProvider, Effect, FileSystem, Layer, Path } from 'effect'
import { Base64, Hex } from 'effect/encoding'
import { webBuiltins } from '../src/server/profile.ts'
import { provideAttachmentReads } from '../src/web/shell/attachment-reads.ts'
import { uploadAttachments } from '@notrecode/threads/web/attachment-io'
import { partBytes } from '@notrecode/threads/web/early-uploads'
import { maxBytes } from '@notrecode/threads/web/attachments'

const owner: Authenticated = { participant: { id: 'owner', kind: 'human' }, scope: {} }
const maxFrameBytes = 64 * 1024

/** A screenshot-sized PNG: the signature, then `size` bytes unique to `index`. */
const screenshot = (index: number, size: number) => {
  const bytes = new Uint8Array(size)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, index])
  return { name: `shot-${index}.png`, mediaType: 'image/png', size, dataUrl: `data:image/png;base64,${Base64.encode(bytes)}` }
}

/**
 * The composer's send path against a real server whose frame limit is smaller than the files together: each file goes
 * in its own request, so the message carries all of them, where one `messages.send` holding them inline is refused.
 */
describe('sending many attachments from the web composer', () => {
  it.layer(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor), { excludeTestServices: true })(it => {
    it.effect(
      'uploads each file in its own frame, so files larger together than one frame all arrive',
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem
            const path = yield* Path.Path
            const home = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-upload-' }), 'home')
            yield* fs.makeDirectory(home, { recursive: true })
            yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({}))
            const runtime = local({ project: null, pluginLoad: 'off', builtins: webBuiltins({ scriptedTurns: undefined, project: null }) })
            const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
            yield* Effect.gen(function* () {
              const kernel = yield* Kernel
              const server = yield* serve({ expose: ['messages.send', 'artifacts.put'], maxFrameBytes }).pipe(
                Effect.provide(layerStaticTokens(new Map([['owner-token', owner]]))),
              )
              const client = yield* connect(server.wsUrl, { token: 'owner-token' })
              const thread = yield* kernel.invoke(threadsCreate, { title: 'screenshots' })
              const files = [1, 3, 5].map(index => ({ ...screenshot(index, 30 * 1024), imageRef: `@Image${index}` }))

              const inline = yield* Effect.flip(
                client.invoke(messagesSend, { thread: thread.id, parts: [], attachments: files.map(file => ({ base64: file.dataUrl, name: file.name })) }),
              )
              assert.instanceOf(inline, InvalidInput, 'together the files overflow one frame')

              provideAttachmentReads()

              const parts = yield* uploadAttachments(client, { threadId: thread.id, files, correlationId: '' })
              yield* client.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'look' }, ...parts] })
              const [message] = (yield* kernel.invoke(messagesList, { thread: thread.id })).messages
              assert.deepStrictEqual(
                message?.parts.flatMap(part => (part._tag === 'AttachmentRef' ? [[part.name, part.imageRef]] : [])),
                files.map(file => [file.name, file.imageRef]),
              )
            }).pipe(Effect.provide(runtime.pipe(Layer.provide(environment))))
          }),
        ),
      30_000,
    )

    it.effect(
      'the largest file the composer takes goes in parts of about 1 MB and is stored whole, byte for byte',
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem
            const path = yield* Path.Path
            const home = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-upload-' }), 'home')
            yield* fs.makeDirectory(home, { recursive: true })
            yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({}))
            const runtime = local({ project: null, pluginLoad: 'off', builtins: webBuiltins({ scriptedTurns: undefined, project: null }) })
            const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
            yield* Effect.gen(function* () {
              const kernel = yield* Kernel
              const server = yield* serve({ expose: ['artifacts.put', 'artifacts.putPart'], maxFrameBytes: 2 * partBytes }).pipe(
                Effect.provide(layerStaticTokens(new Map([['owner-token', owner]]))),
              )
              const client = yield* connect(server.wsUrl, { token: 'owner-token' })
              const thread = yield* kernel.invoke(threadsCreate, { title: 'annual report' })
              // Every megabyte differs, so a part lost, repeated or out of place changes the digest.
              const bytes = new Uint8Array(maxBytes)
              for (let at = 0; at < maxBytes; at += 4096) bytes[at] = (at / 4096) % 251
              bytes.set(new TextEncoder().encode('%PDF-1.7\n'))
              const report = {
                name: 'report.pdf',
                mediaType: 'application/pdf',
                size: maxBytes,
                dataUrl: `data:application/pdf;base64,${Base64.encode(bytes)}`,
              }

              provideAttachmentReads()

              const [part] = yield* uploadAttachments(client, { threadId: thread.id, files: [report], correlationId: '' })
              assert.strictEqual(part?.size, maxBytes)
              assert.strictEqual(part?.mediaType, 'application/pdf')
              const digest = new Uint8Array(yield* Effect.promise(() => crypto.subtle.digest('SHA-256', bytes)))
              assert.strictEqual(part?.uri, `artifact:sha256:${Hex.encode(digest)}`)
            }).pipe(Effect.provide(runtime.pipe(Layer.provide(environment))))
          }),
        ),
      60_000,
    )
  })
})
