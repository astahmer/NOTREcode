import { defineOperation } from '@notrecode/kernel/operation'
import { ThreadOrProjectInvalid } from '@notrecode/runtime-contracts/registered-project'
import { FsFailure, PathOutsideWorkspace } from '@notrecode/tools-core/contracts'
import { Schema } from 'effect'
import { EditorId } from './editors.ts'

/**
 * `machine.editors` and `machine.open`: the thread header's Open split button (owner r19 item 3). Detection and launching both
 * happen on the server, because the window opens on the server's screen; the page only says which editor and which
 * thread. Ported from t3code's editor picker and `externalLauncher.ts` (MIT), on NOTREcode's owner-only and
 * workspace-confined rules.
 */

/** An editor this machine does not have (`null`: none was named and none was found): the answer names the ones it does. */
export class EditorNotFound extends Schema.TaggedError<EditorNotFound>()('EditorNotFound', {
  editor: Schema.NullOr(EditorId),
  /** The editors detection did find, in table order. */
  detected: Schema.Array(EditorId),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Opening an editor or a link cannot run: the caller is not this machine's own user, or the program did not start. */
export class OpenRefused extends Schema.TaggedError<OpenRefused>()('OpenRefused', {
  reason: Schema.Literals(['remote-caller', 'not-a-web-address', 'launch-failed']),
  message: Schema.String,
  hint: Schema.String,
}) {}

const FoundEditor = Schema.Struct({ id: EditorId, label: Schema.String })

/** A project instead of a thread: one `notre projects list` prints, resolved on the server; any other folder is refused. */
const ProjectField = Schema.optionalKey(
  Schema.String.annotate({ description: 'A registered project folder, as `notre projects list` prints it, instead of a thread (exactly one of the two).' }),
)

export const hostEditors = defineOperation({
  id: 'machine.editors',
  kind: 'query',
  description:
    "The editors installed on the machine notrecode runs on (VS Code, Cursor, Zed, JetBrains IDEs, Sublime and the platform's file manager), by their command-line tools on PATH and the macOS app bundles; cached for a minute. With the editor the last open used, so the page can label its button. Read-only: it starts nothing.",
  input: Schema.Struct({}),
  output: Schema.Struct({
    editors: Schema.Array(FoundEditor),
    /** The editor the last `machine.open` used (or the configured one), when this machine still has it; null otherwise. */
    preferred: Schema.NullOr(EditorId),
  }),
})

export const hostOpen = defineOperation({
  id: 'machine.open',
  kind: 'mutation',
  description:
    "Opens a thread's workspace folder, or a registered project's folder, in an editor installed on the machine notrecode runs on, optionally on one file and line; with no editor named, the preferred one (the configured editor, else the last one opened), else the first this machine has. The target is the thread's own workspace or the project's folder, resolved server-side; a path is confined to it, never taken from the browser as an absolute path. A window opens on the machine's screen, so only a person on the installation may open it. Runs only when the person asked.",
  input: Schema.Struct({
    thread: Schema.optionalKey(
      Schema.String.annotate({
        description: 'The thread whose workspace folder opens (its JJ workspace, else its project); exactly one of this and `project`.',
      }),
    ),
    project: ProjectField,
    editor: Schema.optionalKey(
      EditorId.annotate({
        description: 'The editor to open it in, one `notre machine editors` lists (vscode, cursor, zed, idea, file-manager…); default: the preferred one.',
      }),
    ),
    path: Schema.optionalKey(Schema.String.annotate({ description: 'A file or folder inside the workspace, relative to its root; defaults to the root.' })),
    line: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0)).annotate({ description: 'The line to put the cursor on, for a file.' })),
  }),
  output: Schema.Struct({
    editor: EditorId,
    /** The absolute path the editor was told to open. */
    target: Schema.String,
  }),
  error: Schema.Union([OpenRefused, EditorNotFound, PathOutsideWorkspace, FsFailure, ThreadOrProjectInvalid]),
})

export const hostOpenUrl = defineOperation({
  id: 'machine.openUrl',
  kind: 'mutation',
  personOnly: {
    step: 'press the link in the web app',
    undo: 'close that browser window',
  },
  description:
    "Opens one http(s) address in the default browser of the machine notrecode runs on, as a link pressed in the installed web app does. Only a person on this installation may run it, or the owner’s own agent in full access (the owner is told): the address opens in the browser the person is signed in with, on the machine's screen. Runs only when that person pressed a link.",
  input: Schema.Struct({
    url: Schema.String.check(Schema.isMaxLength(8_192)).annotate({ description: 'The http or https address to open.' }),
  }),
  output: Schema.Struct({
    /** The address as the browser was given it. */
    url: Schema.String,
  }),
  error: OpenRefused,
})

export const hostWhere = defineOperation({
  id: 'machine.where',
  kind: 'query',
  description:
    "Where a thread, or a registered project, works: the machine notrecode runs on (its name as the OS reports it, null when unknown), the thread's folder (its JJ workspace, else its project) or the project's folder, with the name a person reads it by (\"<project> own workspace\" for a thread's own workspace, else its last segment), and the editor Open in editor would use. What the context column's Where card shows. Read-only: it starts nothing.",
  input: Schema.Struct({
    thread: Schema.optionalKey(Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it; exactly one of this and `project`.' })),
    project: ProjectField,
  }),
  output: Schema.Struct({
    machine: Schema.NullOr(Schema.String),
    /** The absolute folder every file and shell tool of the thread resolves against. */
    folder: Schema.String,
    /** The folder as a person names it: "postplan own workspace" for a thread's own workspace, else its last segment. */
    name: Schema.String,
    /** The label of the editor a bare Open in editor uses; null when this machine has none. */
    editor: Schema.NullOr(Schema.String),
  }),
  error: Schema.Union([PathOutsideWorkspace, FsFailure, ThreadOrProjectInvalid]),
})
