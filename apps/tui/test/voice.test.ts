import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import type { Connection } from '@notrecode/sdk/client'
import { Effect, FileSystem, Path, Stream, type Schema } from 'effect'
import { runCommand } from '../src/app/commands.ts'
import { step } from '../src/app/loop.ts'
import { type Command, type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { darkTheme } from '../src/app/theme.ts'
import { VoiceError, VoiceRecorder } from '../src/app/voice.ts'
import { type Frame, view } from '../src/app/view.ts'
import { makeInputDecoder } from '../src/input/keys.ts'
import { charInput, keyInput } from './harness.ts'

const model = (change: Partial<Model> = {}): Model => ({
  ...TuiModel.initial({ width: 80, height: 24, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  focus: 'composer',
  ...change,
})

/** The TUI loop without a terminal: keys through the decoder, `step`, the view, and every command `step` asked for. */
const drive = (start: Model) => {
  let current = start
  let frame: Frame = view(current, darkTheme)
  const commands: Array<Command> = []
  const decode = makeInputDecoder()
  const send = (msg: Msg) => {
    const next = step(current, msg, frame.hits)
    current = next.model
    commands.push(...next.commands)
    frame = view(current, darkTheme)
  }
  const feed = (inputs: ReadonlyArray<Parameters<typeof decode>[0]>) => {
    for (const input of inputs) for (const event of decode(input)) send({ _tag: 'Input', event })
  }
  return {
    get model() {
      return current
    },
    commands,
    send,
    press: (...ids: ReadonlyArray<string>) => feed(ids.map(keyInput)),
    type: (text: string) => feed([...text].map(charInput)),
  }
}

const recording = () => model({ voice: { recording: true } })

describe('/voice dictation in the TUI', () => {
  it('/voice starts recording, and a second /voice stops it', () => {
    const tui = drive(model())
    tui.type('/voice')
    tui.press('return')
    assert.deepStrictEqual(tui.commands.at(-1), { _tag: 'StartVoiceRecording' })

    const during = drive(recording())
    during.type('/voice')
    during.press('return')
    assert.deepStrictEqual(during.commands.at(-1), { _tag: 'StopVoiceRecording' })
  })

  it('a transcript lands in the composer at the caret and no send or run command is emitted', () => {
    const tui = drive(recording())
    tui.type('hello ')
    const before = tui.commands.length
    tui.send({ _tag: 'VoiceTranscript', text: 'world' })
    assert.strictEqual(tui.model.composer.text, 'hello world')
    assert.strictEqual(tui.model.composer.caret, 'hello world'.length)
    assert.isFalse(tui.model.voice.recording)
    assert.include(tui.model.notice, 'dictated into the composer')
    assert.deepStrictEqual(tui.commands.slice(before), [], 'inserting a transcript emits no command at all')
  })

  it('an empty transcript inserts nothing and says so; a failure shows its banner and ends recording', () => {
    const tui = drive(recording())
    tui.type('keep me')
    const before = tui.commands.length
    tui.send({ _tag: 'VoiceTranscript', text: '   ' })
    assert.strictEqual(tui.model.composer.text, 'keep me')
    assert.include(tui.model.notice, 'no speech recognized')
    assert.deepStrictEqual(tui.commands.slice(before), [])

    tui.send({ _tag: 'VoiceFailed', message: 'no recorder found on this machine (tried arecord, sox, ffmpeg) — Install a recorder' })
    assert.isFalse(tui.model.voice.recording)
    assert.include(tui.model.error, 'no recorder found')
    assert.strictEqual(tui.model.composer.text, 'keep me', 'a failure leaves the draft untouched')
  })
})

describe('/voice commands over a connection', () => {
  const fakeConnection = (contributions: Schema.Json, calls: Array<{ readonly operation: string; readonly input: unknown }>): Connection => ({
    channel: 'local',
    participant: Effect.die('unused'),
    invoke: () => Effect.die('unused'),
    stream: () => Stream.die('unused'),
    invokeEncoded: (operation, input) =>
      Effect.sync(() => {
        calls.push({ operation, input })
        return operation === 'ui.contributions' ? contributions : {}
      }),
    streamEncoded: () => Stream.die('unused'),
    close: Effect.void,
  })

  it.effect('with no plugin declaring dictation, StartVoiceRecording explains how to turn it on and transcribes nothing', () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly operation: string; readonly input: unknown }> = []
      const messages: Array<Msg> = []
      yield* runCommand(fakeConnection([{ _tag: 'MentionSource', kind: 'backlog', operation: 'backlog.list' }], calls), { _tag: 'StartVoiceRecording' }, msg =>
        Effect.sync(() => void messages.push(msg)),
      )
      assert.deepStrictEqual(calls, [{ operation: 'ui.contributions', input: {} }])
      const failed = messages.find((msg): msg is Extract<Msg, { _tag: 'VoiceFailed' }> => msg._tag === 'VoiceFailed')
      assert.isDefined(failed)
      assert.include(failed?.message ?? '', 'notre config set voice.enabled true')
      assert.include(failed?.message ?? '', 'voice.apiKey')
      assert.isUndefined(messages.find(msg => msg._tag === 'VoiceTranscript'))
    }),
  )

  it.effect('StopVoiceRecording with no recording running says so', () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly operation: string; readonly input: unknown }> = []
      const messages: Array<Msg> = []
      yield* runCommand(fakeConnection([], calls), { _tag: 'StopVoiceRecording' }, msg => Effect.sync(() => void messages.push(msg)))
      assert.deepStrictEqual(calls, [])
      const notice = messages.find((msg): msg is Extract<Msg, { _tag: 'Notice' }> => msg._tag === 'Notice')
      assert.include(notice?.text ?? '', 'no voice recording is running')
    }),
  )
})

