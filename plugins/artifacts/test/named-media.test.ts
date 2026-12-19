import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type Message, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { Effect, Exit, FileSystem, Schema } from 'effect'
import { artifactsCopyNamed, artifactsGet, artifactsMedia } from '../src/contracts.ts'
import { unshownKind } from '../src/message-media.ts'
import { alice, artifactsKernel, pngBase64, pngBytes, scratch } from './harness.ts'

const agent: Invocation = { participant: { id: 'agent:coder', kind: 'agent', onBehalfOf: alice.participant }, scope: {}, correlationId: 'corr-agent' }
/** Claude Code posting through notrecode's MCP server, as thread ae2be877 seq 22903 was. */
const mcpAgent: Invocation = { participant: { id: 'mail:mcp:claude-code', kind: 'automation' }, scope: {}, correlationId: 'corr-mcp' }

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
      const { dir, fs, kernel, thread } = yield* fixture({ namedMedia: { maxBytes: 200, anyFolder: false } })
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

  it.live('by default a picture outside the workspace and temp folders stays a path; anyFolder: true copies it', () =>
    Effect.gen(function* () {
      const outside = (artifacts: Parameters<typeof fixture>[0]) =>
        Effect.gen(function* () {
          const { dir, fs, kernel, thread } = yield* fixture(artifacts)
          yield* fs.writeFile(dir.join('elsewhere', 'out.png'), pngBytes())
          const text = `![](${dir.join('elsewhere', 'out.png')})`
          return yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] }).pipe(withInvocation(agent))
        })
      const byDefault = yield* outside({})
      assert.deepStrictEqual(copies(byDefault), [], 'the default reads only the workspace, tools.readRoots and the temp folders')
      assert.lengthOf(unshown(byDefault), 1)
      const opted = yield* outside({ namedMedia: { anyFolder: true } })
      assert.deepStrictEqual(
        copies(opted).map(ref => ref.mediaType),
        ['image/png'],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  // Owner 2026-12-17: "Nothing exists at 4-organize-both-rails.png" under a message that named the folder, then the files.
  it.live('a bare name sits under the folder the message named before it, wherever that folder is', () =>
    Effect.gen(function* () {
      const { dir, fs, kernel, thread } = yield* fixture({ namedMedia: { anyFolder: true } })
      yield* fs.makeDirectory(dir.join('elsewhere', '.private'), { recursive: true })
      yield* fs.writeFile(dir.join('elsewhere', 'out.png'), pngBytes())
      yield* fs.writeFile(dir.join('elsewhere', '.private', 'key.png'), pngBytes())
      const text = `They are in ${dir.join('elsewhere')}/:\n\n- out.png\n- ${dir.join('elsewhere', '.private', 'key.png')}`
      const posted = yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] }).pipe(withInvocation(mcpAgent))
      assert.deepStrictEqual(
        copies(posted).map(ref => [ref.named, ref.mediaType]),
        [['out.png', 'image/png']],
      )
      assert.deepStrictEqual(
        unshown(posted).map(each => each.path),
        [dir.join('elsewhere', '.private', 'key.png')],
        'a hidden folder stays closed anywhere',
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a picture an agent message named before it existed is copied on demand, and only one that message names', () =>
    Effect.gen(function* () {
      const { dir, fs, kernel, thread } = yield* fixture({ namedMedia: { anyFolder: true } })
      const text = `Shots in ${dir.join('elsewhere')}/: later.png`
      const posted = yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] }).pipe(withInvocation(mcpAgent))
      assert.deepStrictEqual(copies(posted), [])
      yield* fs.writeFile(dir.join('elsewhere', 'later.png'), pngBytes())
      yield* fs.writeFile(dir.join('elsewhere', 'other.png'), pngBytes())

      const stored = yield* kernel.invoke(artifactsCopyNamed, { thread: thread.id, seq: posted.seq, named: 'later.png' }).pipe(withInvocation(alice))
      assert.strictEqual(stored.mediaType, 'image/png')
      const kept = yield* kernel.invoke(artifactsGet, { id: stored.uri.slice('artifact:'.length), include: 'base64' })
      assert.strictEqual(kept.base64, pngBase64)

      const unnamed = yield* kernel
        .invoke(artifactsCopyNamed, { thread: thread.id, seq: posted.seq, named: 'other.png' })
        .pipe(withInvocation(alice), Effect.exit)
      assert.isTrue(Exit.isFailure(unnamed), 'a path the message does not name is never read')
      const said = yield* kernel
        .invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: `mine: ${dir.join('elsewhere', 'other.png')}` }] })
        .pipe(withInvocation(alice))
      const person = yield* kernel
        .invoke(artifactsCopyNamed, { thread: thread.id, seq: said.seq, named: dir.join('elsewhere', 'other.png') })
        .pipe(withInvocation(alice), Effect.exit)
      assert.isTrue(Exit.isFailure(person), 'a person’s message is never read on their behalf')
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

