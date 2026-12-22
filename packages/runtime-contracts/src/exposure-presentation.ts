import { Schema } from 'effect'

/**
 * How an exposed tool presents itself on the channels people use: the text rendering of its result (`RenderSpec`, which
 * `render.ts` interprets) and the spelling of its generated `notre` command (`CliNaming`). Only schemas live here, so the
 * exposure SDK that declares them loads no renderer.
 */

/**
 * How a channel shows an exposed operation's result as text: the CLI's generated commands, the TUI and the web palette
 * all read the `render` an exposure entry declares, so a plugin writes its human rendering once, as data.
 *
 * A template is plain text with placeholders:
 *
 * - `{path}` reads a dotted path (`{note.id}`) from the current row, falling back to the enclosing rows and the output;
 *   `{@count}` is the length of the list being rendered, `{@index}` the row's position from 1.
 * - `{path|format|format:arg}` pipes the value through formats: `time` (ISO from epoch milliseconds), `ago` (how long
 *   ago, `5m ago`, `Nov 27` past a week), `until` (how far ahead, `in 3h`, `now` once passed), `day` (a timeline's day heading: `Today`, `Yesterday`, `Dec 12`), `fixed:N`,
 *   `dollars` (micro-dollars), `bytes` (binary units: `1.5 KiB`, `17.5 GiB`), `join[:sep]`, `count[:field]` (array length, or how many have `field` truthy), `json`,
 *   `default:text` (when empty), `yes:text` / `no:text` (when truthy / falsy), `present:text` / `missing:text`,
 *   `unless:value` (empty when equal), `first` / `last` (an array's element), `pick:path` (a field of an object value),
 *   `pad:N` / `padStart:N` (to a width), `head:N` (the first N characters), `brief:N` (the first N characters at a word
 *   boundary, `…` when it cut), `firstLine`, `chomp` (one trailing newline off),
 *   `map:a=x,b=y,*=z` (a value to a word, `*` for the rest), `guard` (prints nothing, but counts for `[[…]]`).
 * - `[[…]]` is optional: it prints only when every placeholder inside it has a value (not null, missing, `''` or `[]`).
 *
 * A line whose template has placeholders and renders to nothing is left out; a literal `''` prints a blank line.
 * Blocks nest up to four levels: `{each}` repeats its lines per element of a list (an object's entries are
 * `{key, value}` rows), optionally filtered (`where`), sorted (`sort`, a dotted path), cut (`take`) and grouped
 * (`group`: a template whose rendered text, changing from one row to the next, prints once as that group's heading—
 * `group: '{at|day}'` over rows already newest first); `{when}` prints its lines only when its template renders to
 * something.
 */

/** One output line, or a status line (stderr in the CLI). */
const LeafLine = Schema.Union([Schema.String, Schema.Struct({ status: Schema.String })])

const Blocks = <Inner extends Schema.Top>(inner: Inner) =>
  Schema.Union([
    LeafLine,
    Schema.Struct({
      /** Dotted path to the list; `''` is the output itself. */
      each: Schema.String,
      lines: Schema.Array(inner),
      /** Printed instead when the list is empty. */
      empty: Schema.optionalKey(Schema.String),
      /** Keeps the rows whose `field` equals the template, rendered in the enclosing row (items of one column). */
      where: Schema.optionalKey(Schema.Struct({ field: Schema.String, equals: Schema.String })),
      /** Dotted path each row is ordered by (text order). */
      sort: Schema.optionalKey(Schema.String),
      /** Only the first rows. */
      take: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
      /**
       * A group's heading template: printed once before each run of rows whose rendered text is the same, which is how a
       * timeline reads by day (`'{at|day}'` over rows already ordered newest first). Rows that render to nothing group
       * with nothing.
       */
      group: Schema.optionalKey(Schema.String),
    }),
    /** Lines printed only when the `when` template renders to something (`{commands|count}` …). */
    Schema.Struct({ when: Schema.String, lines: Schema.Array(inner) }),
  ])

/** Blocks nest four levels: a list of rows that list their children, which list theirs (a diff: files, hunks, lines). */
export const RenderLine = Blocks(Blocks(Blocks(Blocks(LeafLine))))
export type RenderLine = typeof RenderLine.Type

const RenderColumn = Schema.Struct({ label: Schema.String, value: Schema.String })

const TextRender = Schema.TaggedStruct('Text', { lines: Schema.Array(RenderLine) })

/** Rows under aligned column labels: a table in the web palette, padded columns in a terminal. */
const TableRender = Schema.TaggedStruct('Table', {
  /** Dotted path to the rows; omitted is the output itself. */
  rows: Schema.optionalKey(Schema.String),
  columns: Schema.NonEmptyArray(RenderColumn),
  empty: Schema.optionalKey(Schema.String),
  /**
   * Hint lines after the table, rendered against the output (`{@count}` is the row count); an `each` block over the rows
   * adds what a row offers beyond its cells (the commands that answer it).
   */
  after: Schema.optionalKey(Schema.Array(RenderLine)),
})

/** Rendering is another operation's job: it gets `RenderFormatterInput` and answers `RenderFormatterOutput`. */
const FormatterRender = Schema.TaggedStruct('Formatter', { operation: Schema.NonEmptyString })

