import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { ModelChanges, modelChangePartKind } from '@notrecode/threads/contracts'
import { type Cause, Deferred, Effect, FileSystem, Option, Path, Queue, Schema, Stream, SubscriptionRef } from 'effect'
import * as Terminal from 'effect/Terminal'
import { step } from '../src/app/loop.ts'
import { Layout } from '../src/app/layout.ts'
import type { Command, Model, Msg } from '../src/app/model.ts'
import { Selection } from '../src/app/selection.ts'
import { darkTheme } from '../src/app/theme.ts'
import type { Frame } from '../src/app/view.ts'
import { view } from '../src/app/view.ts'
import { makeRawDecoder } from '../src/input/raw.ts'
import { maskFrameText } from '@notrecode/cli-plugin/tui'
import { Canvas } from '../src/render/screen.ts'
import { Text } from '../src/render/text.ts'

/** The text a key with one of these names delivers (a name outside the table delivers nothing). */
interface KeyTexts {
  readonly [name: string]: string
}

/** One key as Node's keypress parser delivers it (`press` ids: `escape`, `ctrl+k`, `return`, …). */
export const keyInput = (id: string): Terminal.UserInput => {
  const parts = id.split('+')
  const name = parts.at(-1) ?? ''
  const raw: KeyTexts = { return: '\r', enter: '\n', tab: '\t', escape: '\u001b', backspace: '\u007f', space: ' ' }
  return {
    input: Option.fromUndefinedOr(raw[name]),
    // Node's keypress parser sets meta on a lone Esc (it cannot tell it from the start of an Alt sequence until its timeout).
    key: { name, ctrl: parts.includes('ctrl'), meta: parts.includes('meta') || name === 'escape', shift: parts.includes('shift') },
  }
}

/** One printable character as Node's keypress parser delivers it. */
export const charInput = (char: string): Terminal.UserInput => ({
  input: Option.some(char),
  key: { name: char === ' ' ? 'space' : char.toLowerCase(), ctrl: false, meta: false, shift: char !== char.toLowerCase() },
})

/**
 * A `Terminal` driven by the test: keys and resizes go in as Node's keypress parser would deliver them, and everything
 * the TUI writes is kept, so a test can replay the bytes through `replay` and compare them with the frame.
 */
export const makeTestTerminal = (size: { readonly columns: number; readonly rows: number }) =>
  Effect.gen(function* () {
    const inputs = yield* Queue.bounded<Terminal.UserInput, Cause.Done>(1024)
    const sizeQueues = new Set<Queue.Queue<Terminal.Size, Cause.Done>>()
    let current = size
    const output: Array<string> = []
    const raw = yield* Queue.unbounded<string>()

    const terminal = Terminal.make({
      columns: Effect.sync(() => current.columns),
      rows: Effect.sync(() => current.rows),
      size: Effect.gen(function* () {
        const queue = yield* Queue.sliding<Terminal.Size, Cause.Done>(1)
        sizeQueues.add(queue)
        yield* Effect.addFinalizer(() => Effect.sync(() => sizeQueues.delete(queue)))

        Queue.offerUnsafe(queue, current)
        return queue
      }),
      readInput: Effect.succeed(inputs),
      readLine: Effect.never,
      display: text => Effect.sync(() => void output.push(text)),
    })
    return {
      terminal,
      output,
      press: (...ids: ReadonlyArray<string>) => Effect.forEach(ids, id => Queue.offer(inputs, keyInput(id)), { discard: true }),
      type: (text: string) => Effect.forEach(Text.graphemes(text), char => Queue.offer(inputs, charInput(char)), { discard: true }),
      /** Raw keypress events, as Node delivers an SGR mouse report or a bracketed paste. */
      raw: (events: ReadonlyArray<Terminal.UserInput>) => Queue.offerAll(inputs, events),
      /** Raw stdin bytes, as the TUI's own decoder reads them (`runTui({ input: term.rawInput })`). */
      bytes: (bytes: string) => Queue.offer(raw, bytes),
      rawInput: raw,
      resize: (columns: number, rows: number) =>
        Effect.sync(() => {
          current = { columns, rows }
          for (const queue of sizeQueues) Queue.offerUnsafe(queue, current)
        }),
    }
  })

export { maskFrameText }

export interface Seen {
  readonly text: string
  readonly model: Model
  readonly frame: Frame
}

/**
 * A timer on the real clock, for a bound. `it.effect` hands the test a TestClock that nothing advances during the test,
 * so `Effect.sleep` or `Effect.timeout` never fires there: the wait below would hang until vitest's own timeout.
 */
// oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- the one real-clock bound a TestClock-driven wait needs, explained above
const realSleep = (milliseconds: number): Effect.Effect<void> => Effect.promise(() => new Promise<void>(resolve => setTimeout(resolve, milliseconds)))

/**
 * How long a wait for a frame lasts before it fails, in real milliseconds; a test can shorten it. Generous because the
 * landing gate runs six other gates beside the tests: a boot that draws its first frame in a second on an idle machine
 * missed an 8 s wait on every TUI file of the 2026-11-29 gate run (`w1` took 26–30 s per test there).
 */
const frameWaitMs = 20_000

/**
 * A test home's temporary folder carries the run's own id (`notrecode-review-empty-repo-9pHq2X`): folded before layout,
 * because a wider or narrower machine name would otherwise cut it at a different character and the frames would differ.
 */
const foldTempFolder = (text: string): string =>
  text.replace(/notrecode-[a-z][a-z-]*-[A-Za-z0-9]{4,}/gu, token => `${token.slice(0, token.lastIndexOf('-'))}-<id>`)

/**
 * The model with the first answer's receipt naming `<machine>`, and the context column's Where card too: the host's name
 * is folded before layout, where its length can no longer move a wrap, truncate the folder beside it or what an overlay
 * leaves showing, so a frame is the same text on every machine.
 */
export const foldMachine = (model: Model): Model | undefined => {
  let folded = false
  const messages = model.messages.map(message => ({
    ...message,
    parts: message.parts.map(part => {
      if (part._tag !== 'Extension' || part.kind !== modelChangePartKind) return part
      const change = ModelChanges.decode(part.data)
      if (change?.via === undefined) return part
      folded = true
      return { ...part, data: { ...change, via: { ...change.via, machine: '<machine>' } } }
    }),
  }))
  const cards =
    model.cards === null
      ? null
      : {
          ...model.cards,
          views: model.cards.views.map(card => {
            const machine = card.facts.find(fact => fact.label === 'Machine')?.value
            const named = machine !== undefined && machine !== '<machine>'
            if (!named) return card
            folded = true
            return {
              ...card,
              summary: card.summary === null ? null : foldTempFolder(card.summary).replace(machine, '<machine>'),
              facts: card.facts.map(fact => ({ ...fact, value: foldTempFolder(fact.value).replace(machine, '<machine>') })),
            }
          }),
        }
  return folded ? { ...model, messages, cards } : undefined
}

/** The frames the TUI drew, as a ref a test waits on: `until` resolves with the first frame (current included) that matches. */
export const makeFrames = Effect.gen(function* () {
  const ref = yield* SubscriptionRef.make<Seen | null>(null)
  const booted = yield* Deferred.make<void>()

  const textOf = (frame: Frame, model: Model) => {
    const folded = foldMachine(model)
    return maskFrameText(Canvas.toPlainText((folded === undefined ? frame : view(folded, darkTheme)).screen))
  }
  return {
    onFrame: (frame: Frame, model: Model) =>
      Effect.andThen(
        SubscriptionRef.set(ref, { text: textOf(frame, model), model, frame }),
        model.connection === 'connecting' ? Effect.void : Deferred.succeed(booted, void 0),
      ),
    /**
     * Resolves with the first frame drawn after the connection answered, ready or failed. The runtime boots inside that
     * wait, so a case awaits it before a frame's own window opens: only the test's timeout bounds a slow boot.
     */
    booted: Deferred.await(booted),
    /** Not a speed assertion: a frame that never comes fails with the last frame drawn instead of a bare test timeout. */
    until: (predicate: (seen: Seen) => boolean, options?: { readonly timeoutMs?: number }) =>
      Effect.raceFirst(
        // The frame on screen counts: a message the loop already drew before this wait started would otherwise never be
        // seen, and `SubscriptionRef.changes` reports what comes next only.
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(ref)
          if (current !== null && predicate(current)) return current
          return yield* SubscriptionRef.changes(ref).pipe(
            Stream.filter((seen): seen is Seen => seen !== null && predicate(seen)),
            Stream.runHead,
            Effect.flatMap(Effect.fromOption),
            Effect.orDie,
          )
        }),
        realSleep(options?.timeoutMs ?? frameWaitMs).pipe(
          Effect.andThen(SubscriptionRef.get(ref)),
          Effect.flatMap(seen => Effect.die(new Error(`no matching frame; last frame:\n${seen?.text ?? '(none)'}`))),
        ),
      ),
    latest: SubscriptionRef.get(ref),
  }
})

/**
 * A minimal VT interpreter for what `paint` emits (cursor moves, full clears, SGR, mode switches, text): it turns the
 * written bytes back into the visible grid, so a test can check that diffs reproduce the frame on a real terminal.
 */
