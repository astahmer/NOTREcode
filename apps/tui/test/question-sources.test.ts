import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import { Effect } from 'effect'
import { runCommand } from '../src/app/commands.ts'
import { step } from '../src/app/loop.ts'
import { type Command, type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { scratchHome } from './harness.ts'

/**
 * Two things a declared card must get right. A module that does not load is said out loud: an agent waits on a person,
 * so a silent empty card would leave that person with nothing to answer. And two plugins may declare a card, so one
 * source answering "nothing open" may only clear the card it drew, and every read asks them all.
 */

const boot = (change: Partial<Model> = {}): Model => ({
  ...TuiModel.initial({ width: 100, height: 30, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  selected: 't1',
  ...change,
})

const asked = { id: 'q1', question: 'Which database?', options: [{ label: 'SQLite' }], multiSelect: false, allowCustom: true }

/** The messages a command emits, collected: what the runtime would apply to the model. */
const emitted = (connection: localConnectionType, command: Command) =>
  Effect.gen(function* () {
    const messages: Array<Msg> = []
    yield* runCommand(connection, command, msg => Effect.sync(() => void messages.push(msg)))

    return messages
  })

type localConnectionType = ReturnType<typeof localConnection>

describe('a card whose module does not load', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('says so, instead of answering an empty card the person never sees', () =>
      Effect.gen(function* () {
        const home = yield* scratchHome({})
        const connection = localConnection({ home, project: null, pluginLoad: 'off', capabilities: [] })
        yield* Effect.addFinalizer(() => connection.close)
        // The feature id names nothing this terminal declares, so the read never reaches the connection at all.
        const messages = yield* emitted(connection, { _tag: 'LoadQuestions', thread: 't1', attempts: 1, feature: 'not-a-declared-card' })
        assert.deepStrictEqual(
          messages.map(message => message._tag),
          ['Failed'],
          'the terminal names the failure rather than clearing the card',
        )
        const [failed] = messages
        assert.isTrue(failed?._tag === 'Failed')
        assert.match(failed?._tag === 'Failed' ? failed.message : '', /no plugin declares the not-a-declared-card feature/u)
      }).pipe(Effect.scoped),
    )
  })
})

describe('two choice-card sources', () => {
  it('a source that answers nothing only clears the card it drew', () => {
    const drawn = boot({ question: asked, questionFeature: 'first-card', focus: 'card' })
    const other = step(drawn, { _tag: 'QuestionsLoaded', thread: 't1', question: null, feature: 'second-card' }, [])
    assert.deepStrictEqual(other.model.question, asked, 'the first source’s card still waits on the person')
    assert.strictEqual(other.model.questionFeature, 'first-card')

    const own = step(drawn, { _tag: 'QuestionsLoaded', thread: 't1', question: null, feature: 'first-card' }, [])
    assert.strictEqual(own.model.question, null, 'the source that drew it clears it')
    assert.strictEqual(own.model.questionFeature, null)
    assert.strictEqual(own.model.focus, 'composer', 'and the keys go back to the composer')
  })

  it('any source that reports an ask takes the card', () => {
    const drawn = boot({ question: asked, questionFeature: 'first-card', focus: 'card' })
    const fromSecond = step(drawn, { _tag: 'QuestionsLoaded', thread: 't1', question: { ...asked, id: 'q2' }, feature: 'second-card' }, [])
    assert.strictEqual(fromSecond.model.question?.id, 'q2')
    assert.strictEqual(fromSecond.model.questionFeature, 'second-card')
  })

  it('every follow-up read asks the source that drew the card as well as the declared ones', () => {
    // A card drawn by a source the table no longer offers (`first-card` failed over) still gets its own read, beside the
    // declared `questions` row: a read that only asked the first would lose the other plugin's ask.
    const drawn = boot({ question: asked, questionFeature: 'first-card', focus: 'card' })
    const answered = step(drawn, { _tag: 'QuestionAnswered', thread: 't1' }, [])
    const features = answered.commands.flatMap(command => (command._tag === 'LoadQuestions' ? [command.feature] : []))
    assert.deepStrictEqual(features, ['first-card', 'questions'])
  })
})
