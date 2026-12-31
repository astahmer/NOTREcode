import { idempotencyKeyField } from '@notrecode/kernel/idempotency-key'
import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { boardsPanel } from './ui-metadata.ts'

/**
 * Excalidraw whiteboards, ported from `@dshfiles/whiteboard` 0.1.0 (MIT, github.com/astahmer/dshfiles): `src/model.ts`
 * for the scene shape and limits, `src/api.ts` for the verbs, `src/errors.ts` for the recovery messages.
 *
 * Deltas: a board belongs to a project, a thread or both (upstream: one project path); drawing is server-side
 * (`whiteboard.draw` turns shape specs into Excalidraw elements, so a board an agent draws is complete before anyone
 * opens it, where upstream queued Mermaid/skeleton source for the browser editor); `whiteboard.export` renders SVG and
 * PNG on the server.
 */

/** Largest serialized scene (elements, images and background together) one board stores by default. Upstream's limit. */
export const defaultMaxSceneBytes = 900 * 1024
/** Elements one write may carry. */
const elementLimit = 20_000
/** Shapes one `whiteboard.draw` may add. */
const shapeLimit = 500
/** Budget for the text list `whiteboard.read` returns beside the scene. */
export const textsByteLimit = 32 * 1024

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
/** A board drawn together counts the changes of its panel, and an empty one is at 0. */
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Coordinate = Schema.Finite.check(Schema.isBetween({ minimum: -1_000_000, maximum: 1_000_000 }))
const Size = Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 100_000 }))
const Color = Schema.String.check(Schema.isMaxLength(64))

const BoardId = Schema.String.check(Schema.isUUID())
const BoardTitle = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(120))
/** A project or thread id as the scope chain names it. */
const ScopeId = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4096))

/** One Excalidraw element as JSON. The editor's own `restore()` fills missing fields, so the server keeps it opaque. */
const SceneElement = Schema.Record(Schema.String, Schema.Json)
const SceneElements = Schema.Array(SceneElement).check(Schema.isMaxLength(elementLimit))
/** Excalidraw `BinaryFiles`: image data keyed by file id. */
const SceneFiles = Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Json))
/** The persisted part of the editor state: background colour and grid, never selection or scroll. */
const SceneAppState = Schema.Struct({
  viewBackgroundColor: Schema.optionalKey(Color),
  gridSize: Schema.optionalKey(Schema.NullOr(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)))),
})
export const Scene = Schema.Struct({ elements: SceneElements, appState: SceneAppState, files: SceneFiles })
export type Scene = typeof Scene.Type

export const BoardSummary = Schema.Struct({
  id: BoardId,
  title: BoardTitle,
  /** The project the board belongs to, or null for a board only one thread owns. */
  project: Schema.NullOr(ScopeId),
  /** The thread the board belongs to, or null for a project-wide board. */
  thread: Schema.NullOr(ScopeId),
  revision: Revision,
  elementCount: Count,
  createdAt: Count,
  updatedAt: Count,
  deletedAt: Schema.NullOr(Count),
})
export type BoardSummary = typeof BoardSummary.Type

export const Board = Schema.Struct({
  board: BoardSummary,
  scene: Scene,
  /** The text of every live text element, in scene order, so an agent can read a board without parsing elements. */
  texts: Schema.Array(Schema.String),
})
export type Board = typeof Board.Type

/** Where a shape is: a point, or the id of a shape it starts or ends on. */
const Endpoint = Schema.Union([Schema.String.check(Schema.isNonEmpty()), Schema.Struct({ x: Coordinate, y: Coordinate })])

const ShapeStyle = {
  /** Reuse it as an arrow's `from`/`to` in the same call or a later one. Minted when omitted. */
  id: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128))),
  strokeColor: Schema.optionalKey(Color),
  backgroundColor: Schema.optionalKey(Color),
}

export const BoxShape = Schema.Struct({
  kind: Schema.Literals(['rectangle', 'ellipse', 'diamond']),
  /** Omit x and y to place it to the right of the previous shape. */
  x: Schema.optionalKey(Coordinate),
  y: Schema.optionalKey(Coordinate),
  width: Schema.optionalKey(Size),
  height: Schema.optionalKey(Size),
  /** A label centred inside the shape. */
  text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2_000))),
  ...ShapeStyle,
})

const TextShape = Schema.Struct({
  kind: Schema.Literal('text'),
  x: Schema.optionalKey(Coordinate),
  y: Schema.optionalKey(Coordinate),
  text: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2_000)),
  fontSize: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 8, maximum: 200 }))),
  ...ShapeStyle,
})

const ConnectorShape = Schema.Struct({
  kind: Schema.Literals(['arrow', 'line']),
  from: Endpoint,
  to: Endpoint,
  /** A label on the connector's midpoint. */
  text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2_000))),
  ...ShapeStyle,
})

export const Shape = Schema.Union([BoxShape, TextShape, ConnectorShape])
export type Shape = typeof Shape.Type

const boardHint = 'list the boards with `notre whiteboard list` (or the whiteboard_list tool) and pick an existing id'

