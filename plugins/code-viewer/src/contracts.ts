import { defineOperation } from '@notrecode/kernel/operation'
import { CodeSource, SourceError, SourceSide } from '@notrecode/workspace/vcs-source-contracts'
import { Schema } from 'effect'

/**
 * The code viewer (research/code-viewer-2026-12-20.md, slice 3): one read-mostly panel that shows a source — a thread's
 * change set, a revision, a range, a pull request or a file at a revision — as a diff or as code, with a filterable file
 * tree and language-server navigation. Opening it and moving inside it are operations, so an agent, the CLI, MCP and
 * the palette drive the same panel instance a person reads; each targets a panel instance id.
 */

const Positive = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

/** One viewer panel instance, as the page named it when it opened. */
export const ViewerPanelId = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(80)).annotate({
  description: 'A viewer panel instance, as `viewer.open` answered it.',
})

/** A place in the viewed source: a file, a side and a line. Every field is optional: absent, the panel keeps its own. */
const PlaceFields = {
  path: Schema.optionalKey(
    Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4_096)).annotate({ description: 'A file, relative to the repository root.' }),
  ),
  side: Schema.optionalKey(SourceSide.annotate({ description: 'Which side of the diff the line is on; default `head`.' })),
  line: Schema.optionalKey(Positive.annotate({ description: '1-based line on `side`.' })),
  col: Schema.optionalKey(Positive.annotate({ description: '1-based column in UTF-16 units.' })),
} as const

/** Where a viewer panel is: its source and the place in it. What its URL holds, so a link reopens the same view. */
export const ViewerLocation = Schema.Struct({
  source: CodeSource,
  ...PlaceFields,
})
export type ViewerLocation = typeof ViewerLocation.Type

