import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * The saved prompt library: `/prompts` lists what `prompts.save` kept, `/` narrows the list with the plugin's own
 * search (the same matcher the composer used), Enter shows one prompt's body, `s` opens the form that saves a new one and
 * `x` removes one after a second press.
 *
 * Copying is the result view's own key, not a key of this screen: Enter shows the body, and `c` there writes it to the
 * terminal's clipboard (OSC 52), exactly as every other screen's result copies its text. Pasting a prompt into the
 * composer belongs to the composer, so nothing here types into a thread.
 */

/** One prompt as `prompts.list` answers it, newest edit first. */
const Prompt = Schema.Struct({
  id: Schema.String,
  revision: Schema.String,
  title: Schema.String,
  text: Schema.String,
  updatedAt: Schema.Int,
})

const Library = Schema.Struct({ revision: Schema.Int, prompts: Schema.Array(Prompt) })

/** A write's answer: the whole library, so the reload after it draws the rows the kernel stored. */
const Mutation = Schema.Struct({
  kind: Schema.Literals(['applied', 'conflict', 'limit']),
  revision: Schema.Int,
  prompts: Schema.Array(Prompt),
})

const RowKey = Schema.Struct({ id: Schema.String, revision: Schema.String })

const keyOf = (row: ScreenRow) => ScreenSpecs.decode(RowKey, row.data)

/** The same minute-precision stamp the other screens print, in UTC so a frame is the same on every machine. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/**
 * What a row says under its title: how much the body holds and the day it was last written. The day, not the minute: a
 * row is how a prompt is found, and a title plus a full stamp overflows 80 columns.
 */
const detailOf = (prompt: Schema.Schema.Type<typeof Prompt>): string =>
  `${TextKit.plural({ count: prompt.text.length, one: 'character' })} · edited ${moment(prompt.updatedAt).slice(0, 10)}`

/** One row per prompt. A library nobody filled in says which key writes the first one, instead of an empty list. */
const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> => {
  const listed = ScreenSpecs.decode(Library, output)
  if (listed.prompts.length === 0)
    return [
      {
        key: 'empty',
        label: 'No saved prompt yet',
        detail: 'press s to write one, or run `notre tool prompts.save text="…"`',
        section: '',
        data: { id: '', revision: '' },
      },
    ]
  return listed.prompts.map(prompt => ({
    key: prompt.id,
    label: prompt.title,
    detail: detailOf(prompt),
    section: '',
    data: { id: prompt.id, revision: prompt.revision },
  }))
}

/** A row that names no stored prompt: the empty library's row, which has nothing to show or remove. */
const refuseEmpty = (what: string) => {
  throw new Error(`no saved prompt to ${what} yet: press s to write one first`)
}

/**
 * One prompt's body, for the result view Enter opens (and `c` copies there). The read is `prompts.list` searched by the
 * row's own id, so the screen keeps one operation rather than a second read nobody else has; a body that happens to hold
 * those characters in order matches too, and then the view names the titles instead of guessing which one was meant.
 */
const shownText = (output: Schema.Json): string => {
  const listed = ScreenSpecs.decode(Library, output)
  const [first] = listed.prompts
  if (first === undefined) return 'That prompt is gone from the library: leave and reopen /prompts to read it again.'
  if (listed.prompts.length === 1) return first.text
  return [
    `${listed.prompts.length} prompts hold that id's characters in order, so this read cannot say which you picked:`,
    ...listed.prompts.map(prompt => `· ${prompt.title}`),
    'narrow the list with / and open the one you want',
  ].join('\n')
}

/** A removal's answer, in the words a person reads it in: the library the kernel kept, and what made it refuse. */
const removedText = (output: Schema.Json): string => {
  const mutation = ScreenSpecs.decode(Mutation, output)
  if (mutation.kind === 'applied') return `removed · ${mutation.prompts.length} prompt(s) left, no read brings the old body back`
  if (mutation.kind === 'conflict') return 'this prompt changed elsewhere since this panel read it: leave and reopen /prompts, then remove it again'
  return 'the library is full, so nothing was removed: remove one prompt first'
}

/**
 * The saved prompts this installation keeps: `/prompts` lists them, `/` narrows them with the plugin's own search,
 * Enter shows one, `s` saves a new one and `x` removes one after a second press. Every key runs an operation the kernel
 * exposes, so the same screen works on a remote connection that offers them.
 */
const promptsScreen: ScreenSpec = {
  id: 'prompts',
  title: 'Prompts',
  slash: 'prompts',
  load: { operation: 'prompts.list', input: () => ({}) },
  filter: { operation: 'prompts.list', input: query => ({ search: query }), rows },
  rows,
  actions: [
    {
      key: 'return',
      label: 'Show the prompt',
      operation: 'prompts.list',
      input: row => (keyOf(row).id === '' ? refuseEmpty('show') : { search: keyOf(row).id }),
      confirm: false,
      after: 'result',
      format: shownText,
    },
    {
      key: 's',
      label: 'Save a prompt',
      operation: 'prompts.save',
      // An empty title lets the library label the prompt from the body's first line; the form fills in both.
      input: () => ({ text: '', expectedRevision: null }),
      confirm: false,
      after: 'form',
    },
    {
      key: 'x',
      label: 'Remove',
      operation: 'prompts.remove',
      input: row => {
        const key = keyOf(row)
        if (key.id === '') refuseEmpty('remove')
        return { id: key.id, expectedRevision: key.revision, confirm: true }
      },
      confirm: true,
      after: 'result',
      format: removedText,
    },
  ],
}

export default promptsScreen
