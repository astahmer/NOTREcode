import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import type { Connection } from '@notrecode/sdk/client'
import { Effect, Fiber, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { Slash } from '../src/app/slash.ts'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * The People screen (the TUI half of the participants plugin): `/people` lists every identity this installation knows —
 * the name it resolves to, its kind badge, the nickname the caller keeps for it and where that name came from — Enter
 * reads the picked one (`participants.get`), and `n` nicknames it through the one-line input form
 * (`participants.nickname`). Nothing is mocked: the real participants built-in answers over a scratch installation's
 * SQLite, and the three identities are stored the way they are stored for real, one call each.
 */

/** A profile as `participants.get` answers it: the fields these tests read back. */
const Profile = Schema.Struct({
  participant: Schema.String,
  name: Schema.String,
  kind: Schema.String,
  nickname: Schema.NullOr(Schema.String),
  source: Schema.String,
})
const profileOf = (connection: Connection, participant: string) =>
  connection.invokeEncoded('participants.get', { participant }).pipe(Effect.map(Schema.decodeUnknownSync(Profile)))

/** A paired device's did: a shape the plugin reads as a `device`, not as a person. */
const device = 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK'

/**
 * Every name here is set by a call, except the one row that must keep its default: an agent's default name is its id
 * without the prefix, which no machine's `$USER` changes, and a row stored with a color alone still answers that default.
 */
const seed = (connection: Connection) =>
  Effect.gen(function* () {
    yield* connection.invokeEncoded('participants.set', { name: 'Alan' })
    yield* connection.invokeEncoded('participants.setFor', { participant: 'agent:scout', name: 'Scout' })
    yield* connection.invokeEncoded('participants.setFor', { participant: device, name: 'Phone' })
    // A stored row that only carries a color: nobody named it, so its name is the default, and Enter must say which.
    yield* connection.invokeEncoded('participants.setFor', { participant: 'agent:librarian', color: 'green' })
  })

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(seen.text).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const rowsOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rows : [])
const inScreen = (seen: Seen, rows: number) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'people' && rowsOf(seen).length === rows && settled(seen)
const inForm = (seen: Seen) => seen.model.overlay._tag === 'OpForm' && settled(seen)
const shows = (seen: Seen, operation: string) => seen.model.overlay._tag === 'OpResult' && seen.model.overlay.operation === operation && settled(seen)
/** What the rows say, joined: the screen's own words, without the frame's chrome around them. */
const said = (seen: Seen) =>
  rowsOf(seen)
    .map(row => `${row.label} ${row.detail}`)
    .join('\n')
/** The one-line input form's own text, which is the input the operation will be called with. */
const formInput = (seen: Seen) => (seen.model.overlay._tag === 'OpForm' ? seen.model.overlay.input.text : '')

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** Every built-in the TUI boots but the one this session never needs: a fresh installation's inbox stays empty. */
const config = { plugins: { builtin: { inbox: { enabled: false } } } }

