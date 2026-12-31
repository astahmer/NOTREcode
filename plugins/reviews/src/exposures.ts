import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import type { RenderLine } from '@notrecode/runtime-contracts/exposure-presentation'
import {
  envelopesCreate,
  envelopesGet,
  envelopesList,
  envelopesRevoke,
  reviewsAccept,
  reviewsComment,
  reviewsGet,
  reviewsList,
  reviewsReject,
  reviewsRequestChanges,
  reviewsSubmit,
  reviewsWaiting,
} from './contracts.ts'
import { reviewsMarkViewed, reviewsThreadDiff } from './thread-diff.ts'

/**
 * A decision's result: the review it decided first (whole id, alone, to inspect with `notre review show`), then the status
 * and what integrating did. One field per line: two 36-cell ids and their words do not share 80 columns.
 */
const decided: ReadonlyArray<RenderLine> = [
  '{id}',
  'status       {status}',
  {
    when: '{integration|present:1}',
    lines: ['integration  {integration.baseAdvanced|yes:base advanced}{integration.baseAdvanced|no:base not moved}[[ — {integration.note}]]'],
  },
]

/** One accepted review, or why one id was refused, per line of `reviews.accept`'s outcomes. */
const accepted: ReadonlyArray<RenderLine> = [
  {
    each: 'outcomes',
    lines: [
      {
        when: '{review|present:1}',
        lines: [
          '{review.id}',
          'status       {review.status}',
          {
            when: '{review.integration|present:1}',
            lines: ['integration  {review.integration.baseAdvanced|yes:base advanced}{review.integration.baseAdvanced|no:base not moved}[[ — {review.integration.note}]]'],
          },
        ],
      },
      { when: '{review|missing:1}', lines: ['{reviewId}  refused ({tag}): {message}', '  {hint}'] },
    ],
  },
]

/** One comment: where it is (whole), who wrote it and whether the agent has it, then the text on its own line. */
const commentLines: ReadonlyArray<string> = ['  {file}:{line}{side|map:old= (old),*=}  {author}  {delivered|yes:sent}{delivered|no:pending}', '    {body}']

/**
 * Review gates as tools, and how `notre review …` shows them: the singular `review` group is the name people know, the
 * operation ids (`notre reviews get`) stay aliases. `review list` (pending by default) and `review comment` (`file:line`)
 * stay hand-written commands: a default status and a `file:line` argument are spellings `cli` cannot express.
 */