export const RenderSpec = Schema.Union([TextRender, TableRender, FormatterRender])
export type RenderSpec = typeof RenderSpec.Type

/** A flag's name on the command line, with the other spellings it accepts (`--all`, also `-a`). */
const CliFlagName = Schema.Union([Schema.NonEmptyString, Schema.Struct({ name: Schema.NonEmptyString, aliases: Schema.Array(Schema.NonEmptyString) })])

/**
 * One positional argument: the input field it sets (dotted for a nested one, `to.agent`), and the environment variable
 * read when it is omitted (`NOTRE_THREAD_ID` inside an agent turn). An array field takes every remaining argument
 * (`<file…>`); it comes last. A plugin's `/` command whose declared input already sets a positional skips it, so
 * `/fork 12` fills `atSeq` after the open thread.
 */
const CliPositional = Schema.Union([Schema.NonEmptyString, Schema.Struct({ field: Schema.NonEmptyString, env: Schema.optionalKey(Schema.NonEmptyString) })])

/**
 * What a command's own output decides about its exit code. A query whose result is a verdict (`installation.doctor`
 * answers `worst: fail`) must not exit 0: a script that runs it would pass on a broken installation. `field` is the
 * dotted output field, `fail` the values that mean "did not pass", `hint` the next step when the generic one (each
 * failing entry's own hint) does not fit the output.
 */
export const CliVerdict = Schema.Struct({
  field: Schema.NonEmptyString,
  fail: Schema.NonEmptyArray(Schema.NonEmptyString),
  hint: Schema.optionalKey(Schema.NonEmptyString),
})
export type CliVerdict = typeof CliVerdict.Type

/**
 * One `aliases` entry: an alternative spelling of the whole command path (`['review', 'get']`), or a one-letter
 * shortcut (`'i'`), which is the letter a plugin asks for instead of the one its command's word would derive.
 */
const CliAlias = Schema.Union([Schema.NonEmptyString, Schema.NonEmptyArray(Schema.NonEmptyString)])

/**
 * A local call that the installation's running server must receive, not this process: `{}` always, otherwise only when the
 * input sets every `set` field and each `only` field it sets holds one of the listed values. Data, so the CLI reads it
 * from its generated table without loading a runtime.
 */
export const CliServerRoute = Schema.Struct({
  set: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  only: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
})
export type CliServerRoute = typeof CliServerRoute.Type

/**
 * How the generated `notre` command is spelled, when the operation id is not the name people know: `reviews.get` is
 * `notre review show` (`path`), also reachable as `notre review get` (`aliases` with a path, unlisted in help and
 * completion); `includeRevoked` is `--all` (`flags`, keyed by the dotted input field); `code.diagnostics` takes its files
 * as arguments (`positional`). A one-letter `aliases` entry (`inbox.list` declares `i`) is a shortcut the plugin claims:
 * it spells the group's word when the command is its group's `default` (`notre i` is `notre inbox`), else the command's own
 * word where it sits (`notre notes archive` answers to `a` under `notes`). The CLI resolves a claimed letter against every
 * other claim, so a built-in command always keeps its letter and two plugins claiming one letter both lose it
 * (`packages/runtime-contracts/src/cli-aliases.ts`). Every spelling calls the same operation with the same input;
 * `capabilities` only narrows what the one-shot command boots; `verdict` makes a failing result exit non-zero;
 * `default` makes the bare group run it.
 */
export const CliNaming = Schema.Struct({
  path: Schema.optionalKey(Schema.NonEmptyArray(Schema.NonEmptyString)),
  aliases: Schema.optionalKey(Schema.Array(CliAlias)),
  flags: Schema.optionalKey(Schema.Record(Schema.String, CliFlagName)),
  positional: Schema.optionalKey(Schema.Array(CliPositional)),
  /**
   * The CLI's built-in capabilities the command boots (`[]`: the core profile of threads, runs, inbox, reviews…);
   * omitted boots every one. A one-shot `notre threads list` should not start the agent loop, code intel and the rest.
   */
  capabilities: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** The output field a failing result shows, and the values that fail it: `notre doctor` exits 1 on `worst: fail`. */
  verdict: Schema.optionalKey(CliVerdict),
  /**
   * One of the everyday commands `notre --help` lists: the exposing plugin says so here, where it declares the command,
   * so core holds no list of them. The command's group becomes an everyday entry too (`notre accounts list` → `accounts`);
   * everything else is one name in the help's GROUPS block.
   */
  featured: Schema.optionalKey(Schema.Boolean),
  /**
   * The action a bare group runs: with `inbox.list` marked so, `notre inbox` is `notre inbox list` with its own flags
   * (`--status all`), not the group's help, and `notre inbox --help` still lists every verb below the word. A group's bare
   * form prints its help unless a verb declares itself the default, so the choice is made where the command is declared.
   */
  default: Schema.optionalKey(Schema.Boolean),
  /**
   * Where a local call goes when this home runs `notre serve`: a queue mutation whose pump lives in the installation's
   * server is sent there, since a one-shot boot that forked it would die with the process (`CliServerRoute`).
   */
  server: Schema.optionalKey(CliServerRoute),
})
export type CliNaming = typeof CliNaming.Type
