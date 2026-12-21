import * as NodeServices from '@effect/platform-node/NodeServices'
import { Query, Renderer } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { makeParticipantsPlugin } from '@notrecode/participants'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { OperationDenied } from '@notrecode/kernel/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { ProfilePictures } from '@notrecode/web-plugin/profile-pictures'
import { Effect, FileSystem, Layer, Option, Path, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import type { Profile } from '../src/contracts.ts'
import { LoadMe, LoadPeople, ProfileMessage, ProfileSettingsNoDeps, ReadPicture, SaveNickname, SaveProfile } from '../src/ui/profile.ts'

/**
 * Settings › You: the participants plugin declares one Settings section drawn by its own island, and the scenes
 * drive it — the name saved on its own, the default restored, a color picked, a picture uploaded and removed, and a
 * nickname set and cleared on someone else's row.
 */

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'participants.db') })
  }),
).pipe(Layer.provideMerge(NodeServices.layer))

/** The shell's own `ui.contributions`, answering nothing until a plugin's contribution adds to it. */
const uiHost = definePlugin({
  id: 'ui-host',
  version: '0.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'empty', run: () => Effect.succeed([]) })]),
})

describe('Profile settings section', () => {
  it.effect('the participants plugin contributes one Settings section, drawn by its own island', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([uiHost, makeParticipantsPlugin()])
      const entries = yield* kernel.invoke(uiContributions, {})
      const sections = entries.flatMap(entry => (entry._tag === 'SettingsSection' && entry.plugin === 'participants' ? [entry] : []))
      assert.deepStrictEqual(
        sections.map(section => [section.id, section.title, section.category, section.source?._tag === 'Island' ? section.source.module : null]),
        [['participants.profile', 'You', 'people', '@notrecode/participants/ui/profile']],
      )
    }).pipe(Effect.provide(database)),
  )
})

const profile = (participant: string, over: Partial<Profile> = {}): Profile => ({
  participant,
  installation: null,
  kind: 'human',
  name: participant,
  defaultName: participant,
  source: 'default',
  nickname: null,
  color: 'cobalt',
  avatar: null,
  initials: participant.slice(0, 2).toUpperCase(),
  updatedAt: null,
  handle: null,
  ...over,
})

const me = profile('local', { name: 'Alexandre', source: 'custom', initials: 'AL', defaultName: 'local' })
const agent = profile('agent:reviewer', { kind: 'agent', name: 'reviewer', defaultName: 'reviewer', initials: 'RE', color: 'green' })

const loaded = () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ProfileSettingsNoDeps, {})

    return s.resolve(LoadMe, ProfileMessage.Loaded({ me, avatar: '' })).resolve(LoadPeople, ProfileMessage.PeopleLoaded({ people: [me, agent] }))
  })

