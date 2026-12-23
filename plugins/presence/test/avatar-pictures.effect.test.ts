import { Query, Renderer, Subscription } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { participantsAvatar, participantsResolve, type Profile } from '@notrecode/participants/contracts'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Ref, Schema, Stream } from 'effect'
import type { PresenceView, Watcher } from '../src/contracts/heartbeat.ts'
import type { RowWatcher } from '../src/contracts/views.ts'
import { Avatar } from '../src/ui/avatar.ts'
import { AvatarPictures } from '../src/ui/avatar-pictures.ts'
import { HereNowMessage, HereNowNoDeps, LoadPicture as HereNowPicture, Configure as HereNowPlaced, ResolveColors as HereNowColors } from '../src/ui/here-now.ts'
import {
  LoadPicture as MarksPicture,
  Configure as MarksPlaced,
  ResolveColors as MarksColors,
  ReadingMarksMessage,
  ReadingMarksNoDeps,
} from '../src/ui/reading-marks.ts'
import { LoadPicture as RowPicture, Configure as RowPlaced, ResolveColors as RowColors, RowAvatarsMessage, RowAvatarsNoDeps } from '../src/ui/row-avatars.ts'
import {
  LoadPicture as TypingPicture,
  Configure as TypingPlaced,
  ResolveColors as TypingColors,
  TypingLineMessage,
  TypingLineNoDeps,
} from '../src/ui/typing-line.ts'
import { LoadPicture as WatchingPicture, ResolveColors as WatchingColors, Watch, WatchingMessage, WatchingNoDeps } from '../src/ui/watching.ts'

/**
 * Profile pictures in every presence face (M20): the header's stack and list, the thread rows, Here now, the typing line
 * and the reading marks draw a person's picture over their initials, inside their colour's ring. Initials stay while the
 * picture loads, when there is none and when it cannot be read; an agent keeps its square. Each picture is read once per
 * page, whatever the number of faces and islands (`avatar-pictures.ts`). The real page is proved in
 * `here-now.system.test.ts`.
 */

const url = (hash: string) => `data:image/png;base64,${hash}`
const photo = (face: Locator.Locator) => Locator.inside(face, Locator.attr('data-part', 'photo'))

const person = (participant: string, name: string): RowWatcher => ({ participant, kind: 'human', name, agent: null })
const ada = person('ada', 'Ada Lovelace')
const agentFace: RowWatcher = { participant: 'run:r1', kind: 'agent', name: null, agent: { id: 'coder', name: 'notrecode', glyph: '', tone: 2 } }

const watcher = (over: Partial<Watcher> & Pick<Watcher, 'participant'>): Watcher => ({
  kind: 'human',
  via: 'web',
  session: `web-${over.participant}`,
  name: null,
  agent: null,
  runId: null,
  focus: null,
  source: 'lease',
  since: 0,
  seenAt: 0,
  ageMillis: 0,
  stale: false,
  activity: null,
  following: null,
  origin: null,
  presenting: false,
  ...over,
})

const view = (watchers: ReadonlyArray<Watcher>): PresenceView => ({
  thread: 't1',
  state: 'attended',
  watching: new Set(watchers.map(each => each.participant)).size,
  watchers,
  heartbeatMillis: 15_000,
  ttlMillis: 45_000,
})

const profile = (participant: string, hash: string | null): Profile => ({
  participant,
  installation: null,
  kind: 'human',
  name: participant,
  defaultName: participant,
  source: 'custom',
  nickname: null,
  color: 'green',
  avatar: hash === null ? null : { hash, mediaType: 'image/png' },
  initials: participant.slice(0, 2).toUpperCase(),
  updatedAt: null,
  handle: null,
})

/**
 * A page's client that answers `participants.resolve` with `profiles` and `participants.avatar` with the hash as the
 * bytes, except a hash in `broken`; every call is recorded.
 */
