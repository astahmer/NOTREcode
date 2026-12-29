import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { type ClaudeAllowRecord, ClaudeProfileSettings, type ClaudeProfileWanted } from '../src/claude-settings.ts'

/**
 * What an installation wants in the account's Claude profile before a turn: its `availableModels` (with
 * `enforceAvailableModels`) and `fastMode: false` in that profile's `settings.json`. Claude Code applies the list to its
 * own `/model` picker and refuses a `/fast` toggle that would switch the session onto a model outside it, and it refuses
 * fast mode itself while `fastMode` is false — which is what stops fast mode from moving a thread off the model it asked
 * for, and from being paid for at all (checked on claude 2.1.354: a profile whose settings name `claude-opus-5-6` and
 * `claude-haiku-5-5` answers `initialize` with `default`, `opus` and `haiku` only).
 *
 * The file is the person's, in a profile NOTEcode owns: only the keys we wrote are ours, decided key by key — one key a
 * person changed never costs us the others — and every other key is written back as it was read.
 */
const allowed = ['claude-opus-5-6', 'claude-haiku-5-5']

/** The list and fast mode off, with the flagged-turn fallback left to the CLI: the tests of those two keys alone. */
const listOnly: ClaudeProfileWanted = { models: allowed, fastMode: false, switchModelsOnFlag: true }
/** The same profile with fast mode allowed, no list and the fallback allowed: nothing of ours is wanted any more. */
const nothingWanted: ClaudeProfileWanted = { models: [], fastMode: true, switchModelsOnFlag: true }

const Settings = Schema.Record(Schema.String, Schema.Json)
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Settings))

