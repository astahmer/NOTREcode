import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { instructionsPlugin } from '@notrecode/instructions'
import { instructionsResolve } from '@notrecode/instructions/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, FileSystem } from 'effect'
import { claudeCodeProtocol, codexProtocol, copilotProtocol, opencodeProtocol, piProtocol, vibeProtocol } from '../src/index.ts'
import { ContributedInstructions, type SessionInstructions } from '../src/contributed-instructions.ts'
import { SessionKept } from '../src/session-kept.ts'

const cards = { path: 'notrecode:cards', content: 'Draw a card.', hash: 'c1' }
const pins = { path: 'notrecode:pins', content: 'Read page 7.', hash: 'p1' }
const { plan } = ContributedInstructions

/** What a session opened with `documents` in its system prompt keeps on its marker. */
const opened = (documents: ReadonlyArray<typeof cards>) => plan({ documents, stored: null, resumed: false, appends: true })

describe('what a CLI session is told of the documents plugins contribute', () => {
  it('a new session gets every document in its system prompt, and nothing in the message', () => {
    const { system, message, state, changed } = opened([cards, pins])
    assert.strictEqual(system, 'Instructions from notrecode:cards:\n\nDraw a card.\n\n---\n\nInstructions from notrecode:pins:\n\nRead page 7.')
    assert.isNull(message)
    assert.isTrue(changed)
    assert.deepStrictEqual(state, { system, told: { 'notrecode:cards': 'c1', 'notrecode:pins': 'p1' }, said: [] })
  })

  it('a CLI that cannot append to its system prompt reads them at the head of the first message', () => {
    const { system, message } = plan({ documents: [cards], stored: null, resumed: false, appends: false })
    assert.isNull(system)
    assert.strictEqual(message, '<notrecode-instructions>\nInstructions from notrecode:cards:\n\nDraw a card.\n</notrecode-instructions>')
  })

  it('text longer than one launch argument may be moves to the message whole', () => {
    const long = { ...pins, content: 'é'.repeat(25_000) }
    const { system, message } = opened([cards, long])
    assert.isNull(system)
    assert.include(message ?? '', long.content)
    assert.include(message ?? '', 'Draw a card.')
  })

  it('a resumed session with the same documents keeps its system text and is told nothing twice', () => {
    const stored = opened([cards, pins]).state
    assert.deepStrictEqual(plan({ documents: [cards, pins], stored, resumed: true, appends: true }), {
      system: stored?.system ?? null,
      message: null,
      state: stored,
      changed: false,
    })
  })

  it('a changed, a new and a removed document reach a resumed session once, with its system text untouched', () => {
    const stored = opened([cards, pins]).state
    const edited = { ...cards, content: 'Draw two cards.', hash: 'c2' }
    const skills = { path: 'notrecode:skills', content: 'Load a skill.', hash: 's1' }
    const next = plan({ documents: [edited, skills], stored, resumed: true, appends: true })
    assert.strictEqual(next.system, stored?.system)
    assert.include(next.message ?? '', 'Draw two cards.')
    assert.include(next.message ?? '', 'Load a skill.')
    assert.include(next.message ?? '', 'The instructions from notrecode:pins no longer apply. Disregard them.')
    assert.isNull(plan({ documents: [edited, skills], stored: next.state, resumed: true, appends: true }).message)
  })

  it('a session opened before anything was told keeps its launch and reads the documents in its next message', () => {
    const next = plan({ documents: [cards], stored: null, resumed: true, appends: true })
    assert.isNull(next.system)
    assert.include(next.message ?? '', 'Draw a card.')
    assert.deepStrictEqual(next.state, { system: null, told: { 'notrecode:cards': 'c1' }, said: ['notrecode:cards'] })
  })

  it('a session that got its documents in a message records them in said, and a turn adds to it, never removes', () => {
    const first = plan({ documents: [cards], stored: null, resumed: false, appends: false }).state
    const edited = { ...cards, content: 'Draw two cards.', hash: 'c2' }
    const next = plan({ documents: [edited, pins], stored: first, resumed: true, appends: false })
    assert.deepStrictEqual(next.state?.said, ['notrecode:cards', 'notrecode:pins'])
    const quiet = plan({ documents: [edited, pins], stored: next.state, resumed: true, appends: false })
    assert.deepStrictEqual(quiet.state, next.state, 'a turn with no message keeps said as it was')
  })

  it('an old record without said and with no system text reads each of its paths once', () => {
    const old = { system: null, told: { 'notrecode:cards': 'c1' } }
    const next = plan({ documents: [cards], stored: old, resumed: true, appends: true })
    assert.include(next.message ?? '', 'Draw a card.')
    assert.isNull(plan({ documents: [cards], stored: next.state, resumed: true, appends: true }).message)
  })

  it('an old record with system text keeps what it says: nothing is sent again', () => {
    const old = { system: 'Instructions from notrecode:cards:\n\nDraw a card.', told: { 'notrecode:cards': 'c1' } }
    assert.isNull(plan({ documents: [cards], stored: old, resumed: true, appends: true }).message)
  })

  describe('a summary of the session', () => {
    const summarized = (state: SessionInstructions | null, failed = false) => SessionKept.afterCompaction({ state, failed })
    const edited = { ...cards, content: 'Draw two cards.', hash: 'c2' }
    const disavowed = (path: string) => `The instructions from ${path} no longer apply. Disregard them.`

    it('a changed document is told again once, the turn after the summary, then not again', () => {
      const stored = opened([cards]).state
      const sent = plan({ documents: [edited], stored, resumed: true, appends: true })
      assert.include(sent.message ?? '', 'Draw two cards.')
      const emptied = summarized(sent.state)
      assert.deepStrictEqual(emptied, { system: sent.state?.system ?? null, told: { 'notrecode:cards': '' }, said: [] })
      const after = plan({ documents: [edited], stored: emptied, resumed: true, appends: true })
      assert.include(after.message ?? '', 'Draw two cards.')
      assert.isNull(plan({ documents: [edited], stored: after.state, resumed: true, appends: true }).message)
    })

    it('a withdrawn document gets its line once, after a summary too', () => {
      const stored = opened([cards, pins]).state
      const gone = plan({ documents: [cards], stored, resumed: true, appends: true })
      assert.include(gone.message ?? '', disavowed('notrecode:pins'))
      assert.deepStrictEqual(gone.state?.said, ['notrecode:pins'])
      const again = plan({ documents: [cards], stored: summarized(gone.state), resumed: true, appends: true })
      assert.include(again.message ?? '', disavowed('notrecode:pins'))
      assert.isNull(plan({ documents: [cards], stored: again.state, resumed: true, appends: true }).message)
    })

    it('a changed document withdrawn after a summary gets its line', () => {
      const stored = opened([cards]).state
      const changed = plan({ documents: [edited], stored, resumed: true, appends: true })
      const gone = plan({ documents: [], stored: summarized(changed.state), resumed: true, appends: true })
      assert.include(gone.message ?? '', disavowed('notrecode:cards'))
    })

    it('a withdrawn document that comes back after a summary is sent in full', () => {
      const stored = opened([cards, pins]).state
      const gone = plan({ documents: [cards], stored, resumed: true, appends: true })
      const back = plan({ documents: [cards, pins], stored: summarized(gone.state), resumed: true, appends: true })
      assert.include(back.message ?? '', 'Read page 7.')
      assert.notInclude(back.message ?? '', 'Draw a card.')
    })

    it('a failed summary changes nothing', () => {
      const gone = plan({ documents: [cards], stored: opened([cards, pins]).state, resumed: true, appends: true })
      assert.isNull(summarized(gone.state, true))
    })

    it('two summaries in one turn write once: the second finds nothing to empty', () => {
      const changed = plan({ documents: [edited], stored: opened([cards]).state, resumed: true, appends: true })
      const once = summarized(changed.state)
      assert.isNull(summarized(once))
    })

    it('the emptied record is what a later marker of the turn keeps, after an account change', () => {
      const changed = plan({ documents: [edited], stored: opened([cards]).state, resumed: true, appends: true })
      const emptied = summarized(changed.state)
      assert.deepStrictEqual(SessionKept.keptInstructions({ kept: null, session: 'session-1', state: emptied }), emptied)
    })
  })

  it('no document changes nothing: no launch text, no message, no marker', () => {
    assert.deepStrictEqual(plan({ documents: [], stored: null, resumed: false, appends: true }), { system: null, message: null, state: null, changed: false })
  })
})