const client = (
  calls: Ref.Ref<ReadonlyArray<string>>,
  options: { readonly profiles?: ReadonlyArray<Profile>; readonly broken?: ReadonlyArray<string>; readonly refuse?: boolean } = {},
): KernelClient['Service'] => ({
  participant: { id: 'local', kind: 'human' },
  invoke: (operation, input) =>
    Effect.gen(function* () {
      const hash = typeof input === 'object' && input !== null && 'hash' in input ? String(input.hash) : ''
      yield* Ref.update(calls, all => [...all, `${operation.id} ${hash}`])
      const refused = options.refuse === true || options.broken?.includes(hash) === true
      if (refused && operation.error !== undefined) {
        const error = yield* Schema.decodeUnknownEffect(operation.error)({
          _tag: 'ParticipantsNotFound',
          message: 'No such avatar.',
          hint: 'Set one again.',
        }).pipe(Effect.orDie)
        return yield* Effect.fail(error)
      }
      const answer =
        operation.id === participantsAvatar.id
          ? { mediaType: 'image/png', base64: hash }
          : operation.id === participantsResolve.id
            ? { profiles: options.profiles ?? [] }
            : yield* Effect.die(`no ${operation.id} in this test`)

      return yield* Schema.decodeUnknownEffect(operation.output)(answer).pipe(Effect.orDie)
    }),
  invokeById: operation => Effect.die(`no ${operation} in this test`),
  stream: operation => Stream.die(`no ${operation.id} in this test`),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

/** What a command body may read from the page's framework (`TestHost`'s fakes); a picture's read uses none of it. */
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

const avatarReads = (calls: ReadonlyArray<string>) => calls.filter(call => call.startsWith(`${participantsAvatar.id} `))

describe('profile pictures in the presence faces', () => {
  it('a face below 24 px holds one initial; the header’s 24 px holds two', () => {
    assert.strictEqual(Avatar.initialsAt(ada, 'header'), 'AL')
    assert.strictEqual(Avatar.initialsAt(ada, 'row'), 'A')
    assert.strictEqual(Avatar.initialsAt(ada, 'mark'), 'A')
    assert.strictEqual(Avatar.initialsAt(person('bea', 'Bea'), 'row'), 'B')
  })

  it.effect('a thread row draws the picture once it is read, over the initial that stays until then; an agent keeps its square', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RowAvatarsNoDeps, {})
      const tile = (participant: string) => Locator.attr('data-watcher', participant)
      s.expectHas(RowPlaced.make()).resolve(RowPlaced, RowAvatarsMessage.Configured({ threadId: 't1' }))
      s.subscription(
        Subscription.keyOf('presence-row', 't1'),
        RowAvatarsMessage.Received({ presence: { thread: 't1', watching: 2, watchers: [ada, agentFace] } }),
      )
      s.expectHas(RowColors.make({ ids: ['ada', 'run:r1'] })).resolve(
        RowColors,
        RowAvatarsMessage.Colored({ colors: { ada: 'green' }, avatars: { ada: 'h-row-ada', 'run:r1': 'h-row-agent' } }),
      )
      // Loading: the initial, no picture, no empty image.
      s.expectHas(RowPicture.make({ hash: 'h-row-ada' }))
      s.expect(photo(tile('ada'))).toBeAbsent()
      s.expect(tile('ada')).toHaveText('A')
      s.resolve(RowPicture, RowAvatarsMessage.Pictured({ hash: 'h-row-ada', url: url('ada') }))
      s.resolve(RowPicture, RowAvatarsMessage.Pictured({ hash: 'h-row-agent', url: url('agent') }))
      s.expect(photo(tile('ada'))).toHaveAttribute('src', url('ada'))
      // The name is the row's label; the picture says nothing more.
      s.expect(photo(tile('ada'))).toHaveAttribute('alt', '')
      s.expect(tile('ada')).toHaveAttribute('data-photo', 'on')
      s.expect(tile('ada')).toHaveAttribute('data-color', 'green')
      s.expect(photo(tile('run:r1'))).toBeAbsent()
      s.expect(tile('run:r1')).toHaveText('N')
    }),
  )

  it.effect('no picture, or one that cannot be read, leaves the initials', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RowAvatarsNoDeps, {})
      const tile = (participant: string) => Locator.attr('data-watcher', participant)
      s.expectHas(RowPlaced.make()).resolve(RowPlaced, RowAvatarsMessage.Configured({ threadId: 't1' }))
      const bea = person('bea', 'Bea')
      s.subscription(Subscription.keyOf('presence-row', 't1'), RowAvatarsMessage.Received({ presence: { thread: 't1', watching: 2, watchers: [ada, bea] } }))
      s.expectHas(RowColors.make({ ids: ['ada', 'bea'] })).resolve(RowColors, RowAvatarsMessage.Colored({ colors: {}, avatars: { ada: 'h-row-broken' } }))
      s.resolve(RowPicture, RowAvatarsMessage.Pictured({ hash: 'h-row-broken', url: '' }))
      s.expect(photo(tile('ada'))).toBeAbsent()
      s.expect(tile('ada')).toHaveText('A')
      s.expect(tile('ada')).toHaveAttribute('data-photo', false)
      s.expect(photo(tile('bea'))).toBeAbsent()
      s.expect(tile('bea')).toHaveText('B')
      s.expectNone()
    }),
  )

  it.effect('Here now draws the picture in a person’s row', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HereNowNoDeps, {})
      s.resolve(HereNowPlaced, HereNowMessage.Placed({ header: false }))
      const here = { ...ada, focus: { panel: 'thread', anchor: 'm-1' }, runId: null, activity: null }
      s.subscription(
        'presence-here',
        HereNowMessage.Received({ overview: { threads: [{ thread: 't1', title: 'Release notes', watching: 1, watchers: [here] }] } }),
      )
      s.expectHas(HereNowColors.make({ ids: ['ada'] })).resolve(
        HereNowColors,
        HereNowMessage.Colored({ colors: { ada: 'cobalt' }, avatars: { ada: 'h-here-ada' } }),
      )
      const face = Locator.inside(Locator.attr('data-here', 'ada'), Locator.attr('data-shape', 'circle'))
      s.expect(face).toHaveText('A')
      s.expect(photo(face)).toBeAbsent()
      s.expectHas(HereNowPicture.make({ hash: 'h-here-ada' })).resolve(HereNowPicture, HereNowMessage.Pictured({ hash: 'h-here-ada', url: url('here') }))
      s.expect(photo(face)).toHaveAttribute('src', url('here'))
      s.expect(face).toHaveAttribute('data-color', 'cobalt')
    }),
  )

  it('the header’s stack draws the picture inside the 24 px face, which keeps two initials under it', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    const me = watcher({ participant: 'ada', name: 'Ada' })
    const bea = watcher({ participant: 'bea', name: 'Bea Rivers' })
    s.resolve(
      Watch,
      WatchingMessage.Seen({ answer: { ...view([me, bea]), joined: false, self: { participant: 'ada', session: 'web-ada', presenting: false } }, sent: false }),
    )
    s.resolve(WatchingColors, WatchingMessage.Colored({ colors: { bea: 'green' }, avatars: { bea: 'h-head-bea' } }))
    const tile = Locator.attr('data-watcher', 'bea')
    s.expect(tile).toHaveText('BR')
    s.expect(photo(tile)).toBeAbsent()
    s.expectHas(WatchingPicture.make({ hash: 'h-head-bea' }))
    s.resolve(WatchingPicture, WatchingMessage.Pictured({ hash: 'h-head-bea', url: url('bea') }))
    s.expect(photo(tile)).toHaveAttribute('src', url('bea'))
    s.expect(tile).toHaveAttribute('data-photo', 'on')
  })

  it.effect('the typing line’s 16 px face draws the picture over its one initial', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TypingLineNoDeps, {})
      s.expectHas(TypingPlaced.make()).resolve(TypingPlaced, TypingLineMessage.Configured({ threadId: 't1' }))
      const lee: RowWatcher = { ...person('lee', 'Lee Park'), typing: true }
      s.subscription(Subscription.keyOf('presence-typing', 't1'), TypingLineMessage.Received({ seat: { held: true, typing: { count: 1, typists: [lee] } } }))
      s.expectHas(TypingColors.make({ ids: ['lee'] })).resolve(TypingColors, TypingLineMessage.Colored({ colors: {}, avatars: { lee: 'h-typing-lee' } }))
      const face = Locator.attr('data-typist', 'lee')
      s.expect(face).toHaveText('L')
      s.expectHas(TypingPicture.make({ hash: 'h-typing-lee' })).resolve(TypingPicture, TypingLineMessage.Pictured({ hash: 'h-typing-lee', url: url('lee') }))
      s.expect(photo(face)).toHaveAttribute('src', url('lee'))
    }),
  )

  it('a reading mark draws the picture over its one initial', () => {
    const s = HtmlScene.start(ReadingMarksNoDeps, {})
    s.resolve(MarksPlaced, ReadingMarksMessage.Configured({ threadId: 't1', place: 'message', anchor: 'm1', self: 'me', status: '', following: '' }))
    const bea = watcher({ participant: 'bea', name: 'Bea', focus: { panel: 'thread', anchor: 'm1' } })
    s.subscription(Subscription.keyOf('presence-marks', 't1'), ReadingMarksMessage.Changed({ view: view([bea]), at: 0, scrolling: false }))
    s.resolve(MarksColors, ReadingMarksMessage.Colored({ colors: { bea: 'green' }, avatars: { bea: 'h-mark-bea' } }))
    const mark = Locator.attr('data-mark', 'bea')
    s.expect(mark).toHaveText('B')
    s.expect(photo(mark)).toBeAbsent()
    s.expectHas(MarksPicture.make({ hash: 'h-mark-bea' }))
    s.resolve(MarksPicture, ReadingMarksMessage.Pictured({ hash: 'h-mark-bea', url: url('mark') }))
    s.expect(photo(mark)).toHaveAttribute('src', url('mark'))
  })

  // M44: a picture another person changes redraws in Here now, the rows and the header with no reload. Each island
  // follows `ProfilePictures.changes` for the people it draws (an agent keeps its square) and resolves them again: a new
  // hash loads its picture, and a picture its person removed goes, leaving the initials.
  it.effect('Here now follows the people it draws: a changed picture loads, a removed one leaves the initials', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HereNowNoDeps, {})
      s.resolve(HereNowPlaced, HereNowMessage.Placed({ header: false }))
      const here = { ...ada, focus: { panel: 'thread', anchor: 'm-1' }, runId: null, activity: null }
      const agentHere = { ...agentFace, focus: null, runId: 'r1', activity: null }
      s.subscription(
        'presence-here',
        HereNowMessage.Received({ overview: { threads: [{ thread: 't1', title: 'Release notes', watching: 2, watchers: [here, agentHere] }] } }),
      )
      s.resolve(HereNowColors, HereNowMessage.Colored({ colors: { ada: 'cobalt' }, avatars: { ada: 'h-here-1' } }))
      s.resolve(HereNowPicture, HereNowMessage.Pictured({ hash: 'h-here-1', url: url('here-1') }))
      const face = Locator.inside(Locator.attr('data-here', 'ada'), Locator.attr('data-shape', 'circle'))
      s.expect(photo(face)).toHaveAttribute('src', url('here-1'))

      s.subscription(Subscription.keyOf('presence-faces', 'ada'), HereNowMessage.FacesChanged())
      s.expectHas(HereNowColors.make({ ids: ['ada'] })).resolve(
        HereNowColors,
        HereNowMessage.Colored({ colors: { ada: 'cobalt' }, avatars: { ada: 'h-here-2' } }),
      )
      s.expectHas(HereNowPicture.make({ hash: 'h-here-2' })).resolve(HereNowPicture, HereNowMessage.Pictured({ hash: 'h-here-2', url: url('here-2') }))
      s.expect(photo(face)).toHaveAttribute('src', url('here-2'))

      s.subscription(Subscription.keyOf('presence-faces', 'ada'), HereNowMessage.FacesChanged())
      s.resolve(HereNowColors, HereNowMessage.Colored({ colors: { ada: 'cobalt' }, avatars: {} }))
      s.expect(photo(face)).toBeAbsent()
      s.expect(face).toHaveText('A')
    }),
  )

  it.effect('a thread row follows the people on it and redraws a changed picture', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RowAvatarsNoDeps, {})
      const tile = Locator.attr('data-watcher', 'ada')
      s.resolve(RowPlaced, RowAvatarsMessage.Configured({ threadId: 't1' }))
      s.subscription(
        Subscription.keyOf('presence-row', 't1'),
        RowAvatarsMessage.Received({ presence: { thread: 't1', watching: 2, watchers: [ada, agentFace] } }),
      )
      s.resolve(RowColors, RowAvatarsMessage.Colored({ colors: { ada: 'green' }, avatars: { ada: 'h-row-1' } }))
      s.resolve(RowPicture, RowAvatarsMessage.Pictured({ hash: 'h-row-1', url: url('row-1') }))
      s.subscription(Subscription.keyOf('presence-faces', 'ada'), RowAvatarsMessage.FacesChanged())
      s.expectHas(RowColors.make({ ids: ['ada'] })).resolve(RowColors, RowAvatarsMessage.Colored({ colors: { ada: 'green' }, avatars: { ada: 'h-row-2' } }))
      s.resolve(RowPicture, RowAvatarsMessage.Pictured({ hash: 'h-row-2', url: url('row-2') }))
      s.expect(photo(tile)).toHaveAttribute('src', url('row-2'))
    }),
  )

  it('the header’s stack follows the other people here and redraws a changed picture', () => {
    const s = HtmlScene.start(WatchingNoDeps, {})
    const me = watcher({ participant: 'ada', name: 'Ada' })
    const bea = watcher({ participant: 'bea', name: 'Bea Rivers' })
    s.resolve(
      Watch,
      WatchingMessage.Seen({ answer: { ...view([me, bea]), joined: false, self: { participant: 'ada', session: 'web-ada', presenting: false } }, sent: false }),
    )
    s.resolve(WatchingColors, WatchingMessage.Colored({ colors: { bea: 'green' }, avatars: { bea: 'h-head-1' } }))
    s.resolve(WatchingPicture, WatchingMessage.Pictured({ hash: 'h-head-1', url: url('head-1') }))
    s.subscription(Subscription.keyOf('presence-faces', 'bea'), WatchingMessage.FacesChanged())
    s.expectHas(WatchingColors.make({ ids: ['bea'] })).resolve(
      WatchingColors,
      WatchingMessage.Colored({ colors: { bea: 'green' }, avatars: { bea: 'h-head-2' } }),
    )
    s.resolve(WatchingPicture, WatchingMessage.Pictured({ hash: 'h-head-2', url: url('head-2') }))
    s.expect(photo(Locator.attr('data-watcher', 'bea'))).toHaveAttribute('src', url('head-2'))
  })

  it('a reading mark follows the people it marks: a changed picture loads, a removed one leaves the initial', () => {
    const s = HtmlScene.start(ReadingMarksNoDeps, {})
    s.resolve(MarksPlaced, ReadingMarksMessage.Configured({ threadId: 't1', place: 'message', anchor: 'm1', self: 'me', status: '', following: '' }))
    const bea = watcher({ participant: 'bea', name: 'Bea', focus: { panel: 'thread', anchor: 'm1' } })
    s.subscription(Subscription.keyOf('presence-marks', 't1'), ReadingMarksMessage.Changed({ view: view([bea]), at: 0, scrolling: false }))
    s.resolve(MarksColors, ReadingMarksMessage.Colored({ colors: { bea: 'green' }, avatars: { bea: 'h-mark-1' } }))
    s.resolve(MarksPicture, ReadingMarksMessage.Pictured({ hash: 'h-mark-1', url: url('mark-1') }))
    const mark = Locator.attr('data-mark', 'bea')
    s.expect(photo(mark)).toHaveAttribute('src', url('mark-1'))

    s.subscription(Subscription.keyOf('presence-faces', 'bea'), ReadingMarksMessage.FacesChanged())
    s.expectHas(MarksColors.make({ ids: ['bea'] })).resolve(
      MarksColors,
      ReadingMarksMessage.Colored({ colors: { bea: 'green' }, avatars: { bea: 'h-mark-2' } }),
    )
    s.expectHas(MarksPicture.make({ hash: 'h-mark-2' })).resolve(MarksPicture, ReadingMarksMessage.Pictured({ hash: 'h-mark-2', url: url('mark-2') }))
    s.expect(photo(mark)).toHaveAttribute('src', url('mark-2'))

    s.subscription(Subscription.keyOf('presence-faces', 'bea'), ReadingMarksMessage.FacesChanged())
    s.resolve(MarksColors, ReadingMarksMessage.Colored({ colors: { bea: 'green' }, avatars: {} }))
    s.expect(photo(mark)).toBeAbsent()
    s.expect(mark).toHaveText('B')
  })

  it.effect('the typing line follows the people typing and redraws a changed picture', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TypingLineNoDeps, {})
      s.expectHas(TypingPlaced.make()).resolve(TypingPlaced, TypingLineMessage.Configured({ threadId: 't1' }))
      const lee: RowWatcher = { ...person('lee', 'Lee Park'), typing: true }
      s.subscription(
        Subscription.keyOf('presence-typing', 't1'),
        TypingLineMessage.Received({ seat: { held: true, typing: { count: 1, typists: [lee, agentFace] } } }),
      )
      s.resolve(TypingColors, TypingLineMessage.Colored({ colors: {}, avatars: { lee: 'h-typing-1' } }))
      s.resolve(TypingPicture, TypingLineMessage.Pictured({ hash: 'h-typing-1', url: url('typing-1') }))
      const face = Locator.attr('data-typist', 'lee')
      s.expect(photo(face)).toHaveAttribute('src', url('typing-1'))

      // Only the people: an agent keeps its square and is never followed.
      s.subscription(Subscription.keyOf('presence-faces', 'lee'), TypingLineMessage.FacesChanged())
      s.expectHas(TypingColors.make({ ids: ['lee'] })).resolve(TypingColors, TypingLineMessage.Colored({ colors: {}, avatars: { lee: 'h-typing-2' } }))
      s.expectHas(TypingPicture.make({ hash: 'h-typing-2' })).resolve(TypingPicture, TypingLineMessage.Pictured({ hash: 'h-typing-2', url: url('typing-2') }))
      s.expect(photo(face)).toHaveAttribute('src', url('typing-2'))
    }),
  )

  it.effect('one participants.resolve names each face’s colour and picture hash; a refused one names none', () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make<ReadonlyArray<string>>([])
      const named = yield* AvatarPictures.resolve(client(calls, { profiles: [profile('ada', 'h-ada'), profile('bea', null)] }), ['ada', 'bea'])
      assert.deepStrictEqual(named, { colors: { ada: 'green', bea: 'green' }, avatars: { ada: 'h-ada' } })
      const refused = yield* AvatarPictures.resolve(client(calls, { refuse: true }), ['ada'])
      assert.deepStrictEqual(refused, { colors: {}, avatars: {} })
    }),
  )

  it.effect('another installation’s person keeps its key in every face, and is resolved and followed by its did', () =>
    Effect.gen(function* () {
      // PR #82 review 2, point 3 (M79): presence names another installation's person `["<installation>","<id>"]`, a key
      // with a comma in it. Their colour and picture are their did's, the same person on every surface.
      const gusDid = 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH'
      const gusKey = JSON.stringify(['did:key:z6MkInstallationOfGus', gusDid])
      const calls = yield* Ref.make<ReadonlyArray<string>>([])
      const named = yield* AvatarPictures.resolve(client(calls, { profiles: [profile(gusDid, 'h-gus'), profile('ada', null)] }), [gusKey, 'ada'])
      assert.deepStrictEqual(named, { colors: { [gusKey]: 'green', ada: 'green' }, avatars: { [gusKey]: 'h-gus' } })

      const s = yield* HtmlScene.make(TypingLineNoDeps, {})
      s.expectHas(TypingPlaced.make()).resolve(TypingPlaced, TypingLineMessage.Configured({ threadId: 't1' }))
      const typists: ReadonlyArray<RowWatcher> = [
        { ...person('lee', 'Lee Park'), typing: true },
        { ...person(gusKey, 'Gus Peer'), typing: true },
      ]
      s.subscription(Subscription.keyOf('presence-typing', 't1'), TypingLineMessage.Received({ seat: { held: true, typing: { count: 2, typists } } }))
      s.resolve(TypingColors, TypingLineMessage.Colored({ colors: {}, avatars: {} }))
      s.subscription(Subscription.keyOf('presence-faces', AvatarPictures.people(typists)), TypingLineMessage.FacesChanged())
      s.expectHas(TypingColors.make({ ids: [gusKey, 'lee'] })).resolve(TypingColors, TypingLineMessage.Colored({ colors: {}, avatars: {} }))
    }),
  )

  it.effect('each picture is read once per page, however many faces and islands draw it', () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make<ReadonlyArray<string>>([])
      const loads = yield* Effect.all([RowPicture, HereNowPicture, WatchingPicture, TypingPicture, MarksPicture]).pipe(
        Effect.provide(Layer.mergeAll(RowPicture.layer, HereNowPicture.layer, WatchingPicture.layer, TypingPicture.layer, MarksPicture.layer)),
        Effect.provideService(KernelClient, client(calls)),
      )
      // Every island asks at once (the page's first paint), then again (a face drawn later).
      const first = yield* Effect.all(
        loads.flatMap(load => [load({ hash: 'h-shared' }), load({ hash: 'h-shared' })]),
        { concurrency: 'unbounded' },
      )
      const later = yield* Effect.all(loads.map(load => load({ hash: 'h-shared' })))
      for (const message of [...first, ...later]) assert.deepInclude(message, { _tag: 'Pictured', hash: 'h-shared', url: url('h-shared') })
      assert.deepStrictEqual(avatarReads(yield* Ref.get(calls)), ['participants.avatar h-shared'])
      // Another picture is its own read.
      yield* Effect.all(loads.map(load => load({ hash: 'h-other' })))
      assert.deepStrictEqual(avatarReads(yield* Ref.get(calls)), ['participants.avatar h-shared', 'participants.avatar h-other'])
    }).pipe(Effect.provide(framework)),
  )

  it.effect('a picture that cannot be read answers no URL, and a face drawn later tries again', () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make<ReadonlyArray<string>>([])
      const load = yield* RowPicture.pipe(Effect.provide(RowPicture.layer), Effect.provideService(KernelClient, client(calls, { broken: ['h-broken'] })))
      assert.deepInclude(yield* load({ hash: 'h-broken' }), { _tag: 'Pictured', hash: 'h-broken', url: '' })
      assert.deepInclude(yield* load({ hash: 'h-broken' }), { _tag: 'Pictured', hash: 'h-broken', url: '' })
      assert.lengthOf(avatarReads(yield* Ref.get(calls)), 2)
    }).pipe(Effect.provide(framework)),
  )
})
