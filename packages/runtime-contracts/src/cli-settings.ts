import { Effect, FileSystem, Option, Path, type PlatformError, Schema } from 'effect'
import { StatusLineSetting, TerminalTitleSetting } from './status-line.ts'

/**
 * `cli.aliases`: the letters a person may type instead of a command word (`{"s": "inbox"}` makes `notre s` spell
 * `notre inbox`). A key is written as the letter, or as the group it answers inside and that letter (`{"threads.n":
 * "threads new"}` works at `notre t n`, while `notre n` stays whatever `n` means at the root); a value is the command path it
 * spells, or the operation id it runs (`{"i": "inbox.list"}`, which is what settles a letter two plugins claimed). A
 * `null` value asks to remove a letter, and is refused with the guidance that an alias is repointed, never removed: the
 * letter a command was declared with belongs to that command.
 *
 * Keys are taken as written, because the alias table this table is laid over owns the rule (one lower-case letter, or a
 * group and one) and refuses each key it cannot apply in the words of the fix. Decoding a key's shape here would give the
 * same table two different rules: every command decodes this section at boot, so one typo in a key would stop a person's
 * `notre` from running at all instead of being said out loud with the spelling that would work.
 */
const CliAliases = Schema.Record(Schema.String, Schema.NullOr(Schema.String))

/**
 * `<home>/config.json`'s `cli` section: what a terminal `notre` is, and how it reaches the shared server of this
 * installation. Kept in `@notrecode/runtime-contracts` so an entry point can read it without importing `@notrecode/runtime`
 * (which costs 400 ms of boot before the first prompt).
 */
export const CliFileSettings = Schema.Struct({
  /** What bare `notre` opens on a terminal: the line REPL (default) or the full-screen TUI. `notre repl` and `notre tui` open either. */
  defaultInterface: Schema.optionalKey(Schema.Literals(['repl', 'tui'])),
  /**
   * What words after `notre` mean when they name no command. `explicit` (default) refuses them as an unknown command, with the
   * forms that do start a turn (`notre -p "<prompt>"`, `notre chat "<prompt>"`, `notre repl`); `chat` keeps the older behaviour,
   * where `notre "<prompt>"` opens the REPL with the prompt as its first message. A bare `notre` with no words opens the
   * REPL/TUI whatever this says. Read before the command is parsed, so the refusal costs no boot.
   */
  barePrompt: Schema.optionalKey(Schema.Literals(['explicit', 'chat'])),
  /**
   * Whether `notre` and `notre tui` attach to this installation's shared server. `auto` (default) starts one on demand,
   * `attach` joins one that already runs without ever starting it, `off` stays in-process. `NOTRECODE_SHARED_SERVER` wins.
   */
  sharedServer: Schema.optionalKey(Schema.Literals(['off', 'attach', 'auto'])),
  /**
   * Whether a running `notre serve` takes terminals of its own project: it then records that project and serves terminal
   * sessions, each with its own shell variables. Off by default, and no terminal joins it by itself yet.
   */
  terminalsJoinServer: Schema.optionalKey(Schema.Boolean),
  /** Minutes without a terminal or a loaded project after which the shared server exits. Default 5. */
  sharedServerIdleMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1440 }))),
  /** Minutes a project's runtime stays loaded in the shared server after its last connection. Default 10. */
  sharedServerProjectIdleMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1440 }))),
  /** Project runtimes one shared server hosts at once; past it the client runs in-process. Default 16. */
  sharedServerMaxProjects: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 256 }))),
  /**
   * Whether a one-shot read (`notre threads list`, any generated query) asks this installation's running shared server
   * instead of booting a runtime of its own; with none running, a read that is the same from any folder asks `notre serve`. On by default (owner, 2026-12-06); `false` keeps every read in-process. It
   * never starts a server, and any failure to reach one runs the read in-process; mutations, `--safe` and a profile
   * switch always run in-process. `notre doctor` names which path served the last read.
   */
  queriesViaDaemon: Schema.optionalKey(Schema.Boolean),
  /**
   * The letters typed in place of a command word: `{"s": "inbox"}` makes `notre s` run `notre inbox`, and
   * `{"threads.l": "threads list"}` reaches a verb inside a group. The value is a command path or an operation id
   * (`{"i": "inbox.list"}`, which settles a letter two plugins claimed). Read before any runtime boots (the parser,
   * `--help`, completion and the unknown-command guard read the words it spells out), so `notre guide commands` lists the
   * effective table. A key that is not one letter, or that does not fit the command it names, is refused with the spelling
   * that would work instead: a letter is never silently taken over, and a wrong key never costs the table its other
   * letters.
   */
  aliases: Schema.optionalKey(CliAliases),
})
export type CliFileSettings = typeof CliFileSettings.Type