describe('reading them for a turn', () => {
  it.effect('a turn gets what plugins add, and the server looks for none of the files the CLI reads itself', () =>
    Effect.gen(function* () {
      const real = yield* FileSystem.FileSystem
      const cwd = yield* real.makeTempDirectoryScoped({ prefix: 'contributed-' })
      yield* real.writeFileString(`${cwd}/AGENTS.md`, 'The CLI reads this one.')
      const calls: Array<string> = []
      const noted = <A>(name: string, effect: A) => {
        calls.push(name)
        return effect
      }
      // Every call discovery makes to find and read an instruction file.
      const counted: FileSystem.FileSystem = {
        ...real,
        exists: path => noted('exists', real.exists(path)),
        stat: path => noted('stat', real.stat(path)),
        realPath: path => noted('realPath', real.realPath(path)),
        readDirectory: (path, options) => noted('readDirectory', real.readDirectory(path, options)),
        readFileString: (path, encoding) => noted('readFileString', real.readFileString(path, encoding)),
      }
      const cardsPlugin = definePlugin({
        id: 'cards',
        version: '0.0.0',
        setup: Effect.succeed([
          contribute(instructionsResolve).finalize({
            name: 'cards',
            map: output =>
              Effect.succeed({
                ...output,
                documents: [...output.documents, { ...cards, scope: 'global' as const, reason: { _tag: 'Contributed' as const, plugin: 'cards' } }],
              }),
          }),
        ]),
      })
      const kernel = yield* makeKernel([instructionsPlugin({ home: '/nonexistent-home', globalRoots: [] }), cardsPlugin]).pipe(
        Effect.provideService(FileSystem.FileSystem, counted),
      )
      calls.length = 0
      const as = { participant: { id: 'agent:claude-code', kind: 'agent' as const }, scope: {}, correlationId: 'turn' }
      const documents = yield* ContributedInstructions.read({ threadId: 'thread-1', cwd, as, reachesTools: true }).pipe(Effect.provideService(Kernel, kernel))
      assert.deepStrictEqual(
        documents?.map(document => document.path),
        ['notrecode:cards'],
      )
      assert.deepStrictEqual(calls, [])

      const whole = yield* kernel.invoke(instructionsResolve, { cwd })
      assert.deepStrictEqual(
        whole.documents.map(document => document.path.split('/').at(-1)),
        ['AGENTS.md', 'notrecode:cards'],
      )
      assert.isAbove(calls.length, 0, 'the counter sees the file calls of a whole read')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

describe('which documents a CLI session is handed', () => {
  const contributed = { scope: 'global' as const, reason: { _tag: 'Contributed' as const, plugin: 'fixture' } }
  const fixture = definePlugin({
    id: 'fixture',
    version: '1.0.0',
    operations: [instructionsResolve],
    setup: Effect.succeed([
      contribute(instructionsResolve).impl({
        name: 'fixture',
        run: input =>
          Effect.succeed({
            workspaceRoot: input.cwd,
            documents: [
              { ...cards, ...contributed },
              { ...pins, ...contributed, tools: ['pins.read'] },
            ],
          }),
      }),
    ]),
  })
  const pathsRead = (reachesTools: boolean) =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([fixture])
      const as = { participant: { id: 'agent:claude-code', kind: 'agent' as const }, scope: {}, correlationId: 'read' }
      const documents = yield* ContributedInstructions.read({ threadId: 't1', cwd: '/w', as, reachesTools }).pipe(Effect.provideService(Kernel, kernel))

      return documents?.map(document => document.path)
    }).pipe(Effect.scoped)

  it.effect('a text that asks for a tool reaches only a session that can call notrecode’s operations', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* pathsRead(true), ['notrecode:cards', 'notrecode:pins'])
      assert.deepStrictEqual(yield* pathsRead(false), ['notrecode:cards'], 'a worker’s CLI has no gateway')
    }),
  )
})

describe('the way each CLI takes text beside its own system prompt', () => {
  const args = (protocol: typeof piProtocol) =>
    protocol.args({ prompt: 'hello', sessionId: null, fullAccess: false, instructions: 'CONTRIBUTED "text"', model: null }).join('\n')

  it('Claude Code and pi append it to the system prompt, and Codex reads it as developer instructions', () => {
    assert.include(args(claudeCodeProtocol), '--append-system-prompt\nCONTRIBUTED "text"')
    assert.include(args(piProtocol), '--append-system-prompt\nCONTRIBUTED "text"')
    assert.match(args(codexProtocol), /developer_instructions=.*CONTRIBUTED/u)
  })

  it('a protocol says it appends exactly when its launch carries the text', () => {
    for (const protocol of [claudeCodeProtocol, codexProtocol, piProtocol, opencodeProtocol, copilotProtocol, vibeProtocol])
      assert.strictEqual(protocol.appendsInstructions === true, args(protocol).includes('CONTRIBUTED'), protocol.id)
  })
})