describe('Profile settings on Effect UI', () => {
  it.effect('scene: the name you set is in the field, and Save name writes only the name', () =>
    Effect.gen(function* () {
      const s = yield* loaded()
      s.expect(Locator.attr('id', 'profile-name'))
        .toHaveValue('Alexandre')
        .expect(Locator.attr('data-command', 'participants.set'))
        .toBeDisabled()
        .type(Locator.attr('id', 'profile-name'), 'Alex S.')
        .click(Locator.attr('data-command', 'participants.set'))
        .expectExact(SaveProfile.make({ change: { name: 'Alex S.' } }))
        .resolve(SaveProfile, ProfileMessage.Saved({ me: { ...me, name: 'Alex S.' }, avatar: '' }))
        .expect(Locator.attr('id', 'profile-name'))
        .toHaveValue('Alex S.')
    }),
  )

  it.effect('scene: Use <default> resets the name, and a color is one press', () =>
    Effect.gen(function* () {
      const s = yield* loaded()
      s.click(Locator.attr('data-action', 'reset-name'))
        .expectExact(SaveProfile.make({ change: { name: null } }))
        .resolve(SaveProfile, ProfileMessage.Saved({ me: profile('local'), avatar: '' }))
        .expect(Locator.attr('id', 'profile-name'))
        .toHaveValue('')
        .click(Locator.attr('data-color', 'green'))
        .expectExact(SaveProfile.make({ change: { color: 'green' } }))
        .resolve(SaveProfile, ProfileMessage.SaveRefused({ message: 'the profile store is locked' }))
        .expect(Locator.attr('id', 'profile-error'))
        .toHaveText('the profile store is locked')
    }),
  )

  it.effect('scene: a chosen picture is read, then written; Remove clears it', () =>
    Effect.gen(function* () {
      const file = new File([new Uint8Array([137, 80, 78, 71])], 'me.png', { type: 'image/png' })
      const s = yield* loaded()
      s.change(Locator.attr('id', 'profile-picture'), { files: [file] })
        .expectExact(ReadPicture.make({ file }))
        .resolve(ReadPicture, ProfileMessage.PictureRead({ avatar: { mediaType: 'image/png', base64: 'iVBORw==' } }))
        .expectExact(SaveProfile.make({ change: { avatar: { mediaType: 'image/png', base64: 'iVBORw==' } } }))
        .resolve(
          SaveProfile,
          ProfileMessage.Saved({ me: { ...me, avatar: { hash: 'sha256:aa', mediaType: 'image/png' } }, avatar: 'data:image/png;base64,iVBORw==' }),
        )
        .click(Locator.attr('data-action', 'remove-picture'))
        .expectExact(SaveProfile.make({ change: { avatar: null } }))
        .resolve(SaveProfile, ProfileMessage.Saved({ me, avatar: '' }))
        .expect(Locator.attr('data-action', 'remove-picture'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: People lists the others, and a nickname is set and cleared on their row', () =>
    Effect.gen(function* () {
      const s = yield* loaded()
      s.expect(Locator.attr('data-person', 'local'))
        .toBeAbsent()
        .click(Locator.inside(Locator.attr('data-person', 'agent:reviewer'), Locator.attr('data-action', 'nickname')))
        .type(Locator.attr('id', 'profile-nickname'), 'Code reviewer')
        .keydown(Locator.attr('id', 'profile-nickname'), 'Enter')
        .expectExact(SaveNickname.make({ participant: 'agent:reviewer', name: 'Code reviewer' }))
        .resolve(SaveNickname, ProfileMessage.Nicknamed({ profile: { ...agent, name: 'Code reviewer', nickname: 'Code reviewer', source: 'nickname' } }))
        .expect(Locator.inside(Locator.attr('data-person', 'agent:reviewer'), Locator.text('Agent · your nickname for reviewer')))
        .toExist()
        .click(Locator.attr('data-action', 'clear-nickname'))
        .expectExact(SaveNickname.make({ participant: 'agent:reviewer', name: null }))
        .resolve(SaveNickname, ProfileMessage.Nicknamed({ profile: agent }))
        .expect(Locator.attr('data-action', 'clear-nickname'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a caller who may not list everyone still edits their own profile', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProfileSettingsNoDeps, {})
      s.resolve(LoadMe, ProfileMessage.Loaded({ me, avatar: '' }))
        .resolve(LoadPeople, ProfileMessage.PeopleFailed({ message: 'participants.list needs an @admin token' }))
        .expect(Locator.attr('id', 'profile-people-error'))
        .toHaveText('participants.list needs an @admin token')
        .expect(Locator.attr('id', 'profile-name'))
        .toExist()
    }),
  )
})

/** What a command body may read from the page's framework; saving a profile uses none of it. */
const nowhere = { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 }
const framework = Layer.mergeAll(
  Query.layer(),
  Layer.succeed(Renderer.Refs, { lookup: () => Effect.succeedNone }),
  Layer.succeed(Html.Host, {
    focus: () => undefined,
    blur: () => undefined,
    scrollIntoView: () => undefined,
    measure: () => nowhere,
    select: () => undefined,
    requestSubmit: () => false,
    showPicker: () => false,
  }),
)

// M37: a picture saved here shows at once in every card and panel already open on this page (a comment's author, a team
// member), without reopening them: a save tells `ProfilePictures` to read again, a refused one does not.
describe('a saved profile refreshes the faces already drawn', () => {
  it.effect('Save reads every open face again; a refused save reads nothing', () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      // One element per answer the open watch draws: what the scene waits on, instead of polling the asks.
      const drawn = yield* Queue.unbounded<void>()
      let refuse = false
      const client = KernelClient.of({
        participant: { id: 'local', kind: 'human' },
        invoke: (operation, input) => {
          asked.push(operation.id)
          if (operation.id === 'participants.set')
            return refuse
              ? Effect.fail(new OperationDenied({ operationId: operation.id, by: 'guard', reason: 'not allowed' }))
              : Effect.succeed({ ...me, ...input } as never)
          return Effect.die(`unexpected ${operation.id}`)
        },
        invokeById: operation => {
          asked.push(operation)
          return Effect.succeed({ profiles: [me] })
        },
        stream: () => Stream.die('no watch'),
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      const resolves = () => asked.filter(operation => operation === 'participants.resolve').length
      // The watch settles a burst of saves into one read: the test clock moves past that window, once per step, until
      // the next answer is drawn.
      const settled = TestClock.adjust('200 millis')
      const nextDrawn = settled.pipe(Effect.andThen(Queue.poll(drawn)), Effect.repeat({ until: Option.isSome }))
      yield* ProfilePictures.watch([{ id: 'local', installation: null }], pictures => pictures).stream.pipe(
        Stream.runForEach(() => Queue.offer(drawn, undefined)),
        Effect.provideService(KernelClient, client),
        Effect.forkScoped,
      )
      yield* Queue.take(drawn)
      assert.strictEqual(resolves(), 1)
      const save = yield* SaveProfile.pipe(Effect.provide(SaveProfile.layer), Effect.provideService(KernelClient, client))

      refuse = true
      yield* save({ change: { name: 'Alex' } })
      yield* settled
      assert.strictEqual(resolves(), 1, 'a refused save changed nothing, so nothing is read again')

      refuse = false
      yield* save({ change: { name: 'Alex' } })
      yield* nextDrawn
      assert.strictEqual(resolves(), 2)
    }).pipe(Effect.scoped, Effect.provide(framework)),
  )
})