/** One end of the `menu` approval (`Yes` or `No`): its words and the key that presses it besides its digit. */
const TuiLookAnswer = Schema.Struct({
  label: Schema.String,
  /** A letter that presses the row besides its digit, such as `y`; `esc` makes Esc press it. */
  key: Schema.optionalKey(Schema.String),
})

/** The welcome block's words, when `welcome` is an object. */
const TuiLookWelcome = Schema.Struct({
  /** What the title row starts with. Default `✻ `. */
  mark: Schema.optionalKey(Schema.String),
  /** The title. Default `NOTREcode`. */
  title: Schema.optionalKey(Schema.String),
  /** Whether a row names the agent and model. Default on. */
  model: Schema.optionalKey(Schema.Boolean),
})

/**
 * `tui.look`: how `notre tui` draws, as data a pack or a person sets, never a hard-wired brand. Every field is optional and
 * an unset field keeps the default panes look, so `{}` draws what `notre tui` always drew.
 */
export const TuiLook = Schema.Struct({
  /** `panes` (default): each region in its own box. `column`: no boxes, the transcript as one column and the composer between two rules. */
  frame: Schema.optionalKey(Schema.Literals(['panes', 'column'])),
  /** The pane `notre tui` opens on: `auto` (default) follows the width, `transcript` starts with the thread alone (`ctrl+b` still shows the list). */
  startPane: Schema.optionalKey(Schema.Literals(['auto', 'transcript'])),
  /** What the composer's rows start with in the `column` frame, such as `❯ `. Default `> `. */
  prompt: Schema.optionalKey(Schema.String),
  /** `labels` (default): a speaker's name above what it said. `marks`: the person's message after the prompt, the agent's answer after `answerMark`. */
  speakers: Schema.optionalKey(Schema.Literals(['labels', 'marks'])),
  /** What an answer starts with in the `marks` speakers, such as `• `. Default `● `. */
  answerMark: Schema.optionalKey(Schema.String),
  /**
   * `calls` (default): `▸ tool input ✓` per call. `verbs`: finished calls of a turn folded into one `Ran 2 shell commands`
   * line, a running or waiting call as `● Tool(argument)`, or as `● Running argument` when the tool has a `running` word.
   */
  toolRows: Schema.optionalKey(Schema.Literals(['calls', 'verbs'])),
  /** In the `verbs` tool rows, what a running or waiting call starts with. Default `● `. */
  toolMark: Schema.optionalKey(Schema.String),
  /** In the `verbs` tool rows, what the folded summary of finished calls starts with. Default a space. */
  foldMark: Schema.optionalKey(Schema.String),
  /** `keys` (default): `[a] approve  [r] reject`. `menu`: the request in a panel with a numbered menu (`1. Yes`, `2. No`) that ↑↓ and Enter or the digit answer. */
  approval: Schema.optionalKey(Schema.Literals(['keys', 'menu'])),
  /**
   * The `menu` approval's rows above its answers, top first, each a blank row apart; `{title}`, `{request}`, `{reason}` and
   * `{description}` fill in, and a row whose fields are all empty is left out. Unset draws the tool's title and the request
   * between dashed rules.
   */
  approvalLines: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The `menu` approval's first answer, which approves the call. Default `Yes`. */
  approvalYes: Schema.optionalKey(TuiLookAnswer),
  /** The `menu` approval's last answer, which rejects the call. Default `No`. */
  approvalNo: Schema.optionalKey(TuiLookAnswer),
  /**
   * `bar` (default): the status line as a filled bar of chips. `footer`: dim text under the composer, the mode and the
   * hint joined by ` · `. `lines`: two dim rows under the composer, the status line items' values joined by ` · `, then
   * the hint.
   */
  status: Schema.optionalKey(Schema.Literals(['bar', 'footer', 'lines'])),
  /** The footer's words for an approval mode, by mode id (`{"ask": "⏸ manual mode on"}`); a mode with no entry shows its id. */
  modeLabels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** What the footer says after the mode, such as `? for shortcuts`; unset draws the keys of what the person is doing. */
  hint: Schema.optionalKey(Schema.String),
  /**
   * `overlay` (default): pickers, command lists and results open in a box over the screen. `bottom`: the slash list,
   * the item pickers, `/copy` and `/feedback` draw as borderless rows in the bottom pane, as the Codex CLI draws them.
   */
  overlay: Schema.optionalKey(Schema.Literals(['overlay', 'bottom'])),
  /** The hint under a bottom-pane picker. Default `enter select · esc back`. */
  pickerHint: Schema.optionalKey(Schema.String),
  /** The hint under the `/copy` picker. Default `↑/↓/j/k select · g/G ends · enter copy · esc close`. */
  copyHint: Schema.optionalKey(Schema.String),
  /** The sentence under the `/tui` mode picker, such as `Restart to apply. Launch overrides still apply.` */
  modeNote: Schema.optionalKey(Schema.String),
  /**
   * Marks for a local command's answer drawn in the transcript instead of the status notice and the error banner: `info`
   * before an answer (`• `) and `error` before a failure (`■ `). Unset keeps the notice and the banner.
   */
  notes: Schema.optionalKey(Schema.Struct({ info: Schema.String, error: Schema.String })),
  /** On the second footer row, the agents key while the composer is empty, such as `← for agents`. */
  agentsHint: Schema.optionalKey(Schema.String),
  /**
   * On the right of the second footer row while open health warnings exist: `{count}` is their number and `{s}` is `s`
   * unless there is one, such as `⚠ {count} warning{s} · f2 to view`. Unset draws none.
   */
  warningsHint: Schema.optionalKey(Schema.String),
  /**
   * A welcome block at the top of the transcript: `true` draws `✻ NOTREcode`, the agent and model, and the folder; an
   * object sets the mark and title and whether the model line shows. Off by default.
   */
  welcome: Schema.optionalKey(Schema.Union([Schema.Boolean, TuiLookWelcome])),
  /**
   * The words a tool is drawn with, by tool id: `name` in `● Bash(touch a)` and the approval panel's title (`Bash command`
   * from `title`), `verb`, `noun` and `nouns` in the folded summary (`Ran 2 shell commands`), and `running` for a call still
   * running or waiting (`● Running touch a` instead of `● Bash(touch a)`). A tool with no entry keeps its id and is
   * summarized as `Called 2 tools`.
   */
  tools: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        name: Schema.optionalKey(Schema.String),
        title: Schema.optionalKey(Schema.String),
        verb: Schema.optionalKey(Schema.String),
        noun: Schema.optionalKey(Schema.String),
        nouns: Schema.optionalKey(Schema.String),
        /** What a running or waiting call's command line starts with under its description, such as `$ ` (`⎿  $ touch a`). */
        prefix: Schema.optionalKey(Schema.String),
        running: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  /**
   * Keys bound to an operation, by key id (`shift+tab`): `input` is sent as given, with `"{thread}"` replaced by the open
   * thread's id. A bound key wins over the built-in one; after the call the footer reads its facts again.
   */
  keys: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Struct({ operation: Schema.String, input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)) })),
  ),
  /** What an empty composer shows in the `column` frame, such as `Try "fix lint errors"`; unset shows nothing. */
  placeholder: Schema.optionalKey(Schema.String),
  /** The reasoning effort right-aligned above the composer (`◐ medium · /effort`) in the `column` frame. Off by default. */
  effortRow: Schema.optionalKey(Schema.Boolean),
  /**
   * After a finished turn with `marks`, one faint line `✻ <verb> for 3s · done 11:54`, its verb picked from this list by
   * the turn; unset or empty keeps the model receipt line instead.
   */
  turnVerbs: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The finished turn's line as a template: `{verb}`, `{duration}` (`3s`, `2m 5s`), `{time}` (`11:54`) and `{time12}`
   * (`11:54 AM`) fill in. Default `✻ {verb} for {duration} · done {time}`.
   */
  turnLine: Schema.optionalKey(Schema.String),
  /**
   * How `{duration}` reads: `rounded` (default) never says less than `1s` and drops the seconds past an hour (`1h 2m`);
   * `exact` says `<1s` under a second and keeps them (`1h 0m 5s`).
   */
  durations: Schema.optionalKey(Schema.Literals(['rounded', 'exact'])),
  /**
   * After an approval is answered, one line in the transcript above its call saying what was decided, by answer: `once`
   * (Yes), `thread` (a row that remembers the tool), `prefix` (a row that remembers the command's start) and `rejected`
   * (No). `{command}` is the call's argument, cut at 80
   * columns, and `{tool}` its tool's name; a leading `✔` or `✗` takes the answer's colour and `**words**` read bold.
   * Unset draws no line.
   */
  approvalRecord: Schema.optionalKey(
    Schema.Struct({ once: Schema.String, thread: Schema.String, prefix: Schema.optionalKey(Schema.String), rejected: Schema.String }),
  ),
  /**
   * How `/raw` draws a call whose input names a `command` and whose result holds its `stdout` and `stderr`, as a terminal
   * shows it: `command` before the command (`$ `), the output as it was printed, then `ok` or `failed` (`{code}` is the
   * exit code) followed by `took` when the run's length is known (`{duration}`: `250ms`, `1.25s`, `2m 05s`). A look that
   * sets it also keeps the approval record and the turn line in `/raw`. Unset draws the tool's name, its input and its
   * result as JSON.
   */
  rawCommands: Schema.optionalKey(Schema.Struct({ command: Schema.String, ok: Schema.String, failed: Schema.String, took: Schema.String })),
  /**
   * The approval menu's rows between `Yes` and `No`: `remember: "thread"` also lets the same tool run unasked in this
   * thread, `remember: "prefix"` lets a command that starts with this call's command run unasked there (the row is left
   * out for a call with no one-line command), `mode` approves and then switches the thread to that approval mode (`approvals.setMode`, whose refusal shows as
   * a notice). `{tool}` in a label is the tool's name and `{prefix}` the call's command.
   */
  approvalRows: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        label: Schema.String,
        remember: Schema.optionalKey(Schema.Literals(['thread', 'prefix'])),
        mode: Schema.optionalKey(Schema.String),
        /** A letter that presses the row besides its digit, such as `p`. */
        key: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  /** The words under the approval menu, such as `esc to cancel`; unset draws the menu's keys. */
  approvalHint: Schema.optionalKey(Schema.String),
  /**
   * `overlay` (default): `/model` opens the agent and model picker over the screen. `inline`: the models open under the
   * composer as a numbered list with the effort (`←/→`), the default first; `More models` opens the full picker.
   */
  modelPicker: Schema.optionalKey(Schema.Literals(['overlay', 'inline'])),
  /**
   * Colours by theme role (`muted`, `faint`, `accent`, `warn`, `user`…) as `#rrggbb`, and `promptRow` for the
   * background behind the person's messages in the `column` frame; a role with no entry keeps the theme's colour.
   */
  palette: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})