describe('recorder detection and arguments', () => {
  it.effect('finds an executable fixture through the real ChildProcessSpawner and misses with the install hint', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-voice-bin-' })
      const script = path.join(root, 'fake-arecord')
      yield* fs.writeFileString(script, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      const found = yield* VoiceRecorder.detect({ candidates: [{ name: 'arecord', command: script }] })
      assert.deepStrictEqual(found, { name: 'arecord', command: script })

      const missing = yield* Effect.flip(
        VoiceRecorder.detect({
          candidates: [
            { name: 'arecord', command: path.join(root, 'missing-arecord') },
            { name: 'sox', command: path.join(root, 'missing-sox') },
          ],
        }),
      )
      assert.isTrue(missing instanceof VoiceError)
      assert.include(missing.message, 'no recorder found on this machine')
      assert.include(missing.message, 'arecord, sox')
      for (const word of ['alsa-utils', 'sox', 'ffmpeg']) assert.include(missing.hint, word)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it('names the wav format and the platform capture backend in each recorder’s arguments', () => {
    const arecord = VoiceRecorder.args('arecord', '/tmp/out.wav', 'linux')
    assert.deepStrictEqual(arecord, ['-q', '-f', 'S16_LE', '-r', '16000', '-c', '1', '-t', 'wav', '/tmp/out.wav'])
    assert.deepStrictEqual(VoiceRecorder.args('sox', '/tmp/out.wav', 'linux'), ['-q', '-d', '-c', '1', '-r', '16000', '-t', 'wav', '/tmp/out.wav'])
    assert.include(VoiceRecorder.args('ffmpeg', '/tmp/out.wav', 'linux'), 'alsa')
    assert.include(VoiceRecorder.args('ffmpeg', '/tmp/out.wav', 'darwin'), 'avfoundation')
    assert.include(VoiceRecorder.args('ffmpeg', '/tmp/out.wav', 'win32'), 'dshow')
    for (const platform of ['linux', 'darwin', 'win32']) {
      const args = VoiceRecorder.args('ffmpeg', '/tmp/out.wav', platform)
      assert.strictEqual(args.at(-1), '/tmp/out.wav')
      assert.strictEqual(args.at(-2), 'wav')
      assert.strictEqual(args.at(-3), '-f')
    }
    assert.strictEqual(VoiceRecorder.mime, 'audio/wav')
  })
})
