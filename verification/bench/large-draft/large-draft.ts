import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Console, Effect, FileSystem, Path, Queue, Stdio, Stream } from 'effect'
import { Base64 } from 'effect/encoding'
import * as Y from '../../../plugins/drafts/node_modules/yjs/dist/yjs.mjs'
import { makeKernelWithBus } from '../../../packages/events-bus/src/testing.ts'
import { CurrentInvocation, withInvocation, type Invocation } from '../../../packages/kernel/src/invocation.ts'
import { SqlitePlatform } from '../../../packages/storage/src/platform-sqlite.ts'
import { draftsCreate, draftsUpdate, draftsWatch, type DraftEvent } from '../../../plugins/drafts/src/contracts.ts'
import { makeDraftsPlugin } from '../../../plugins/drafts/src/plugin.ts'
import type { DraftField } from '../../../plugins/drafts/src/ui/draft-field.ts'
import { bindDraft, type DraftClient } from '../../../plugins/drafts/src/ui/draft-sync.ts'

/**
 * What one key press costs in a shared draft of a given size, on the server (`drafts.update` until a watcher has the
 * edit) and in the page (`bindDraft` alone, against a server that answers at once). No threshold: README.md has the numbers.
 *
 *   node verification/bench/large-draft/large-draft.ts [characters…]
 */

const presses = 80
const alice: Invocation = { participant: { id: 'alice', kind: 'human' }, scope: {}, correlationId: 'bench' }
const line = 'A line of a long shared draft, as somebody pastes a log into it.\n'
const textOf = (characters: number) => line.repeat(Math.ceil(characters / line.length)).slice(0, characters)

const quantile = (values: ReadonlyArray<number>, at: number) =>
  [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * at))] ?? 0
const rounded = (value: number) => Math.round(value * 100) / 100
const spread = (values: ReadonlyArray<number>) => ({
  median: rounded(quantile(values, 0.5)),
  p95: rounded(quantile(values, 0.95)),
  max: rounded(Math.max(...values)),
})
const now = Effect.map(Clock.currentTimeNanos, nanos => Number(nanos) / 1e6)

/** An editor's document at `state`, and the update each key press makes. */
const editorOf = (state: string) => {
  const doc = new Y.Doc()
  const bytes = Base64.decode(state)
  if (bytes._tag === 'Failure') throw new Error('the draft state is not base64')
  Y.applyUpdate(doc, bytes.success)
  let last: Uint8Array = new Uint8Array()
  doc.on('update', (update: Uint8Array) => (last = update))
  const text = doc.getText('text')
  return () => {
    text.insert(text.length, 'x')
    return Base64.encode(last)
  }
}

const server = (characters: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'large-draft.db')
    return yield* Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([makeDraftsPlugin()])
      const created = yield* kernel.invoke(draftsCreate, { text: textOf(characters) }).pipe(withInvocation(alice))
      const events = yield* Queue.unbounded<DraftEvent>()
      yield* kernel.stream(draftsWatch, { draftId: created.draft.id }).pipe(
        Stream.provideService(CurrentInvocation, alice),
        Stream.runForEach(event => Queue.offer(events, event)),
        Effect.forkScoped,
      )
      yield* Queue.take(events)
      const press = editorOf(created.state)
      const took: Array<number> = []
      let bytes = 0
      for (let index = 0; index < presses; index += 1) {
        const update = press()
        const started = yield* now
        yield* kernel.invoke(draftsUpdate, { draftId: created.draft.id, update }).pipe(withInvocation(alice))
        const event = yield* Queue.take(events)
        took.push((yield* now) - started)
        bytes = JSON.stringify(event).length
      }

      return { ...spread(took), eventBytes: bytes }
    }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
  }).pipe(Effect.scoped)

/** The few parts of a page `bindDraft` touches. */
const page = Object.assign(new EventTarget(), { activeElement: null })
class BenchInput extends Event {
  readonly isComposing = false
}
Object.assign(globalThis, { document: page, InputEvent: BenchInput, requestAnimationFrame: (run: () => void) => setTimeout(run, 0) })
if (!('addEventListener' in globalThis)) Object.assign(globalThis, { addEventListener: () => {}, removeEventListener: () => {} })

const storageOf = (): Storage => {
  const items = new Map<string, string>()
  return {
    get length() {
      return items.size
    },
    clear: () => items.clear(),
    getItem: key => items.get(key) ?? null,
    key: index => [...items.keys()][index] ?? null,
    removeItem: key => void items.delete(key),
    setItem: (key, value) => void items.set(key, value),
  }
}

const client = (characters: number) =>
  Effect.gen(function* () {
    const doc = new Y.Doc()
    doc.getText('text').insert(0, textOf(characters))
    const state = Base64.encode(Y.encodeStateAsUpdate(doc))
    const feed = yield* Queue.unbounded<unknown>()
    yield* Queue.offer(feed, { _tag: 'Snapshot', draft: { title: 'Bench' }, state, seq: 0 })
    let seq = 0
    // oxlint-disable-next-line antislop/no-chained-type-assertions -- a typed client is a whole kernel, which this bench leaves out
    const answers = {
      invoke: (_operation: { readonly id: string }, input: { readonly update: string }) =>
        Effect.suspend(() => {
          seq += 1
          return Queue.offer(feed, { _tag: 'Updated', draftId: 'bench', title: 'Bench', update: input.update, characters: 0, seq })
        }),
      stream: () => Stream.fromQueue(feed),
      // SAFETY: the binding calls only `drafts.update` and `drafts.watch` here, and both are answered above.
    } as unknown as DraftClient
    // oxlint-disable-next-line antislop/no-chained-type-assertions -- a real field needs a page, whose layout this bench leaves out
    const field = Object.assign(new EventTarget(), {
      value: '',
      selectionStart: 0,
      selectionEnd: 0,
      selectionDirection: 'none',
      readOnly: false,
      dataset: {},
      setSelectionRange: () => {},
      // SAFETY: the parts of the field the binding reads and writes.
    }) as unknown as DraftField
    const synced = yield* Queue.unbounded<number>()
    yield* bindDraft({
      client: answers,
      draftId: 'bench',
      field,
      titleField: null,
      storage: storageOf(),
      emit: event => {
        if (event._tag === 'Synced') Queue.offerUnsafe(synced, event.seq)
      },
    }).pipe(Effect.scoped, Effect.forkScoped)
    yield* Queue.take(synced)
    const press: Array<number> = []
    const whole: Array<number> = []
    for (let index = 0; index < presses; index += 1) {
      field.value += 'x'
      // One flat string, as a field answers it: joining it is not the binding's cost.
      field.value.charCodeAt(0)
      const started = yield* now
      field.dispatchEvent(new BenchInput('input'))
      press.push((yield* now) - started)
      yield* Queue.take(synced)
      whole.push((yield* now) - started)
    }

    return { press: spread(press), untilEchoed: spread(whole) }
  }).pipe(Effect.scoped)

const main = Effect.gen(function* () {
  const sizes = (yield* (yield* Stdio.Stdio).args).map(Number)
  for (const characters of sizes.length === 0 ? [2_000, 200_000, 1_900_000] : sizes) {
    yield* Console.log(JSON.stringify({ characters, page: yield* client(characters) }))
    yield* Console.log(JSON.stringify({ characters, server: yield* server(characters) }))
  }
})

NodeRuntime.runMain(main.pipe(Effect.provide(NodeServices.layer)))