describe('the people screen', () => {
  live(
    'lists everyone this installation knows, reads the one Enter picks, and nicknames one through the form',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(config)
        const connection = localConnection({ home, project: null })
        yield* Effect.addFinalizer(() => connection.close)
        yield* seed(connection)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        // `/people` is the plugin's own screen, listed from its manifest row: the palette names it and its first read.
        // Read once the exposed operations arrived: they add loose rows (`/mcp.servers.signInComplete`) whose wider label
        // truncates the detail column at 80 columns, so the row's detail is read from the model, not the frame.
        yield* term.type('/people')
        const listed = yield* frameMatching(
          frames,
          seen => seen.text.includes('/people') && seen.model.focus === 'composer' && seen.model.tools !== undefined,
          'the slash row',
        )
        const screenRow = Slash.rows(listed.model).find(row => row.name === 'people' && row.action._tag === 'Screen')
        assert.strictEqual(screenRow?.detail, 'People · participants.list', 'the slash list carries the plugin screen and the operation it loads')
        assert.include(listed.text, 'People · participants', 'the slash list shows that row')

        yield* term.press('return')
        const opened = yield* frameMatching(frames, seen => inScreen(seen, 4), 'the people screen')
        assert.include(opened.text, 'People · 4', 'one row per identity with a stored profile')
        const rows = said(opened)
        assert.include(rows, 'Alan', 'the local person, under the name it set')
        assert.include(rows, 'Scout', 'the agent, under the name it was given')
        assert.include(rows, 'Phone', 'the paired device, under the name it was given')
        assert.include(rows, 'librarian', 'an identity nobody named is listed under its default name')
        // Each row says what the identity is, that nobody nicknamed it, and where its name came from.
        assert.include(rows, 'human', 'the local person is a human')
        assert.include(rows, 'agent', 'an agent row says so')
        assert.include(rows, 'device', 'a device row says so')
        assert.include(rows, 'no nickname', 'a row nobody nicknamed says exactly that')
        assert.include(rows, 'seen here', 'a local identity was seen here, not at another installation')
        assert.include(rows, 'set here', 'a name a call stored here says so, instead of claiming a default')
        assert.include(rows, 'default name', 'a name no call set says it is the default, not the stored code')
        assert.notInclude(rows, device, 'the row shows a name, never the did')
        assert.include(opened.text, '[⏎] Read  [n] Nickname  [esc] close', 'every key the screen answers is in the footer')
        yield* snapshot('people', opened)

        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => inScreen(seen, 4) && seen.model.width === 120, 'the wide frame')
        yield* snapshot('people', wide)
        yield* term.resize(80, 24)
        yield* frameMatching(frames, seen => inScreen(seen, 4) && seen.model.width === 80, 'the narrow frame again')

        // Enter reads the picked row: `participants.get` answers one profile, and the result says what it is.
        yield* term.press('return')
        const read = yield* frameMatching(frames, seen => shows(seen, 'participants.get'), 'the picked profile')
        assert.isFalse(read.model.overlay._tag === 'OpResult' && read.model.overlay.isError, 'reading a profile cannot fail here')
        assert.include(read.text, 'Alan', 'the profile Enter opened is the row under the cursor')
        assert.include(read.text, 'human', 'the result says what the participant is')
        assert.include(read.text, 'no nickname', 'the result says the caller keeps no nickname for it')
        assert.include(read.text, 'its name is set here', 'the result words a name a call stored the way the list does')
        yield* term.press('escape')
        yield* frameMatching(frames, seen => inScreen(seen, 4), 'the list after the read')

        // Down to the row nobody named: Enter says its name is the default, in the list's own words, not the stored code.
        yield* term.press('down', 'down', 'down')
        yield* term.press('return')
        const fallback = yield* frameMatching(frames, seen => shows(seen, 'participants.get'), 'the default profile')
        assert.include(fallback.text, 'librarian', 'the profile Enter opened is the row under the cursor')
        assert.include(fallback.text, 'its name is default name', 'the result says the name came from the default, in the list’s words')
        assert.notInclude(fallback.text, 'its name is default\n', 'never the stored code on its own')
        yield* snapshot('people-default', fallback)
        yield* term.press('escape')
        yield* frameMatching(frames, seen => inScreen(seen, 4), 'the list after reading the default')

        // Up to the agent, then `n`: the form opens on the picked participant, with the nickname left to type.
        yield* term.press('up')
        yield* term.type('n')
        const form = yield* frameMatching(frames, inForm, 'the nickname form')
        assert.strictEqual(formInput(form), '{"participant":"agent:scout","name":""}', 'the form names the picked participant and no nickname yet')
        assert.include(form.text, 'participants.nickname', 'the form is the operation’s own input')

        // The form opens its caret on the first character of the line, so typing a nickname means walking to the value
        // first: end, then back over `"}` into the empty string, then the name.
        yield* term.press('end', 'left', 'left')
        yield* term.type('Captain')
        yield* frameMatching(frames, seen => inForm(seen) && formInput(seen).includes('"Captain"'), 'the typed nickname')
        yield* term.press('return')
        const nicknamed = yield* frameMatching(frames, seen => shows(seen, 'participants.nickname'), 'the nickname result')
        assert.isFalse(nicknamed.model.overlay._tag === 'OpResult' && nicknamed.model.overlay.isError, 'a local identity can be nicknamed here')
        assert.include(nicknamed.text, 'Captain', 'the result is the profile as the caller now sees it')
        yield* snapshot('people-nicknamed', nicknamed)

        // The one write the screen made is the nickname the form carried, and nothing else moved.
        const scout = yield* profileOf(connection, 'agent:scout')
        assert.deepStrictEqual(
          { name: scout.name, nickname: scout.nickname, source: scout.source },
          { name: 'Captain', nickname: 'Captain', source: 'nickname' },
          'exactly one participants.nickname ran, with the text the form carried',
        )
        assert.strictEqual((yield* profileOf(connection, 'local')).nickname, null, 'the row the form did not name keeps no nickname')
        assert.strictEqual((yield* profileOf(connection, device)).nickname, null, 'and neither does the device')

        // Esc closes the result: a form's answer belongs to no screen, so the composer is what it goes back to, and
        // opening `/people` again is what reads the list the nickname changed.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => seen.model.overlay._tag === 'None' && settled(seen), 'the composer after the form')
        yield* term.type('/people')
        yield* frameMatching(frames, seen => seen.text.includes('/people') && seen.model.focus === 'composer', 'the slash row again')
        yield* term.press('return')
        const reloaded = yield* frameMatching(frames, seen => inScreen(seen, 4), 'the list after the nickname')
        assert.include(said(reloaded), 'Captain', 'the row shows the nickname the caller gave it')
        assert.include(said(reloaded), 'nicknamed Captain', 'the row says the caller’s own nickname is the name it shows')
        assert.notInclude(said(reloaded), 'Scout', 'the name the agent was given here is no longer the one the caller reads')
        yield* snapshot('people-renamed', reloaded)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and the participants built-in and runs the TUI's real loop: about 2 s here, more when loaded.
    30_000,
  )

  live(
    'on an installation that knows nobody, offers the one command that names the first participant',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(config)
        const connection = localConnection({ home, project: null })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        yield* term.type('/people')
        yield* frameMatching(frames, seen => seen.text.includes('/people') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, seen => inScreen(seen, 1), 'the empty people screen')
        assert.include(opened.text, 'People · 1', 'the empty screen is one row, not an empty list whose keys do nothing')
        // No profile at all: one row names the command that stores one, instead of a blank list.
        assert.include(said(opened), 'no profile', 'the empty screen says nobody has a profile yet')
        assert.include(said(opened), 'notre participants set --name <you>', 'and names the command and flag that store the first one')
        yield* snapshot('people-empty', opened)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // The same real boot as the flow above, with no identity to list.
    30_000,
  )
})
