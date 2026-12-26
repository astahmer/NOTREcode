import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { type ClaudeAllowRecord, ClaudeProfileSettings } from '../src/claude-settings.ts'

/**
 * The models an installation allows, written into the account's Claude profile before a turn: its `availableModels` (and
 * `enforceAvailableModels`) in that profile's `settings.json`. Claude Code applies the list to its own `/model` picker and
 * refuses a `/fast` toggle that would switch the session onto a model outside it, which is what stops fast mode from
 * moving a thread off the model it asked for (checked on claude 2.1.354: a profile whose settings name
 * `claude-opus-5-6` and `claude-haiku-5-5` answers `initialize` with `default`, `opus` and `haiku` only).
 *
 * The file is the person's, in a profile NOTEcode owns: only those two keys are ours, and every other key is written back
 * as it was read.
 */
const allowed = ['claude-opus-5-6', 'claude-haiku-5-5']

const Settings = Schema.Record(Schema.String, Schema.Json)
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Settings))

describe('a Claude profile’s available models', () => {
  it.layer(NodeServices.layer)(it => {
    const scratch = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-claude-settings-' })

      return { fs, profile }
    })

    const write = (profile: string, models: ReadonlyArray<string>, record: ClaudeAllowRecord | null | undefined = null) =>
      ClaudeProfileSettings.write(profile, models, record).pipe(Effect.provide(NodeServices.layer))

    const read = (fs: FileSystem.FileSystem, path: Path.Path, profile: string) => Effect.map(fs.readFileString(path.join(profile, 'settings.json')), decode)

    it.effect('writes the allow-list into a profile that has no settings yet', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        yield* write(profile, allowed)
        assert.deepStrictEqual(yield* read(fs, path, profile), { availableModels: allowed, enforceAvailableModels: true })
      }),
    )

    it.effect('keeps every other key of the person’s settings, and rewrites the two it owns', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        yield* fs.writeFileString(
          file,
          `${JSON.stringify({ availableModels: ['claude-opus-4-8', 'claude-sonnet-5-6'], model: 'claude-sonnet-5-6', permissions: { allow: ['Bash'] } })}\n`,
        )
        yield* write(profile, allowed)
        assert.deepStrictEqual(yield* read(fs, path, profile), {
          availableModels: allowed,
          enforceAvailableModels: true,
          model: 'claude-sonnet-5-6',
          permissions: { allow: ['Bash'] },
        })
      }),
    )

    it.effect('a file that already says it is left untouched, and an empty list claims nothing', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        yield* write(profile, allowed)
        const written = yield* fs.readFileString(file)
        // The same list again writes nothing: the bytes, and so the file's mtime, stay as they were.
        yield* write(profile, allowed)
        assert.strictEqual(yield* fs.readFileString(file), written, 'a second write of the same list changes nothing')
        // Nobody said what to allow: no file is written at all.
        const other = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-claude-settings-' })
        yield* write(other, [])
        assert.isFalse(yield* fs.exists(path.join(other, 'settings.json')), 'an empty list writes no settings')
      }),
    )

    /**
     * Taking the list away is the half that needs the record: what the two keys held before our first write, kept in the
     * plugin's own store. A profile we never wrote, or one a person edited since, is theirs and stays as it is.
     */
    it.effect('a person’s own list survives a start with the list unset', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        const theirs = { availableModels: ['claude-sonnet-9'], enforceAvailableModels: false, model: 'claude-sonnet-9' }
        yield* fs.writeFileString(file, `${JSON.stringify(theirs)}\n`)
        const outcome = yield* write(profile, [])
        assert.deepStrictEqual(yield* read(fs, path, profile), theirs, 'a profile we never recorded is not touched')
        assert.isUndefined(outcome.record, 'and the store is left alone: no record is invented for it')
      }),
    )

    it.effect('what the keys held before our write comes back when the list is unset', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        const theirs = { availableModels: ['claude-sonnet-9'], enforceAvailableModels: false, model: 'claude-sonnet-9' }
        yield* fs.writeFileString(file, `${JSON.stringify(theirs)}\n`)
        const wrote = yield* write(profile, allowed)
        assert.deepStrictEqual(yield* read(fs, path, profile), { ...theirs, availableModels: allowed, enforceAvailableModels: true })
        const removed = yield* write(profile, [], wrote.record)
        assert.deepStrictEqual(yield* read(fs, path, profile), theirs, 'the person’s own values and setting come back')
        assert.isNull(removed.record, 'the record goes with them')
      }),
    )

    it.effect('two writes of the list then unset still restores the first values', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        const theirs = { availableModels: ['claude-sonnet-9'], enforceAvailableModels: false }
        yield* fs.writeFileString(file, `${JSON.stringify(theirs)}\n`)
        const first = yield* write(profile, allowed)
        const second = yield* write(profile, ['claude-opus-5-6'], first.record)
        assert.deepStrictEqual(yield* read(fs, path, profile), { availableModels: ['claude-opus-5-6'], enforceAvailableModels: true })
        assert.deepStrictEqual(
          second.record?.before,
          { kind: 'known', models: { present: true, value: ['claude-sonnet-9'] }, enforced: { present: true, value: false } },
          'our own values never become the earlier ones',
        )
        yield* write(profile, [], second.record)
        assert.deepStrictEqual(yield* read(fs, path, profile), theirs)
      }),
    )

    it.effect('a list a person edited after our write stays, and the record goes', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        const wrote = yield* write(profile, allowed)
        const theirs = { availableModels: ['claude-sonnet-9'], enforceAvailableModels: true }
        yield* fs.writeFileString(file, `${JSON.stringify(theirs)}\n`)
        const outcome = yield* write(profile, [], wrote.record)
        assert.deepStrictEqual(yield* read(fs, path, profile), theirs, 'their edit stands')
        assert.isNull(outcome.record, 'and we stop claiming the file')
      }),
    )

    /**
     * A profile whose two keys already say what we want is not proof that we wrote them: `accounts.add` can adopt a
     * profile directory we never made. Such a profile is recorded as unknown, and on removal its keys stay — removing a
     * limit too long is safer than deleting a person's own value — with one line saying how to lift it by hand.
     */
    it.effect('an adopted profile is recorded as unknown, and its keys stay when the list is unset', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        const theirs = { availableModels: allowed, enforceAvailableModels: true, model: 'claude-sonnet-9' }
        yield* fs.writeFileString(file, `${JSON.stringify(theirs)}\n`)
        const adopted = yield* write(profile, allowed)
        assert.deepStrictEqual(adopted.record?.before, { kind: 'unknown' })
        const removed = yield* write(profile, [], adopted.record)
        assert.deepStrictEqual(yield* read(fs, path, profile), theirs, 'the keys stay: we cannot say they were ours')
        assert.isTrue(removed.leftInPlace, 'and the pass says so, so the caller can point at the file')
        assert.isNull(removed.record)
      }),
    )

    it.effect('each key comes back as the file held it, even the one our list never set', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        // Only the enforcement key, and a value of its own: our list would otherwise leave `availableModels` set and turn
        // a `false` into `true` for good.
        const theirs = { enforceAvailableModels: false }
        yield* fs.writeFileString(file, `${JSON.stringify(theirs)}\n`)
        const wrote = yield* write(profile, allowed)
        yield* write(profile, [], wrote.record)
        assert.deepStrictEqual(yield* read(fs, path, profile), theirs, 'no key we never touched, and no value we chose')
      }),
    )

    it.effect('a list a person edits while the list is set becomes the value that comes back', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        const theirs = { availableModels: ['claude-sonnet-9'], enforceAvailableModels: false }
        yield* fs.writeFileString(file, `${JSON.stringify(theirs)}\n`)
        const first = yield* write(profile, allowed)
        const edited = { availableModels: ['claude-haiku-5-5'], enforceAvailableModels: true }
        yield* fs.writeFileString(file, `${JSON.stringify(edited)}\n`)
        const second = yield* write(profile, allowed, first.record)
        assert.deepStrictEqual(second.record?.before, {
          kind: 'known',
          models: { present: true, value: ['claude-haiku-5-5'] },
          enforced: { present: true, value: true },
        })
        yield* write(profile, [], second.record)
        assert.deepStrictEqual(yield* read(fs, path, profile), edited, 'their edit comes back, not the value before it')
      }),
    )

    it.effect('a pass that could not read the record writes the list and leaves the record alone', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        const theirs = { availableModels: ['claude-sonnet-9'], enforceAvailableModels: false }
        yield* fs.writeFileString(file, `${JSON.stringify(theirs)}\n`)
        // `undefined` is the store read that failed: our own values must never be recorded as the earlier ones.
        const outcome = yield* ClaudeProfileSettings.write(profile, allowed, undefined).pipe(Effect.provide(NodeServices.layer))
        assert.deepStrictEqual(yield* read(fs, path, profile), { availableModels: allowed, enforceAvailableModels: true })
        assert.isUndefined(outcome.record, 'nothing is recorded from a pass that could not read')
        const nothing = yield* ClaudeProfileSettings.write(profile, [], undefined).pipe(Effect.provide(NodeServices.layer))
        assert.isFalse(nothing.wrote, 'and with no list to write it does nothing at all')
        assert.deepStrictEqual(yield* read(fs, path, profile), { availableModels: allowed, enforceAvailableModels: true })
      }),
    )

    it.effect('a broken settings file is never replaced with half of it', () =>
      Effect.gen(function* () {
        const { fs, profile } = yield* scratch
        const path = yield* Path.Path
        const file = path.join(profile, 'settings.json')
        yield* fs.writeFileString(file, '{ not json')
        yield* write(profile, allowed)
        assert.strictEqual(yield* fs.readFileString(file), '{ not json', 'an unreadable file is left as it is')
      }),
    )
  })
})
