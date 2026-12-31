import { Schema } from 'effect'
import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { TextKit } from '@notrecode/runtime-contracts/text'

const Checkpoint = Schema.Struct({
  id: Schema.String,
  messageSeq: Schema.Int,
  runId: Schema.NullOr(Schema.String),
  kind: Schema.Literals(['jj', 'repos', 'blobs']),
  workspacePath: Schema.NullOr(Schema.String),
  label: Schema.NullOr(Schema.String),
  fileCount: Schema.Int,
})

const CheckpointDiff = Schema.Struct({
  checkpointId: Schema.String,
  threadId: Schema.String,
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      change: Schema.Literals(['added', 'modified', 'removed']),
      additions: Schema.NullOr(Schema.Int),
      deletions: Schema.NullOr(Schema.Int),
    }),
  ),
  truncated: Schema.Boolean,
  patch: Schema.String,
  patchTruncated: Schema.Boolean,
  conversation: Schema.Struct({ newMessages: Schema.Int, latestSeq: Schema.NullOr(Schema.Int), truncated: Schema.Boolean }),
})

const Rewind = Schema.Struct({
  files: Schema.NullOr(
    Schema.Struct({
      workspacePath: Schema.String,
      restored: Schema.Int,
      removed: Schema.Int,
      conflicted: Schema.Boolean,
    }),
  ),
  conversation: Schema.NullOr(Schema.Struct({ threadId: Schema.String, messageSeq: Schema.Int })),
})

const RowKey = Schema.Struct({ checkpointId: Schema.String })

const keyOf = (row: ScreenRow) => ScreenSpecs.decode(RowKey, row.data).checkpointId

/** What a checkpoint is, in the person's words: a turn's start, or a manual save point with its label. */
const nameOf = (checkpoint: Schema.Schema.Type<typeof Checkpoint>) => checkpoint.label ?? (checkpoint.runId === null ? 'manual checkpoint' : 'turn start')

const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> =>
  ScreenSpecs.decode(Schema.Array(Checkpoint), output).map(checkpoint => ({
    key: checkpoint.id,
    label: `⟲ ${nameOf(checkpoint)} · seq ${checkpoint.messageSeq}`,
    detail: `${checkpoint.kind} · ${checkpoint.workspacePath ?? `${checkpoint.fileCount} files in storage`}`,
    section: checkpoint.kind,
    data: { checkpointId: checkpoint.id },
  }))

/** A read from a terminal, which changes nothing: the same checkpoint, with the ids this view read. */
const readOnlyNextStep = (diff: Schema.Schema.Type<typeof CheckpointDiff>, wider: boolean): ReadonlyArray<string> => [
  'read-only next step:',
  `notre checkpoints diff --thread ${diff.threadId} --checkpoint ${diff.checkpointId}${wider ? ' --max-bytes 5000000' : ''}`,
]

/** No file, no message and no cut: the one answer that may say nothing changed. */
const nothingChanged = (diff: Schema.Schema.Type<typeof CheckpointDiff>): boolean =>
  diff.files.length === 0 && diff.conversation.newMessages === 0 && !diff.truncated && diff.patch === '' && !diff.patchTruncated

/**
 * What changed since a checkpoint: the files with their line counts, then the patch, then the messages after it. A
 * patch the view cannot hold is incomplete, and says so with a read-only way to read more: a rewind would undo work,
 * never show it. A missing patch is not "nothing changed" while files did change.
 */
const diffText = (output: Schema.Json): string => {
  const diff = ScreenSpecs.decode(CheckpointDiff, output)
  const additions = diff.files.reduce((total, file) => total + (file.additions ?? 0), 0)
  const deletions = diff.files.reduce((total, file) => total + (file.deletions ?? 0), 0)
  const noPatch = diff.patch === '' && diff.files.length > 0 && !diff.patchTruncated
  const lines = [
    `${TextKit.plural({ count: diff.files.length, one: 'file' })}, +${additions} −${deletions} · ${diff.conversation.newMessages} messages after`,
    ...diff.files.map(file => `${file.change}  ${file.path}  +${file.additions ?? '?'} −${file.deletions ?? '?'}`),
    ...(diff.truncated ? ['… more files changed than one page lists'] : []),
    ...(diff.patch === '' ? [] : ['', ...diff.patch.split('\n')]),
    ...(noPatch ? ['', '… this diff is incomplete: the checkpoint holds no patch for these files.', ...readOnlyNextStep(diff, false)] : []),
    ...(nothingChanged(diff) ? ['', 'nothing changed since this checkpoint: no file and no message.'] : []),
    ...(diff.patchTruncated ? ['', '… the patch was cut at the size bound: this view is incomplete.', ...readOnlyNextStep(diff, true)] : []),
  ]
  return lines.join('\n')
}

/** What the rewind did: the files it put back and the thread it forked the conversation into. */
const rewindText = (output: Schema.Json): string => {
  const rewind = ScreenSpecs.decode(Rewind, output)
  const files =
    rewind.files === null
      ? 'files: unchanged'
      : `files: ${rewind.files.restored} restored, ${rewind.files.removed} removed${rewind.files.conflicted ? ' · conflicted: resolve it with jj status' : ''}`
  const conversation =
    rewind.conversation === null
      ? 'messages: unchanged'
      : `messages: forked into ${rewind.conversation.threadId} at seq ${rewind.conversation.messageSeq}`
  return [files, conversation].join('\n')
}

/** One thread's rewind points: what changed since one with `d`, and back to it with `r` twice. */
const checkpointsScreen: ScreenSpec = {
  id: 'checkpoints',
  title: 'Checkpoints',
  slash: 'checkpoints',
  load: { operation: 'checkpoints.list', input: context => ({ threadId: context.thread ?? '' }) },
  rows,
  actions: [
    {
      key: 'd',
      label: 'Changes',
      operation: 'checkpoints.diff',
      input: row => ({ checkpointId: keyOf(row) }),
      confirm: false,
      after: 'result',
      format: diffText,
      patch: true,
    },
    {
      key: 'r',
      label: 'Rewind to here',
      operation: 'checkpoints.rewind',
      input: row => ({ checkpointId: keyOf(row), files: true, conversation: true, confirm: true }),
      confirm: true,
      after: 'result',
      format: rewindText,
    },
  ],
}

export default checkpointsScreen