// A VT parser has to match the escape character.
// oxlint-disable-next-line eslint/no-control-regex
const csi = /^\u001b\[([?0-9;]*)([A-Za-z])/u

export const replay = (bytes: string, size: { readonly columns: number; readonly rows: number }): string => {
  let grid = Array.from({ length: size.rows }, () => Array.from({ length: size.columns }, () => ' '))
  let x = 0
  let y = 0
  let index = 0
  while (index < bytes.length) {
    const char = bytes[index] ?? ''
    if (char === '\u001b' && bytes[index + 1] === '[') {
      const match = csi.exec(bytes.slice(index, index + 32))
      if (match === null) throw new Error(`unknown escape at ${index}: ${JSON.stringify(bytes.slice(index, index + 12))}`)
      const params = match[1] ?? ''
      const final = match[2] ?? ''
      if (final === 'H') {
        const [row, column] = params.split(';').map(part => Number.parseInt(part, 10))
        y = (row ?? 1) - 1
        x = (column ?? 1) - 1
      } else if (final === 'J' && params === '2') grid = Array.from({ length: size.rows }, () => Array.from({ length: size.columns }, () => ' '))
      else if (!['m', 'h', 'l'].includes(final)) throw new Error(`unexpected CSI ${params}${final}`)
      index += match[0].length
      continue
    }
    const rest = bytes.slice(index)
    const grapheme = Text.graphemes(rest.slice(0, 8))[0] ?? char
    const width = Text.graphemeWidth(grapheme)
    const row = grid[y]
    if (row !== undefined && x < size.columns) {
      row[x] = grapheme
      if (width === 2 && x + 1 < size.columns) row[x + 1] = ''
    }
    x += width
    index += grapheme.length
  }
  return grid.map(row => row.join('').trimEnd()).join('\n')
}

const touch = defineOperation({
  id: 'demo.touch',
  kind: 'mutation',
  description: 'Touches a file. Runs only when the user asked.',
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ touched: Schema.String }),
})

const waitGate = defineOperation({
  id: 'demo.wait',
  kind: 'query',
  description: 'Waits until the test opens the gate.',
  input: Schema.Struct({}),
  output: Schema.Struct({ opened: Schema.Boolean }),
})

/** Two operations a scripted agent calls: a mutation (so `approvalMode: ask` parks the run) and a query that blocks until `gate` opens. */
export const demoPlugin = (gate: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'demo',
    version: '1.0.0',
    operations: [touch, waitGate],
    setup: Effect.succeed([
      contribute(touch).impl({ name: 'demo', run: input => Effect.succeed({ touched: input.name }) }),
      contribute(waitGate).impl({ name: 'demo', run: () => Deferred.await(gate).pipe(Effect.as({ opened: true })) }),
    ]),
  })

/** A fresh installation home under a scoped temp directory, with `config` as its config.json. */
export const scratchHome = (config: Schema.Json) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-tui-' })
    const home = path.join(root, 'home')
    yield* fs.makeDirectory(home, { recursive: true })
    yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify(config))

    return home
  })

/** The TUI's loop without a terminal, fed raw stdin bytes through the real decoder, `step` and the view. */
export const makeRawDriver = (start: Model) => {
  let model = start
  let frame: Frame = view(model, darkTheme)
  const commands: Array<Command> = []
  const copies: Array<string> = []
  const decode = makeRawDecoder()
  const send = (msg: Msg) => {
    const next = step(model, msg, frame.hits)
    model = next.model
    commands.push(...next.commands)
    frame = view(model, darkTheme)
    if (next.copy !== undefined) {
      const timeline = Layout.of(model).timeline
      copies.push(Selection.copied(frame.screen, next.copy, { x: timeline.x + 1, y: timeline.y + 1, width: timeline.width - 2, height: timeline.height - 2 }))
    }
  }
  return {
    get model() {
      return model
    },
    get frame() {
      return frame
    },
    get screen() {
      return Canvas.toPlainText(frame.screen)
    },
    commands,
    copies,
    send,
    bytes: (bytes: string) => {
      for (const event of decode.push(bytes)) send({ _tag: 'Input', event })
    },
    /** The cell where `text` is drawn on the current screen. */
    find: (text: string) => {
      const rows = Canvas.toPlainText(frame.screen).split('\n')
      const y = rows.findIndex(row => row.includes(text))
      if (y === -1) throw new Error(`${text} is not on screen:\n${rows.join('\n')}`)
      return { x: Text.width((rows[y] ?? '').slice(0, (rows[y] ?? '').indexOf(text))), y }
    },
  }
}