export type TuiLook = typeof TuiLook.Type

/** `<home>/config.json`'s `tui` section, as far as a client reads it before any runtime exists. */
const TuiFileSettings = Schema.Struct({
  /** Whether the full-screen TUI captures the mouse (wheel scroll, clicks). Default on; `--mouse`/`--no-mouse` win. */
  mouse: Schema.optionalKey(Schema.Boolean),
  /**
   * The status items offered hidden (`hiddenByDefault`) the status line draws anyway, by `plugin.id`, as the web bar's
   * menu adds one: `plugin-manager.sharing-mode` is the solo, shared or team chip. Empty, a hidden item costs no read.
   */
  statusItems: Schema.optionalKey(Schema.Array(Schema.String)),
  /** `tui.statusLine`: ordered status line item ids (built-in or plugin), and an optional command whose first line is the line. */
  statusLine: Schema.optionalKey(StatusLineSetting),
  /** `tui.terminalTitle`: ordered terminal title item ids written with OSC 0; unset or empty is off. */
  terminalTitle: Schema.optionalKey(TerminalTitleSetting),
  /** `tui.look`: the frame, marks, tool rows, approval and footer `notre tui` draws (`TuiLook`); unset is the panes look. */
  look: Schema.optionalKey(TuiLook),
  /** `tui.composer.vim`: modal Vim editing in the composer (normal, insert and replace); off by default. */
  composer: Schema.optionalKey(
    Schema.Struct({
      vim: Schema.optionalKey(Schema.Boolean),
    }),
  ),
})