/** `workspace.root` as the workspaces plugin answers it: the thread's own folder in its scope, the server's checkout outside. */
const threadWorkspaceAt = (input: { readonly thread: string; readonly server: string }) =>
  definePlugin({
    id: 'test-thread-workspace',
    version: '0.0.0',
    operations: [workspaceRoot],
    setup: Effect.succeed([
      contribute(workspaceRoot).impl({
        name: 'test',
        strength: 'default',
        run: () => Effect.map(CurrentInvocation, invocation => ({ root: invocation.scope.thread === undefined ? input.server : input.thread })),
      }),
    ]),
  })

/** A thread working in `thread/` on a server whose own checkout is `server/`. */
const threadFixture = Effect.gen(function* () {
  const dir = yield* scratch
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(dir.join('thread', 'plugins', 'triggers', 'artifacts'), { recursive: true })
  yield* fs.makeDirectory(dir.join('thread', 'plugins', 'other', 'artifacts'), { recursive: true })
  yield* fs.makeDirectory(dir.join('server'), { recursive: true })
  const kernel = yield* artifactsKernel({ scratch: dir, providers: [threadWorkspaceAt({ thread: dir.join('thread'), server: dir.join('server') })] })
  const thread = yield* kernel.invoke(threadsCreate, { title: 'shots' }).pipe(withInvocation(alice))

  return { dir, fs, kernel, thread }
})

// Owner 2026-12-19: `phone-trigger-chip-01-message.webp` previewed as `<server checkout>/phone-trigger-chip-01-message.webp`.
describe('a bare or relative name resolves where the thread’s agent meant it', () => {
  it.live('against the thread’s workspace, not the server’s checkout, when the poster’s call names no thread', () =>
    Effect.gen(function* () {
      const { dir, fs, kernel, thread } = yield* threadFixture
      yield* fs.writeFile(dir.join('thread', 'phone.png'), pngBytes())
      const posted = yield* kernel
        .invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'See `phone.png`.' }] })
        .pipe(withInvocation(mcpAgent))
      assert.deepStrictEqual(
        copies(posted).map(ref => ref.named),
        ['phone.png'],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('as the one file of that name the run wrote or read, wherever in the workspace it sits', () =>
    Effect.gen(function* () {
      const { dir, fs, kernel, thread } = yield* threadFixture
      const written = dir.join('thread', 'plugins', 'triggers', 'artifacts', 'chip.webp')
      yield* fs.writeFile(written, pngBytes())
      yield* kernel
        .invoke(messagesSend, {
          thread: thread.id,
          parts: [{ _tag: 'ToolCall', callId: 'w1', tool: 'Write', input: { file_path: written } }],
        })
        .pipe(withInvocation(mcpAgent))
      const posted = yield* kernel
        .invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Proof: `chip.webp`.' }] })
        .pipe(withInvocation(mcpAgent))
      assert.deepStrictEqual(
        copies(posted).map(ref => ref.named),
        ['chip.webp'],
      )
      assert.deepStrictEqual(unshown(posted), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('two files of that name stay words with why, never a picture of the wrong one', () =>
    Effect.gen(function* () {
      const { dir, fs, kernel, thread } = yield* threadFixture
      const first = dir.join('thread', 'plugins', 'triggers', 'artifacts', 'chip.webp')
      const second = dir.join('thread', 'plugins', 'other', 'artifacts', 'chip.webp')
      yield* fs.writeFile(first, pngBytes())
      yield* fs.writeFile(second, pngBytes())
      yield* kernel
        .invoke(messagesSend, {
          thread: thread.id,
          parts: [
            { _tag: 'ToolCall', callId: 'r1', tool: 'Read', input: { file_path: first } },
            { _tag: 'ToolResult', callId: 'l1', output: `plugins/other/artifacts/chip.webp\n`, isError: false },
          ],
        })
        .pipe(withInvocation(mcpAgent))
      const posted = yield* kernel
        .invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Proof: `chip.webp`.' }] })
        .pipe(withInvocation(mcpAgent))
      assert.deepStrictEqual(copies(posted), [])
      assert.deepStrictEqual(
        unshown(posted).map(each => each.path),
        ['chip.webp'],
      )
      assert.include(unshown(posted)[0]?.reason, 'plugins/other/artifacts/chip.webp')
      assert.notInclude(unshown(posted)[0]?.reason, dir.join('server'))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('copied on demand from the page, the name resolves in the message’s thread too', () =>
    Effect.gen(function* () {
      const { dir, fs, kernel, thread } = yield* threadFixture
      const posted = yield* kernel
        .invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Soon: `later.png`.' }] })
        .pipe(withInvocation(mcpAgent))
      assert.deepStrictEqual(copies(posted), [])
      yield* fs.writeFile(dir.join('thread', 'later.png'), pngBytes())
      const stored = yield* kernel.invoke(artifactsCopyNamed, { thread: thread.id, seq: posted.seq, named: 'later.png' }).pipe(withInvocation(alice))
      assert.strictEqual(stored.mediaType, 'image/png')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