export const reviewExposures: ReadonlyArray<Exposure> = [
  { _tag: 'Tool', operation: reviewsList.id },
  {
    _tag: 'Tool',
    operation: reviewsWaiting.id,
    render: {
      _tag: 'Text',
      lines: [
        { when: '{review|missing:1}', lines: ['no review waits for a decision'] },
        {
          when: '{review|present:1}',
          lines: [
            '{review.id}',
            'status       {review.status}  ({review.mode}, round {review.round})',
            '{review.files} {review.files|map:1=file,*=files}, {review.comments} {review.comments|map:1=comment,*=comments}',
            'next: notre review show {review.id}',
          ],
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: reviewsGet.id,
    cli: { capabilities: [], path: ['review', 'show'], aliases: [['reviews', 'get']] },
    render: {
      _tag: 'Text',
      lines: [
        '{id}',
        'status       {status}  ({mode}, round {round})',
        'run          {runId}',
        'thread       {threadId}  agent {agent}',
        '',
        '{summary|default:(no summary)}',
        '',
        {
          when: '{commands|count|unless:0}',
          lines: ['commands:', { each: 'commands', lines: ['  {isTest|yes:test }{isTest|no:     }{exitCode|default:?}  {command}'] }, ''],
        },
        'changes ({changes.source}{changes.truncated|yes:, truncated}): {changes.files|count} {changes.files|count|map:1=file,*=files}',
        {
          each: 'changes.files',
          lines: [
            '{status}  [[{oldPath} → ]]{path}  +{additions} -{deletions}',
            {
              each: 'hunks',
              lines: ['  {header}', { each: 'lines', lines: ['  {newLine|padStart:4} {oldLine|padStart:4} {kind|map:add=+,delete=-,*= }{text}'] }],
            },
          ],
        },
        { when: '{comments|count|unless:0}', lines: ['', 'comments:', { each: 'comments', lines: commentLines }] },
        { when: '{agentVerdict|present:1}', lines: ['', 'reviewer {agentVerdict.by}: {agentVerdict.decision} — {agentVerdict.summary}'] },
        { when: '{decidedBy|present:1}', lines: ['', 'decided by {decidedBy}[[: {note}]]'] },
        {
          when: '{integration|present:1}',
          lines: ['integration: {integration.baseAdvanced|yes:base advanced}{integration.baseAdvanced|no:base not moved}[[ — {integration.note}]]'],
        },
        {
          when: '{status|map:pending=1,reviewing=1,*=}',
          lines: ['', 'next: notre review accept {id} [--integrate]', '      notre review changes {id} --text …', '      notre review reject {id}'],
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: reviewsAccept.id,
    cli: { path: ['review', 'accept'], aliases: [['reviews', 'accept']], positional: ['reviewIds'] },
    render: { _tag: 'Text', lines: accepted },
  },
  {
    _tag: 'Tool',
    operation: reviewsRequestChanges.id,
    cli: { path: ['review', 'changes'], aliases: [['reviews', 'request-changes']] },
    render: { _tag: 'Text', lines: decided },
  },
  {
    _tag: 'Tool',
    operation: reviewsReject.id,
    cli: { path: ['review', 'reject'], aliases: [['reviews', 'reject']] },
    render: { _tag: 'Text', lines: decided },
  },
  { _tag: 'Tool', operation: reviewsComment.id },
  { _tag: 'Tool', operation: reviewsSubmit.id },
  {
    _tag: 'Tool',
    operation: reviewsThreadDiff.id,
    // `threads diff` already compares two threads' message branches (`threads.diff`), so the change set reads as what it
    // returns: the thread's changes, with the review group's spelling as the alias.
    cli: {
      // The change set lives in the thread workspace: the one-shot command boots workspace to read it.
      capabilities: ['workspace'],
      path: ['threads', 'changes'],
      positional: [{ field: 'threadId', env: 'NOTRE_THREAD_ID' }],
      flags: { threadId: 'thread' },
      aliases: [
        ['review', 'diff'],
        ['reviews', 'thread-diff'],
      ],
    },
    render: {
      _tag: 'Text',
      lines: [
        'thread {threadId}  {source|map:jj=workspace,none=no workspace}  base {base|default:none}',
        '{stats.files} {stats.files|map:1=file,*=files}  +{stats.additions} -{stats.deletions}{truncated|yes:  (truncated)}',
        { when: '{stats.binary|unless:0}', lines: ['binary files: {stats.binary}'] },
        { when: '{note}', lines: ['note: {note}'] },
        {
          each: 'files',
          lines: ['{status|map:added=A,modified=M,deleted=D,renamed=R}  [[{oldPath} → ]]{path}  +{additions} -{deletions}{binary|yes:  binary}'],
        },
        { when: '{repos|count|unless:0}', lines: ['', 'repos:', { each: 'repos', lines: ['  {name}  base {base}'] }] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: reviewsMarkViewed.id,
    render: { _tag: 'Text', lines: [{ each: '', lines: ['{viewed|yes:viewed}{viewed|no:not viewed}  {path}'] }] },
  },
]

/**
 * One envelope as a person reads it: the id alone on its own line (whole, to show or revoke), then what it allows, for
 * how long and how much of it is spent. A cap it does not carry says so instead of printing a count that reads as a
 * total, and a revoked one names when it ended rather than an expiry that no longer means anything.
 */
const envelopeLines: ReadonlyArray<RenderLine> = [
  '{id}',
  { when: '{revokedAt|missing:1}', lines: ['state    active until {expiresAt|time}'] },
  { when: '{revokedAt|present:1}', lines: ['state    revoked at {revokedAt|time}'] },
  'allows   {scope.operations|join:, }',
  'paths    {scope.paths|join:, |default:any path}',
  'uses     {uses|count}{scope.maxCalls|missing: uses (no call limit)}[[ of {scope.maxCalls} calls]]',
  { when: '{runId|missing:1}', lines: ['scope    thread {threadId}'] },
  { when: '{runId|present:1}', lines: ['scope    run {runId}'] },
]

/**
 * Approval envelopes as tools; `envelopes list` stays hand-written (its `--all` inverts `active`, which `cli` cannot spell).
 * `envelopes create` is the generated command: one `--op` per scope entry, `--for` for how long it lasts.
 */
export const envelopeExposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: envelopesCreate.id,
    cli: {
      capabilities: [],
      path: ['envelopes', 'create'],
      positional: [],
      flags: {
        threadId: 'thread',
        runId: 'run',
        maxDuration: 'for',
        'scope.operations': 'op',
        'scope.paths': 'path',
        'scope.commands': 'command',
        'scope.maxCalls': 'max-calls',
        'scope.budget': 'budget',
      },
    },
    render: { _tag: 'Text', lines: envelopeLines },
  },
  {
    _tag: 'Tool',
    operation: envelopesGet.id,
    cli: { capabilities: [], path: ['envelopes', 'show'], aliases: [['envelopes', 'get']] },
    render: {
      _tag: 'Text',
      lines: [
        ...envelopeLines,
        'approved by  {approvedBy}',
        { when: '{uses|count|map:0=,*=1}', lines: ['', 'uses:', { each: 'uses', lines: ['  {at|time}  {operationId}', '    [[run {runId}]]'] }] },
      ],
    },
  },
  { _tag: 'Tool', operation: envelopesList.id },
  { _tag: 'Tool', operation: envelopesRevoke.id, cli: { capabilities: [] }, render: { _tag: 'Text', lines: envelopeLines } },
]

/** The harness catalog’s reviews rows, moved next to the plugin that owns them (composition wave 6c). */
export const catalogEntries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'reviews.changes',
    cli: { flags: { threadId: 'thread', runId: 'run' } },
    render: {
      _tag: 'Text',
      lines: [
        'changes ({source|map:jj=the thread workspace,checkpoint=the checkpoint at the start of the run,none=nothing to review,tool-calls=the files its tool calls wrote}): {files|count} {files|count|map:1=file,*=files}{truncated|yes: (truncated)}',
        { each: 'files', lines: ['{status|map:added=A,modified=M,deleted=D,renamed=R}  [[{oldPath} → ]]{path}  +{additions} -{deletions}'] },
        { when: '{files|count|map:0=1,*=}', lines: ['no file changed; `notre threads changes <thread>` reads a workspace diff.'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'reviews.mode',
    cli: { flags: { runId: 'run', threadId: 'thread' } },
    render: {
      _tag: 'Text',
      lines: [
        '{mode|map:off=off: the run ends without a review,human=a person reviews it,agent=a reviewer agent reads it first,agent-then-human=a reviewer agent reads it and a person decides}',
        'next: `notre config set plugins.builtin.reviews.config.mode <mode>`',
      ],
    },
  },

  { _tag: 'Internal', operation: 'reviews.open', reason: 'called by a run body when its agent stops' },

  { _tag: 'Internal', operation: 'reviews.decision', reason: 'the held run reads its stored decision after the event' },

  { _tag: 'Internal', operation: 'envelopes.invoke', reason: 'runs an asking call admitted by an active envelope; envelopes.create is the exposed write' },
]
