import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute, definePlugin, type Invocation, withInvocation } from '@maocode/kernel'
import { type Message, messagesSend, threadsCreate } from '@maocode/threads/contracts'
import { workspaceRoot } from '@maocode/tools-core/contracts'
import { Effect, FileSystem, Schema } from 'effect'
import { artifactsGet, artifactsMedia } from '../src/contracts.ts'
import { unshownKind } from '../src/message-media.ts'
import { alice, artifactsKernel, pngBase64, pngBytes, scratch } from './harness.ts'

const agent: Invocation = { participant: { id: 'agent:coder', kind: 'agent', onBehalfOf: alice.participant }, scope: {}, correlationId: 'corr-agent' }

/** `workspace.root` answering `root`, as tools-core or the workspaces plugin would. */
const workspaceAt = (root: string) =>
  definePlugin({
    id: 'test-workspace',
    version: '0.0.0',
    operations: [workspaceRoot],
    setup: Effect.succeed([contribute(workspaceRoot).impl({ name: 'test', strength: 'default', run: () => Effect.succeed({ root }) })]),
  })

const copies = (message: Message) => message.parts.flatMap(part => (part._tag === 'AttachmentRef' ? [part] : []))
const decodeUnshown = Schema.decodeUnknownSync(Schema.Struct({ items: Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })) }))
const unshown = (message: Message) =>
  message.parts.flatMap(part => (part._tag === 'Extension' && part.kind === unshownKind ? decodeUnshown(part.data).items : []))

/** A workspace with `shots/b.png`, a temp folder with `shot.png`, and a kernel copying from that temp folder. */
const fixture = (artifacts: Parameters<typeof artifactsKernel>[0]['artifacts'] = {}) =>
  Effect.gen(function* () {
    const dir = yield* scratch
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(dir.join('ws', 'shots'), { recursive: true })
    yield* fs.makeDirectory(dir.join('tmp', '.hidden'), { recursive: true })
    yield* fs.makeDirectory(dir.join('elsewhere'), { recursive: true })
    yield* fs.writeFile(dir.join('ws', 'shots', 'b.png'), pngBytes())
    yield* fs.writeFile(dir.join('tmp', 'shot.png'), pngBytes())
    const kernel = yield* artifactsKernel({
      scratch: dir,
      artifacts: { ...artifacts, namedMedia: { extraRoots: [dir.join('tmp')], ...artifacts.namedMedia } },
      providers: [workspaceAt(dir.join('ws'))],
    })
    const thread = yield* kernel.invoke(threadsCreate, { title: 'shots' }).pipe(withInvocation(alice))
    return { dir, fs, kernel, thread }
  })