class BoardNotFound extends Schema.TaggedError<BoardNotFound>()('BoardNotFound', { message: Schema.String, hint: Schema.String }) {}
export class BoardDeleted extends Schema.TaggedError<BoardDeleted>()('BoardDeleted', { message: Schema.String, hint: Schema.String }) {}
export class StaleBoardRevision extends Schema.TaggedError<StaleBoardRevision>()('StaleBoardRevision', {
  currentRevision: Revision,
  message: Schema.String,
  hint: Schema.String,
}) {}
export class BoardInputInvalid extends Schema.TaggedError<BoardInputInvalid>()('BoardInputInvalid', { message: Schema.String, hint: Schema.String }) {}
export class BoardStorageFailure extends Schema.TaggedError<BoardStorageFailure>()('BoardStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}
export class BoardExportUnavailable extends Schema.TaggedError<BoardExportUnavailable>()('BoardExportUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const boardNotFound = () => new BoardNotFound({ message: 'this whiteboard does not exist', hint: boardHint })

/** Why the shapes of a call cannot be drawn or changed, with what to do instead. */
export const shapeRefused = (failure: { readonly _tag: 'UnknownEndpoint' | 'DuplicateId' | 'UnknownShape'; readonly id: string }) =>
  new BoardInputInvalid(
    failure._tag === 'UnknownEndpoint'
      ? {
          message: `no shape with id ${failure.id} is on the board or earlier in this call`,
          hint: 'give the target shape an `id` (or read the board for existing ids), or pass a point {x, y}',
        }
      : failure._tag === 'DuplicateId'
        ? { message: `a shape with id ${failure.id} is already on the board, or was removed from it`, hint: 'pick another id, or omit it to have one minted' }
        : { message: `no shape with id ${failure.id} is on the board`, hint: 'read the board for the ids of its shapes, then retry' },
  )

const ReadError = Schema.Union([BoardNotFound, BoardStorageFailure])
const WriteError = Schema.Union([BoardNotFound, BoardDeleted, StaleBoardRevision, BoardInputInvalid, BoardStorageFailure])

const writeNote = 'Runs only when the person asked for this whiteboard change.'

export const whiteboardList = defineOperation({
  id: 'whiteboard.list',
  kind: 'query',
  exposure: ['default'],
  description:
    "List whiteboards, newest edit first: id, title, project, thread, revision and live element count. `project` and `thread` filter; with neither, a caller inside a thread or project sees that thread's boards and its project's boards, and anyone else sees every board. `includeDeleted` adds boards in Recently deleted. Read-only.",
  input: Schema.Struct({
    project: Schema.optionalKey(ScopeId),
    thread: Schema.optionalKey(ScopeId),
    includeDeleted: Schema.optionalKey(Schema.Boolean),
  }),
  output: Schema.Struct({ boards: Schema.Array(BoardSummary) }),
  error: BoardStorageFailure,
})

export const whiteboardRead = defineOperation({
  id: 'whiteboard.read',
  kind: 'query',
  exposure: ['default'],
  description: 'Read one whiteboard: its summary, the Excalidraw scene (elements, appState, files) as JSON, and the text of every text element. Read-only.',
  input: Schema.Struct({ boardId: BoardId }),
  output: Board,
  error: ReadError,
})

export const whiteboardCreate = defineOperation({
  id: 'whiteboard.create',
  kind: 'mutation',
  exposure: ['default'],
  description: `Create a whiteboard. It belongs to \`thread\` and/or \`project\`; omitted, both come from the caller's thread and project. \`shapes\` draws the first shapes (see whiteboard.draw); \`elements\` starts from full Excalidraw element JSON instead. ${writeNote}`,
  input: Schema.Struct({
    title: BoardTitle,
    project: Schema.optionalKey(ScopeId),
    thread: Schema.optionalKey(ScopeId),
    elements: Schema.optionalKey(SceneElements),
    shapes: Schema.optionalKey(Schema.Array(Shape).check(Schema.isMaxLength(shapeLimit))),
  }),
  output: BoardSummary,
  error: Schema.Union([BoardInputInvalid, BoardStorageFailure]),
})

export const whiteboardUpdate = defineOperation({
  id: 'whiteboard.update',
  kind: 'mutation',
  exposure: ['default'],
  description: `Rename a whiteboard or change its shapes. \`elements\` changes the shapes it names by id, whole, and adds the others; \`remove\` marks the shapes it names as removed; every other shape stays as it is. \`appState\` sets the background and the grid, \`files\` adds pictures. Needs the \`expectedRevision\` from whiteboard.read or the previous write: when a shape it changes or removes was changed since (on a board nobody opened to draw together: when the board changed at all), the whole call is refused (StaleBoardRevision with the current revision, naming those shapes) rather than overwriting newer edits. The scene, images included, must stay under the size limit (900 KiB by default). ${writeNote}`,
  input: Schema.Struct({
    boardId: BoardId,
    expectedRevision: Revision,
    title: Schema.optionalKey(BoardTitle),
    elements: Schema.optionalKey(SceneElements),
    remove: Schema.optionalKey(Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(elementLimit))),
    appState: Schema.optionalKey(SceneAppState),
    files: Schema.optionalKey(SceneFiles),
  }),
  output: BoardSummary,
  error: WriteError,
})

export const drawRetentionMs = 30 * 86_400_000
export const DrawResult = Schema.Struct({ board: BoardSummary, ids: Schema.Array(Schema.String) })

export const whiteboardDraw = defineOperation({
  id: 'whiteboard.draw',
  kind: 'mutation',
  exposure: ['default'],
  description: `Add shapes to a whiteboard without writing Excalidraw JSON: boxes (\`rectangle\`, \`ellipse\`, \`diamond\` with an optional centred \`text\` label), \`text\`, and connectors (\`arrow\`, \`line\`) whose \`from\`/\`to\` is a point {x,y} or the id of a shape (one from this call or already on the board); a connector bound to a shape follows it when the shape is moved. Boxes without x/y line up left to right below the existing drawing. Pass \`expectedRevision\` to refuse the change when the board moved on. Use a fresh idempotencyKey per draw on this board. Reuse it within 30 days after a lost answer to get the original result. Without a key, a repeat draws again. Returns the summary and the ids of the shapes added. ${writeNote}`,
  input: Schema.Struct({
    boardId: BoardId,
    expectedRevision: Schema.optionalKey(Revision),
    idempotencyKey: idempotencyKeyField,
    shapes: Schema.Array(Shape).check(Schema.isNonEmpty(), Schema.isMaxLength(shapeLimit)),
  }),
  output: DrawResult,
  error: WriteError,
})

const ExportFormat = Schema.Literals(['svg', 'png'])

export const whiteboardExport = defineOperation({
  id: 'whiteboard.export',
  kind: 'query',
  exposure: ['default'],
  description:
    'Render a whiteboard as an image: `svg` returns the SVG text, `png` returns base64 PNG data (`scale` 1–4, default 2). Shapes are drawn with clean strokes rather than the hand-drawn look. Read-only.',
  input: Schema.Struct({
    boardId: BoardId,
    format: ExportFormat,
    scale: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 4 }))),
  }),
  output: Schema.Struct({
    format: ExportFormat,
    mimeType: Schema.Literals(['image/svg+xml', 'image/png']),
    /** SVG text, or base64 PNG bytes. */
    data: Schema.String,
    width: Count,
    height: Count,
  }),
  error: Schema.Union([BoardNotFound, BoardStorageFailure, BoardExportUnavailable]),
})