/**
 * `<home>/config.json`'s keymap settings, which the TUI reads for its own surface. Each stays unknown here and is decoded
 * by its own reader (`decodeKeymapPresets`…), so one bad keymap value drops that value, never the whole file.
 */
const WebKeymapFileSettings = Schema.Struct({
  keymapPresets: Schema.optionalKey(Schema.Unknown),
  keymapActive: Schema.optionalKey(Schema.Unknown),
  keymapBindings: Schema.optionalKey(Schema.Unknown),
})

/** The sections of `<home>/config.json` an entry point reads without booting: the one Schema every fast reader shares. */
const FileSettings = Schema.Struct({
  cli: Schema.optionalKey(CliFileSettings),
  tui: Schema.optionalKey(TuiFileSettings),
  web: Schema.optionalKey(WebKeymapFileSettings),
})
type FileSettings = typeof FileSettings.Type

const decodeFileSettings = Schema.decodeUnknownOption(Schema.fromJsonString(FileSettings))

/**
 * The installation home every pre-boot reader resolves: the `--home` flag, else `NOTRECODE_HOME`, else `$HOME/.notrecode`,
 * always absolute. `undefined` only when none of the three is set.
 */
export const installationHomeOf = (options: {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly path: Path.Path
  readonly home?: string | undefined
}): string | undefined => {
  const explicit = [options.home, options.env['NOTRECODE_HOME']].find(value => value !== undefined && value !== '')
  if (explicit !== undefined) return options.path.resolve(explicit)
  const userHome = options.env['HOME']
  return userHome === undefined || userHome === '' ? undefined : options.path.join(userHome, '.notrecode')
}