describe('pictures an agent names are copied as the message is posted', () => {
  it.live('a temp-folder path and a workspace path become copies the page can draw, kept after the files go', () =>
    Effect.gen(function* () {
      const { dir, fs, kernel, thread } = yield* fixture()
      const text = `Before ![desktop](${dir.join('tmp', 'shot.png')}) and after ![](shots/b.png), same as [link](file://${dir.join('tmp', 'shot.png')}).`
      const posted = yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] }).pipe(withInvocation(agent))
      const refs = copies(posted)
      assert.deepStrictEqual(
        refs.map(ref => ref.named),
        [dir.join('tmp', 'shot.png'), 'shots/b.png'],
      )
      assert.deepStrictEqual(
        refs.map(ref => ref.mediaType),
        ['image/png', 'image/png'],
      )
      // Each picture's pixel size travels with it, so a page reserves its box before the bytes arrive.
      assert.deepStrictEqual(
        refs.map(ref => [ref.width, ref.height]),
        [
          [1, 1],
          [1, 1],
        ],
      )
      assert.deepStrictEqual(unshown(posted), [])
      // The text is what the agent wrote: the copies sit beside it.
      assert.deepStrictEqual(posted.parts[0], { _tag: 'Text', text })
      yield* fs.remove(dir.join('tmp', 'shot.png'))
      const kept = yield* kernel.invoke(artifactsGet, { id: (refs[0]?.uri ?? '').slice('artifact:'.length), include: 'base64' })
      assert.strictEqual(kept.base64, pngBase64)
      assert.match(kept.handle.path, /^\/artifacts\/sha256%3A[0-9a-f]{64}\?token=/u)
      assert.isTrue(kept.artifact.pinned)
      assert.strictEqual(kept.artifact.thread, thread.id)
      // The Media panel lists each copy once, served from its read handle, never the path beside it.
      const media = yield* kernel.invoke(artifactsMedia, { thread: thread.id })
      assert.deepStrictEqual(
        media.items.map(item => [item.uri, item.source]),
        refs.map(ref => [ref.uri, 'attachment']).slice(0, 1),
      )
      assert.match(media.items[0]?.src ?? '', /^\/artifacts\//u)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a person’s message keeps its paths: nothing is read on their behalf', () =>
    Effect.gen(function* () {
      const { dir, kernel, thread } = yield* fixture()
      const posted = yield* kernel
        .invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: `look ![](${dir.join('tmp', 'shot.png')})` }] })
        .pipe(withInvocation(alice))
      assert.strictEqual(posted.parts.length, 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('what cannot be copied stays a path, with why and the next step', () =>
    Effect.gen(function* () {
      const { dir, fs, kernel, thread } = yield* fixture({ namedMedia: { maxBytes: 200 } })
      yield* fs.writeFile(dir.join('elsewhere', 'out.png'), pngBytes())
      yield* fs.writeFile(dir.join('tmp', '.hidden', 'key.png'), pngBytes())
      yield* fs.writeFileString(dir.join('tmp', 'notes.png'), 'not a picture')
      yield* fs.writeFile(dir.join('tmp', 'big.png'), new Uint8Array(400))
      const named = ['elsewhere/out.png', 'tmp/.hidden/key.png', 'tmp/notes.png', 'tmp/big.png', 'tmp/gone.png'].map(each => dir.join(...each.split('/')))
      const text = named.map(each => `![](${each})`).join(' ')
      const posted = yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] }).pipe(withInvocation(agent))
      assert.deepStrictEqual(copies(posted), [])
      const reasons = unshown(posted)
      assert.deepStrictEqual(
        reasons.map(each => each.path),
        named,
      )
      assert.include(reasons[0]?.reason, 'artifacts.namedMedia.extraRoots')
      assert.include(reasons[1]?.reason, 'artifacts.namedMedia.extraRoots')
      assert.include(reasons[2]?.reason, 'not a picture or a video')
      assert.include(reasons[3]?.reason, 'artifacts.namedMedia.maxBytes')
      assert.include(reasons[4]?.reason, 'does not exist on the server')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('an image a tool answered with (Claude Code’s Read, an MCP screenshot) is stored and kept as a reference', () =>
    Effect.gen(function* () {
      const { kernel, thread } = yield* fixture()
      const claude = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngBase64 } }
      const mcp = { type: 'image', data: pngBase64, mimeType: 'image/png' }
      const posted = yield* kernel
        .invoke(messagesSend, {
          thread: thread.id,
          parts: [
            { _tag: 'ToolResult', callId: 'c1', output: { content: [claude, { type: 'text', text: 'read 1 file' }] }, isError: false },
            { _tag: 'ToolResult', callId: 'c2', output: [mcp], isError: false },
          ],
        })
        .pipe(withInvocation(agent))
      const outputs = posted.parts.flatMap(part => (part._tag === 'ToolResult' ? [JSON.stringify(part.output)] : []))
      for (const output of outputs) {
        assert.notInclude(output, pngBase64)
        assert.match(output, /"type":"image","uri":"artifact:sha256:[0-9a-f]{64}","mediaType":"image\/png","size":\d+,"width":1,"height":1/u)
      }
      assert.include(outputs[0], 'read 1 file')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('namedMedia.enabled: false leaves an agent’s message as written', () =>
    Effect.gen(function* () {
      const { dir, kernel, thread } = yield* fixture({ namedMedia: { enabled: false } })
      const posted = yield* kernel
        .invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: `![](${dir.join('tmp', 'shot.png')})` }] })
        .pipe(withInvocation(agent))
      assert.strictEqual(posted.parts.length, 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