/** The panel instance named is not open in any page. */
export class ViewerPanelNotFound extends Schema.TaggedError<ViewerPanelNotFound>()('ViewerPanelNotFound', {
  panel: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** No panel was named and more than one viewer panel is open: the caller picks one. */
export class ViewerPanelAmbiguous extends Schema.TaggedError<ViewerPanelAmbiguous>()('ViewerPanelAmbiguous', {
  panels: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** No page is attached to open a panel in: the answer carries the link a person opens instead. */
export class ViewerNoPage extends Schema.TaggedError<ViewerNoPage>()('ViewerNoPage', {
  /** The page link that opens this view, relative to the server's address. */
  link: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Neither `source` nor a `sourceText` that reads as one was given: the hint spells the short forms. */
export class ViewerSourceInvalid extends Schema.TaggedError<ViewerSourceInvalid>()('ViewerSourceInvalid', {
  text: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The short forms `sourceText` reads (`source-param.ts`), named once for the field and the error hint. */
export const sourceTextForms = 'changeset:<thread>, rev:<revision>, range:<from>..<to>, pr:<number> or file:<revision>:<path>'

/** `viewer.open`'s source as short text (`rev:main`), what `notre viewer open <source>` takes. */
const SourceTextField = Schema.optionalKey(
  Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(4_096)).annotate({
    description: `The source as short text, instead of \`source\`: ${sourceTextForms}, with ;root=<repository> or ;thread=<thread> after it when needed.`,
  }),
)

const Opened = Schema.Struct({
  panel: Schema.String,
  /** A new panel was opened (none was open, or none was named and `newPanel` was set). */
  opened: Schema.Boolean,
  /** The page link that reopens this view, relative to the server's address. */
  link: Schema.String,
})

export const viewerOpen = defineOperation({
  id: 'viewer.open',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    "Shows a source in the code viewer: a thread's changes, a revision, a range, a pull request or a file at a revision (`source`, or `sourceText` such as `rev:main`), optionally at a file, side and line. It targets the viewer panel `panel`; without one it reuses the only open viewer panel, opens one when none is open, and fails listing the panels when several are. With no page attached it fails with the link to open instead. Changes nothing stored. Runs only when the user asked.",
  input: Schema.Struct({
    ...ViewerLocation.fields,
    source: Schema.optionalKey(CodeSource),
    sourceText: SourceTextField,
    panel: Schema.optionalKey(ViewerPanelId),
    newPanel: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Open a new viewer panel even when one is open; default false.' }),
    thread: Schema.optionalKey(
      Schema.Trimmed.check(Schema.isNonEmpty()).annotate({ description: 'The thread whose page opens the panel; default the caller’s.' }),
    ),
  }),
  output: Opened,
  error: Schema.Union([...SourceError.members, ViewerSourceInvalid, ViewerPanelNotFound, ViewerPanelAmbiguous, ViewerNoPage]),
})

const GotoFields = {
  panel: Schema.optionalKey(ViewerPanelId),
  path: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4_096)).annotate({ description: 'A file, relative to the repository root.' }),
  side: PlaceFields.side,
  line: PlaceFields.line,
  col: PlaceFields.col,
} as const

export const viewerGoto = defineOperation({
  id: 'viewer.goto',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    "Moves an open viewer panel to a file, side and line of the source it shows, as following a definition does: the move is pushed on the panel's history, so Back returns. Without `panel` it moves the only open viewer panel. Changes nothing stored. Runs only when the user asked.",
  input: Schema.Struct(GotoFields),
  output: Opened,
  error: Schema.Union([ViewerPanelNotFound, ViewerPanelAmbiguous, ViewerNoPage]),
})

/** What a page or a panel is asked to do. `panel` is null for a request to open a new panel. */
export const ViewerRequest = Schema.Union([
  Schema.TaggedStruct('Open', { panel: Schema.NullOr(Schema.String), location: ViewerLocation }),
  Schema.TaggedStruct('Goto', {
    panel: Schema.String,
    path: Schema.String,
    side: SourceSide,
    line: Schema.NullOr(Positive),
    col: Schema.NullOr(Positive),
  }),
])
export type ViewerRequest = typeof ViewerRequest.Type

export const viewerWatch = defineOperation({
  id: 'viewer.watch',
  kind: 'subscription',
  exposure: ['ui'],
  description:
    'Internal, for the web page: the requests `viewer.open` and `viewer.goto` send to one viewer panel (`panel`), or to the page that opens new ones (`panel` null). The panel counts as open while its subscription lives. Read-only.',
  input: Schema.Struct({
    panel: Schema.NullOr(ViewerPanelId),
    /** Where the panel is now, so `viewer.open` without a panel can reuse it. Null for the page's opener. */
    location: Schema.NullOr(ViewerLocation),
  }),
  output: ViewerRequest,
})

/** The page commands the viewer declares (`page.codeviewer.<name>`): the palette, WebMCP and keys run them. */
export const viewerPageCommandIds = {
  changeSet: 'page.codeviewer.changeset',
  pullRequest: 'page.codeviewer.pullrequest',
  open: 'page.codeviewer.open',
  goto: 'page.codeviewer.goto',
} as const

/** `page.codeviewer.open`'s input: the location to show, in the focused page. */
export const ViewerOpenCommandInput = Schema.Struct({
  ...ViewerLocation.fields,
  source: Schema.optionalKey(CodeSource),
  sourceText: SourceTextField,
})

/** `page.codeviewer.pullrequest`'s input: a pull request of the focused thread's repository, by number. */
export const ViewerPullRequestCommandInput = Schema.Struct({
  number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: 'The pull request number.' }),
})

/** `page.codeviewer.goto`'s input: a place in the focused viewer panel's source. */
export const ViewerGotoCommandInput = Schema.Struct(GotoFields)

/**
 * The viewer's operations. The viewer builder registers them with their implementations and its exposure rows, so no
 * build serves an operation without one.
 */
export const viewerOperations = [viewerOpen, viewerGoto, viewerWatch] as const