/** What a fast read found: the settings (empty when absent or malformed), and the file when it did not decode. */
export interface FileSettingsRead {
  readonly settings: FileSettings
  /** The path of a config file that exists and does not decode, so a caller may say so once; the defaults apply. */
  readonly malformed: string | undefined
}

/**
 * `<home>/config.json`'s `cli` and `tui` sections, read without importing the runtime. A missing file is the defaults; a
 * malformed one is the defaults plus `malformed`; a file that cannot be read for another reason fails, so a caller that
 * must not guess (the shared-server mode) can say why.
 */
export const readFileSettings = Effect.fn('file settings read')(function* (options: {
  readonly home: string | undefined
}): Effect.fn.Return<FileSettingsRead, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  if (options.home === undefined) return { settings: {}, malformed: undefined }
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(options.home, 'config.json')
  const text = yield* fs.readFileString(file).pipe(
    Effect.catchIf(
      error => error.reason._tag === 'NotFound',
      () => Effect.succeed(undefined),
    ),
  )

  if (text === undefined) return { settings: {}, malformed: undefined }
  return Option.match(decodeFileSettings(text), {
    onNone: (): FileSettingsRead => ({ settings: {}, malformed: file }),
    onSome: (settings): FileSettingsRead => ({ settings, malformed: undefined }),
  })
})

/**
 * Where the last one-shot query ran, and why: `daemon` (the shared server answered), `serve` (this home's `notre serve` did,
 * for a read that declares `cli.server.orHere`), or in-process because the setting
 * is off, another boot was asked for (`--safe`, a profile, an LKG rollback), the shared server is `off`, no daemon of
 * this build was running, or the daemon did not answer and the read fell back.
 */
export const QueryRouteReason = Schema.Literals(['daemon', 'serve', 'setting-off', 'other-boot', 'shared-server-off', 'no-daemon', 'fallback'])
export type QueryRouteReason = typeof QueryRouteReason.Type

/** `<home>/servers/last-query.json`: written by the CLI after each one-shot query, read by `notre doctor`. */
export const LastQueryRoute = Schema.Struct({ operation: Schema.String, route: QueryRouteReason, at: Schema.Number })
export type LastQueryRoute = typeof LastQueryRoute.Type

/** The record's path under the installation home. */
export const lastQueryRouteFile = ['servers', 'last-query.json'] as const