describe('a Claude profile’s available models', () => {
  it.layer(NodeServices.layer)(it => {
    const scratch = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-claude-settings-' })

      return { fs, profile }
    })

    const write = (profile: string, wanted: ClaudeProfileWanted, record: ClaudeAllowRecord | null | undefined = null) =>
      ClaudeProfileSettings.write(profile, wanted, record).pipe(Effect.provide(NodeServices.layer))

    const read = (fs: FileSystem.FileSystem, path: Path.Path, profile: string) => Effect.map(fs.readFileString(path.join(profile, 'settings.json')), decode)

    it.effect('writes the allow-list and fast mode off into a profile that has no settings yet', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        yield* write(profile, listOnly)
        assert.deepStrictEqual(yield* read(fs, path, profile), { availableModels: allowed, enforceAvailableModels: true, fastMode: false })
      }),
    )

    /**
     * Fast mode is off in every profile this installation manages, with or without a list: the setting alone must reach a
     * profile whose models nobody restricted.
     */
    it.effect('fast mode off is written on its own, with no list beside it', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        yield* write(profile, { models: [], fastMode: false, switchModelsOnFlag: true })
        assert.deepStrictEqual(yield* read(fs, path, profile), { fastMode: false })
      }),
    )

    /**
     * Claude Code's `switchModelsOnFlag` moves a turn its safety check flags onto an older fallback model, and the session
     * stays there unnoticed (reported on 29 Dec 2026; the key is in the 2.1.354 binary). Every profile this installation
     * manages says `false`, beside fast mode off, and allowing it gives back exactly what the file held before us.
     */
    it.effect('the flagged-turn fallback is off by default, and allowing it gives the person’s own value back', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        const theirs = { switchModelsOnFlag: true, model: 'claude-sonnet-9' }
        yield* fs.writeFileString(file, `${JSON.stringify(theirs)}\n`)
        const wrote = yield* write(profile, { models: allowed, fastMode: false, switchModelsOnFlag: false })
        assert.deepStrictEqual(yield* read(fs, path, profile), {
          availableModels: allowed,
          enforceAvailableModels: true,
          fastMode: false,
          switchModelsOnFlag: false,
          model: 'claude-sonnet-9',
        })
        assert.deepStrictEqual(wrote.record?.before.switchModelsOnFlag, { kind: 'held', present: true, value: true }, 'what it held before us is recorded')
        const allowedNow = yield* write(profile, { models: allowed, fastMode: false, switchModelsOnFlag: true }, wrote.record)
        assert.deepStrictEqual(
          yield* read(fs, path, profile),
          { availableModels: allowed, enforceAvailableModels: true, fastMode: false, switchModelsOnFlag: true, model: 'claude-sonnet-9' },
          'their own value is back and nothing else moves',
        )
        assert.notProperty(allowedNow.record?.wrote ?? {}, 'switchModelsOnFlag', 'and the record stops claiming that key')
      }),
    )

    it.effect('a flagged-turn fallback we wrote into an empty profile is taken away whole', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const wrote = yield* write(profile, { models: [], fastMode: true, switchModelsOnFlag: false })
        assert.deepStrictEqual(yield* read(fs, path, profile), { switchModelsOnFlag: false }, 'the key is written on its own')
        const removed = yield* write(profile, nothingWanted, wrote.record)
        assert.deepStrictEqual(yield* read(fs, path, profile), {}, 'a key the file never held goes back to holding nothing')
        assert.isNull(removed.record)
      }),
    )

    it.effect('keeps every other key of the person’s settings, and rewrites the ones it owns', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        yield* fs.writeFileString(
          file,
          `${JSON.stringify({ availableModels: ['claude-opus-4-8', 'claude-sonnet-5-6'], fastMode: true, model: 'claude-sonnet-5-6', permissions: { allow: ['Bash'] } })}\n`,
        )
        yield* write(profile, listOnly)
        assert.deepStrictEqual(yield* read(fs, path, profile), {
          availableModels: allowed,
          enforceAvailableModels: true,
          fastMode: false,
          model: 'claude-sonnet-5-6',
          permissions: { allow: ['Bash'] },
        })
      }),
    )

    it.effect('a file that already says it is left untouched, and an empty want claims nothing', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        yield* write(profile, listOnly)
        const written = yield* fs.readFileString(file)
        // The same want again writes nothing: the bytes, and so the file's mtime, stay as they were.
        yield* write(profile, listOnly)
        assert.strictEqual(yield* fs.readFileString(file), written, 'a second write of the same settings changes nothing')
        // Nothing of ours is wanted: no file is written at all.
        const other = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-claude-settings-' })
        yield* write(other, nothingWanted)
        assert.isFalse(yield* fs.exists(path.join(other, 'settings.json')), 'nothing wanted writes no settings')
      }),
    )

    /** Allowing fast mode while the list stays gives back that one key, and never touches the list. */
    it.effect('allowing fast mode while the list stays gives back that key alone', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        const theirs = { fastMode: true, model: 'claude-sonnet-9' }
        yield* fs.writeFileString(file, `${JSON.stringify(theirs)}\n`)
        const wrote = yield* write(profile, listOnly)
        assert.deepStrictEqual(yield* read(fs, path, profile), {
          availableModels: allowed,
          enforceAvailableModels: true,
          fastMode: false,
          model: 'claude-sonnet-9',
        })
        const allowedNow = yield* write(profile, { models: allowed, fastMode: true, switchModelsOnFlag: true }, wrote.record)
        assert.deepStrictEqual(
          yield* read(fs, path, profile),
          { availableModels: allowed, enforceAvailableModels: true, fastMode: true, model: 'claude-sonnet-9' },
          'the list stays and their own fast mode is back: nothing else moves',
        )
        assert.deepStrictEqual(allowedNow.record?.wrote, { availableModels: allowed, enforceAvailableModels: true }, 'and the record stops claiming that key')
      }),
    )

    /**
     * What a record we cannot read means, key by key: a profile whose `settings.json` already holds our allow-list is not
     * proof that we wrote it. Neither an older record shape (which decodes as none) nor no record turns it into a value we
     * may call the person's — calling it theirs would put our own list back later and say nothing.
     */
    it.effect('a record we cannot read leaves our own list in the file, named as left, never as theirs', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        const older = JSON.stringify({ wrote: { models: allowed, enforced: true }, before: { kind: 'known', models: { present: false } } })
        assert.isNull(ClaudeProfileSettings.recordFromStore(older), 'an older record shape names no record at all')
        const theirs = { availableModels: allowed, enforceAvailableModels: true, model: 'claude-sonnet-9' }
        yield* fs.writeFileString(file, `${JSON.stringify(theirs)}\n`)
        const wrote = yield* write(profile, listOnly)
        assert.deepStrictEqual(yield* read(fs, path, profile), { ...theirs, fastMode: false }, 'fast mode off lands beside the list')
        const removed = yield* write(profile, nothingWanted, wrote.record)
        assert.deepStrictEqual(yield* read(fs, path, profile), theirs, 'the list stays exactly as it was')
        assert.deepStrictEqual(
          [...removed.leftInPlace].sort(),
          ['availableModels', 'enforceAvailableModels'],
          'and the pass names both keys as left, so nothing calls them restored',
        )
        assert.isNull(removed.record)
      }),
    )

    /** One key a person changed is theirs again; it must not drag the others out of our hands with it. */
    it.effect('a fastMode turned on in the file is turned off again, and the list stays ours', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        const wrote = yield* write(profile, listOnly)
        const turnedOn = { ...(yield* read(fs, path, profile)), fastMode: true }
        yield* fs.writeFileString(file, `${JSON.stringify(turnedOn)}\n`)
        const again = yield* write(profile, listOnly, wrote.record)
        assert.deepStrictEqual(yield* read(fs, path, profile), { ...turnedOn, fastMode: false }, 'fast mode off is written again')
        yield* write(profile, nothingWanted, again.record)
        assert.deepStrictEqual(yield* read(fs, path, profile), { fastMode: true }, 'emptying the list still takes our list away, and their fast mode stays')
      }),
    )

    it.effect('a person’s own fast mode comes back when theirs was on before us', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        const theirs = { fastMode: true, model: 'claude-sonnet-9' }
        yield* fs.writeFileString(file, `${JSON.stringify(theirs)}\n`)
        const wrote = yield* write(profile, { models: [], fastMode: false, switchModelsOnFlag: true })
        assert.deepStrictEqual(yield* read(fs, path, profile), { fastMode: false, model: 'claude-sonnet-9' })
        yield* write(profile, nothingWanted, wrote.record)
        assert.deepStrictEqual(yield* read(fs, path, profile), theirs, 'their own value is back')
      }),
    )

    /**
     * Taking our keys away is the half that needs the record: what they held before our first write, kept in the plugin's
     * own store. A profile we never wrote, or one a person edited since, is theirs and stays as it is.
     */
    it.effect('a person’s own list survives a start with nothing wanted', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        const theirs = { availableModels: ['claude-sonnet-9'], enforceAvailableModels: false, model: 'claude-sonnet-9' }
        yield* fs.writeFileString(file, `${JSON.stringify(theirs)}\n`)
        const outcome = yield* write(profile, nothingWanted)
        assert.deepStrictEqual(yield* read(fs, path, profile), theirs, 'a profile we never recorded is not touched')
        assert.isUndefined(outcome.record, 'and the store is left alone: no record is invented for it')
      }),
    )

    it.effect('what the keys held before our write comes back when nothing is wanted', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        const theirs = { availableModels: ['claude-sonnet-9'], enforceAvailableModels: false, fastMode: true, model: 'claude-sonnet-9' }
        yield* fs.writeFileString(file, `${JSON.stringify(theirs)}\n`)
        const wrote = yield* write(profile, listOnly)
        assert.deepStrictEqual(yield* read(fs, path, profile), { ...theirs, availableModels: allowed, enforceAvailableModels: true, fastMode: false })
        const removed = yield* write(profile, nothingWanted, wrote.record)
        assert.deepStrictEqual(yield* read(fs, path, profile), theirs, 'the person’s own values and settings come back')
        assert.isNull(removed.record, 'the record goes with them')
      }),
    )

    it.effect('two writes then nothing wanted still restores the first values', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        const theirs = { availableModels: ['claude-sonnet-9'], enforceAvailableModels: false }
        yield* fs.writeFileString(file, `${JSON.stringify(theirs)}\n`)
        const first = yield* write(profile, listOnly)
        const second = yield* write(profile, { models: ['claude-opus-5-6'], fastMode: false, switchModelsOnFlag: true }, first.record)
        assert.deepStrictEqual(yield* read(fs, path, profile), { availableModels: ['claude-opus-5-6'], enforceAvailableModels: true, fastMode: false })
        assert.deepStrictEqual(
          second.record?.before,
          {
            availableModels: { kind: 'held', present: true, value: ['claude-sonnet-9'] },
            enforceAvailableModels: { kind: 'held', present: true, value: false },
            fastMode: { kind: 'held', present: false },
          },
          'our own values never become the earlier ones',
        )
        yield* write(profile, nothingWanted, second.record)
        assert.deepStrictEqual(yield* read(fs, path, profile), theirs)
      }),
    )

    it.effect('a key a person edits stays theirs, and one that still holds our value is taken away', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        const wrote = yield* write(profile, listOnly)
        const theirs = { availableModels: ['claude-sonnet-9'], enforceAvailableModels: true }
        yield* fs.writeFileString(file, `${JSON.stringify(theirs)}\n`)
        const outcome = yield* write(profile, nothingWanted, wrote.record)
        assert.deepStrictEqual(
          yield* read(fs, path, profile),
          { availableModels: ['claude-sonnet-9'] },
          'their list stands, and the key that still says what we wrote goes back to holding nothing',
        )
        assert.isNull(outcome.record, 'and we stop claiming the file')
      }),
    )

    /**
     * A profile whose keys already say what we want is not proof that we wrote them: `accounts.add` can adopt a profile
     * directory we never made. Such a profile is recorded as unknown, and on removal its keys stay — removing a limit too
     * long is safer than deleting a person's own value — with one line saying how to lift it by hand.
     */
    it.effect('an adopted profile is recorded as unknown, and its keys stay when nothing is wanted', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        const theirs = { availableModels: allowed, enforceAvailableModels: true, fastMode: false, model: 'claude-sonnet-9' }
        yield* fs.writeFileString(file, `${JSON.stringify(theirs)}\n`)
        const adopted = yield* write(profile, listOnly)
        assert.deepStrictEqual(adopted.record?.before, {
          availableModels: { kind: 'unknown' },
          enforceAvailableModels: { kind: 'unknown' },
          fastMode: { kind: 'unknown' },
        })
        const removed = yield* write(profile, nothingWanted, adopted.record)
        assert.deepStrictEqual(yield* read(fs, path, profile), theirs, 'the keys stay: we cannot say they were ours')
        assert.deepStrictEqual(
          [...removed.leftInPlace].sort(),
          ['availableModels', 'enforceAvailableModels', 'fastMode'],
          'and the pass says so, so the caller can point at the file',
        )
        assert.isNull(removed.record)
      }),
    )

    it.effect('each key comes back as the file held it, even the one our want never set', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        // Only the enforcement key, and a value of its own: our want would otherwise leave `availableModels` set and turn
        // a `false` into `true` for good.
        const theirs = { enforceAvailableModels: false }
        yield* fs.writeFileString(file, `${JSON.stringify(theirs)}\n`)
        const wrote = yield* write(profile, listOnly)
        yield* write(profile, nothingWanted, wrote.record)
        assert.deepStrictEqual(yield* read(fs, path, profile), theirs, 'no key we never touched, and no value we chose')
      }),
    )

    it.effect('a list a person edits while ours is set becomes the value that comes back', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        const theirs = { availableModels: ['claude-sonnet-9'], enforceAvailableModels: false }
        yield* fs.writeFileString(file, `${JSON.stringify(theirs)}\n`)
        const first = yield* write(profile, listOnly)
        const edited = { availableModels: ['claude-haiku-5-5'], enforceAvailableModels: true }
        yield* fs.writeFileString(file, `${JSON.stringify(edited)}\n`)
        const second = yield* write(profile, listOnly, first.record)
        assert.deepStrictEqual(second.record?.before, {
          availableModels: { kind: 'held', present: true, value: ['claude-haiku-5-5'] },
          // Their edit kept the `enforceAvailableModels` we wrote, so that key is still ours and keeps what it held before
          // us — a value two people cannot tell apart is one we cannot call theirs.
          enforceAvailableModels: { kind: 'held', present: true, value: false },
          fastMode: { kind: 'held', present: false },
        })
        yield* write(profile, nothingWanted, second.record)
        assert.deepStrictEqual(
          yield* read(fs, path, profile),
          { availableModels: ['claude-haiku-5-5'], enforceAvailableModels: false },
          'their new list comes back, not ours, and the key we wrote before goes back to what it held',
        )
      }),
    )

    it.effect('a pass that could not read the record writes our settings and leaves the record alone', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        const theirs = { availableModels: ['claude-sonnet-9'], enforceAvailableModels: false }
        yield* fs.writeFileString(file, `${JSON.stringify(theirs)}\n`)
        // `undefined` is the store read that failed: our own values must never be recorded as the earlier ones.
        const outcome = yield* ClaudeProfileSettings.write(profile, listOnly, undefined).pipe(Effect.provide(NodeServices.layer))
        assert.deepStrictEqual(yield* read(fs, path, profile), { availableModels: allowed, enforceAvailableModels: true, fastMode: false })
        assert.isUndefined(outcome.record, 'nothing is recorded from a pass that could not read')
        const nothing = yield* ClaudeProfileSettings.write(profile, nothingWanted, undefined).pipe(Effect.provide(NodeServices.layer))
        assert.isFalse(nothing.wrote, 'and with nothing wanted it does nothing at all')
        assert.deepStrictEqual(yield* read(fs, path, profile), { availableModels: allowed, enforceAvailableModels: true, fastMode: false })
      }),
    )

    it.effect('a broken settings file is never replaced with half of it', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        yield* fs.writeFileString(file, '{ not json')
        yield* write(profile, listOnly)
        assert.strictEqual(yield* fs.readFileString(file), '{ not json', 'an unreadable file is left as it is')
      }),
    )
  })
})