export const whiteboardRemove = defineOperation({
  id: 'whiteboard.remove',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Move a whiteboard to Recently deleted. Requires \`confirm: true\`. The scene is kept: whiteboard.restore brings it back and whiteboard.list with includeDeleted shows it. ${writeNote}`,
  input: Schema.Struct({ boardId: BoardId, confirm: Schema.Literal(true) }),
  output: BoardSummary,
  error: ReadError,
})

export const whiteboardRestore = defineOperation({
  id: 'whiteboard.restore',
  kind: 'mutation',
  exposure: ['default'],
  description: `Bring a whiteboard back from Recently deleted, with its scene unchanged. ${writeNote}`,
  input: Schema.Struct({ boardId: BoardId }),
  output: BoardSummary,
  error: ReadError,
})

/**
 * The kind of the shared panel a board is drawn together in; its id is the board's. It is the panel kind's own id: a
 * follow finds the panel to bring forward on a phone by this kind (`ShellRead.followShow`), so the two never differ.
 */
export const boardPanelKind = boardsPanel.id

export const whiteboardOpen = defineOperation({
  id: 'whiteboard.open',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    "Makes a whiteboard ready to be drawn on together and says where its shared panel is: `thread`, `project` or, with neither, the installation. The first time, it copies the board's drawing into that panel, pictures into the file store, and checks the copy; until then the panel is closed. `shared: false` with `notice` says why the board opens to look at only. Needs the right to draw on the board, since the copy is a write. Runs only when somebody opens the board in the Whiteboards panel.",
  input: Schema.Struct({ boardId: BoardId }),
  output: Schema.Struct({
    board: BoardSummary,
    thread: Schema.optionalKey(ScopeId),
    project: Schema.optionalKey(ScopeId),
    shared: Schema.Boolean,
    notice: Schema.NullOr(Schema.String),
  }),
  error: Schema.Union([BoardNotFound, BoardDeleted, BoardStorageFailure]),
})

export const whiteboardOperations = [
  whiteboardList,
  whiteboardRead,
  whiteboardCreate,
  whiteboardUpdate,
  whiteboardDraw,
  whiteboardExport,
  whiteboardRemove,
  whiteboardRestore,
  whiteboardOpen,
] as const

/** The plugin configuration (`plugins.builtin.whiteboard.config`). */
export const WhiteboardOptions = Schema.Struct({
  maxSceneBytes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 64 * 1024, maximum: 64 * 1024 * 1024 }))).annotate({
    description: 'Largest serialized scene (elements, images, background) one board stores, in bytes. Default 921 600 (900 KiB).',
  }),
})
export type WhiteboardOptions = typeof WhiteboardOptions.Type
