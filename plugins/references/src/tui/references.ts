import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'

/**
 * One saved reference as `references.list` answers it (`plugins/references/src/contracts.ts`): the named directory or
 * clone an agent may read, and where the reference lives.
 */
const Reference = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(['directory', 'git']),
  source: Schema.String,
  ref: Schema.NullOr(Schema.String),
  path: Schema.String,
  description: Schema.NullOr(Schema.String),
  createdAt: Schema.Int,
})

/** `references.list` answers the saved references and the names the thread it was asked about already reads. */
const Listed = Schema.Struct({ references: Schema.Array(Reference), attached: Schema.Array(Schema.String) })

const Removed = Schema.Struct({ removed: Schema.Boolean })

/** What a row's keys read: the reference the row names and the thread this list was read for, or the empty state. */
const RowKey = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('reference'), name: Schema.String, thread: Schema.NullOr(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal('empty') }),
])

const keyOf = (row: ScreenRow) => ScreenSpecs.decode(RowKey, row.data)

/** A saved reference's row key: namespaced, so a reference named `empty` never collides with the empty state's row. */
const rowKeyOf = (name: string): string => `reference:${name}`

/**
 * The saved reference a row names. A saved reference may itself be called `empty` (`ReferenceName` allows it), so the row
 * keys are namespaced and the empty state is a variant of the row data: neither reads as the other.
 */
const referenceOf = (row: ScreenRow) => {
  const key = keyOf(row)
  if (key.kind === 'empty') throw new Error('there is no saved reference yet: save one with `notre references save <name> <dir-or-git-url>`')
  return key
}

const nameOf = (row: ScreenRow): string => referenceOf(row).name

const threadOf = (row: ScreenRow): string => {
  const { thread } = referenceOf(row)
  if (thread === null) throw new Error('no thread is open: open one from the sidebar first, then a attaches the reference to it and d detaches it')
  return thread
}

/** What a reference is and where it lives, on one muted line under its name; a clone also names its origin. */
const detailOf = (reference: Schema.Schema.Type<typeof Reference>) =>
  reference.kind === 'directory'
    ? `folder · ${reference.path}`
    : `git · ${reference.path} · ${reference.source}${reference.ref === null ? '' : ` @ ${reference.ref}`}`

const removedText = (output: Schema.Json): string => {
  const removed = ScreenSpecs.decode(Removed, output)
  return removed.removed ? 'removed: no thread reads it any more' : 'no reference had that name: it was already removed'
}

/**
 * The screen with its own state: the thread the list on screen was read for. `references.list` answers names, never the
 * thread they belong to, and a screen's key reads a row rather than the open thread, so the read records on the screen
 * it was asked in which thread it was asked about — two views listed for different threads therefore never stamp each
 * other's rows. Every open and reload passes the current thread through `load.input`.
 */
const makeReferencesScreen = (): ScreenSpec => {
  let listedFor: string | null = null

  /** One row per saved reference: a filled dot marks the ones the open thread reads, a hollow one the ones it does not. */
  const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> => {
    const listed = ScreenSpecs.decode(Listed, output)
    // Nothing saved: one row names the command that saves the first reference, instead of an empty list whose keys do nothing.
    if (listed.references.length === 0)
      return [
        {
          key: 'empty',
          label: 'No saved reference yet',
          detail: 'notre references save <name> <dir-or-git-url>',
          data: { kind: 'empty' },
        },
      ]
    return listed.references.map(reference => ({
      key: rowKeyOf(reference.name),
      label: `${listed.attached.includes(reference.name) ? '●' : '○'} ${reference.name}`,
      detail: detailOf(reference),
      data: { kind: 'reference', name: reference.name, thread: listedFor },
    }))
  }

  /**
   * The references this installation saved: `/references` lists them and marks the ones the open thread reads, `a`
   * attaches the highlighted one to that thread, `d` detaches it (the saved reference stays) and `x` removes it after a
   * second press. Every key runs an operation the kernel exposes, so the same screen works on a remote connection that
   * offers them, and reloading after a change is what redraws the mark.
   */
  return {
    id: 'references',
    title: 'References',
    slash: 'references',
    load: {
      operation: 'references.list',
      input: context => {
        listedFor = context.thread
        // `threadId` takes a non-empty id: a screen opened with no thread lists every saved reference instead of failing.
        return context.thread === null ? {} : { threadId: context.thread }
      },
    },
    rows,
    actions: [
      {
        key: 'a',
        label: 'Attach',
        operation: 'references.attach',
        input: row => ({ name: nameOf(row), threadId: threadOf(row) }),
        confirm: false,
        after: 'reload',
      },
      {
        key: 'd',
        label: 'Detach',
        operation: 'references.detach',
        input: row => ({ name: nameOf(row), threadId: threadOf(row) }),
        confirm: false,
        after: 'reload',
      },
      {
        key: 'x',
        label: 'Remove',
        operation: 'references.remove',
        input: row => ({ name: nameOf(row), confirm: true }),
        confirm: true,
        after: 'result',
        format: removedText,
      },
    ],
  }
}

export default makeReferencesScreen()
