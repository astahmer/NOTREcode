import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { OnlyReadsReport } from '../src/only-reads-contracts.ts'
import { questionBoardOf, questionRowOf } from '../src/question-board.ts'
import { type GivenAnswer, QuestionAnswers } from '../src/question-answers.ts'
import type { Question } from '../src/question-contracts.ts'
import { SubagentQuestions } from '../src/subagent-question.ts'
import type { ToolTiming, TurnSummary } from '../src/turn-summary-contracts.ts'

/**
 * The agent loop's timeline islands: the row of a question in the messages (`src/ui/question-card.ts`) still
 * reading, refused, waiting, answered, and with several questions of one call; the line under a finished turn
 * (`src/ui/turn-footer.ts`) and the timing beside a tool row (`src/ui/tool-meta.ts`), on a desktop and on a phone; and
 * the message of answers sent together, which the record (`src/ui/answers-record.ts`) draws; what a subagent asks the
 * agent of the thread (`src/ui/subagent-question.ts`); and the notice of a thread
 * that only reads while a subagent of it can still change files (`src/ui/only-reads.ts`).
 */

const at = 1_796_490_000_000

const base: Question = {
  id: 'q-1',
  askedBy: 'agent:coder',
  recipient: 'person:alice',
  threadId: 't-1',
  question: 'Ship the composer behind a flag today, or wait for the review?',
  options: [
    { label: 'Ship behind a flag', description: 'off for everyone until the review lands', preview: '<p>Settings → Labs → New composer</p>' },
    { label: 'Wait for the review', description: 'about two days' },
  ],
  multiSelect: false,
  allowCustom: true,
  preview: null,
  status: 'open',
  answer: null,
  links: [],
  createdAt: at,
  expiresAt: at + 1_800_000,
}

const open: Question = {
  ...base,
  proposal: { messageId: 'm-42', selected: ['Wait for the review'], custom: 'the review first, then ship', by: 'agent:coder', at: at + 30_000 },
}

const answered: Question = {
  ...base,
  id: 'q-2',
  status: 'answered',
  answer: { selected: ['Ship behind a flag'], custom: null, by: 'person:alice', at: at + 60_000 },
}

const review: Question = {
  ...base,
  id: 'q-3',
  question: 'Is the tighter Accounts list good?',
  options: [{ label: 'Good' }, { label: 'Change this' }],
  review: {
    pictures: ['artifact-before', 'artifact-after'],
    changes: [
      { title: 'The Accounts list is tighter', note: 'Two lines per account.', before: 'artifact-before', after: 'artifact-after', mark: null, replaced: null },
    ],
  },
}

const mockup: Question = {
  ...base,
  id: 'q-5',
  question: 'How should the Deliverables page work?',
  options: [],
  mockup: {
    page: '<h1>Deliverables</h1>',
    decisions: [
      {
        id: 'layout',
        title: 'Layout',
        task: 'Find the file an agent made an hour ago.',
        options: [
          { id: 'list', label: 'List', description: 'One file per line.', page: null },
          { id: 'grid', label: 'Grid', description: 'Large previews.', page: null },
        ],
        recommended: { option: 'grid', reason: 'Most files are pictures.' },
        mark: null,
        earlier: null,
      },
    ],
  },
}

const turn: TurnSummary = {
  runId: 'r-1',
  threadId: 't-1',
  state: 'completed',
  startedAt: at,
  durationMs: 41_000,
  activeMs: 41_000,
  waitingMs: 0,
  line: 'ran 3 commands (1 failed) · edited 2 files · 41s',
  source: 'counts',
  counts: { commands: 3, failedCommands: 1, edited: ['src/a.ts', 'src/b.ts'], read: [], searches: 0, otherCalls: 0, failedCalls: 1 },
}

const timing: ToolTiming = { callId: 'c-1', runId: 'r-1', tool: 'shell_run', step: 1, startedAt: at, endedAt: at + 1_200, durationMs: 1_200, isError: false }

const question = (...output: ReadonlyArray<Question>) => ({ operation: 'questions.batch', reply: { ok: true as const, output } })
const summary = (turns: ReadonlyArray<TurnSummary>) => ({ operation: 'turns.summary', reply: { ok: true as const, output: { turns } } })
const timings = (calls: ReadonlyArray<ToolTiming>) => ({ operation: 'turns.timing', reply: { ok: true as const, output: { calls } } })

const given: readonly [GivenAnswer, ...ReadonlyArray<GivenAnswer>] = [
  { questionId: 'q-1', question: base.question, selected: ['Ship behind a flag'], custom: 'off for everyone until Monday', how: 'answered' },
  { questionId: 'q-3', question: 'Which database do we keep?', selected: ['Postgres'], custom: null, how: 'late' },
  { questionId: 'q-4', question: 'Should the old export stay?', selected: [], custom: null, how: 'answered' },
]

/** The thread's page holding the answers as they are stored: the text the agent reads, and the part the record draws. */
const answers = {
  operation: 'messages.list',
  reply: {
    ok: true as const,
    output: {
      messages: [
        {
          id: 'm-43',
          thread: 't-1',
          seq: 7,
          parts: [
            { _tag: 'Text', text: QuestionAnswers.text(given) },
            { _tag: 'Extension', kind: QuestionAnswers.partKind, data: { answers: given } },
          ],
          author: { id: 'alice', kind: 'human', installation: null },
          onBehalfOf: null,
          correlationId: 'turn-7',
          at: at + 60_000,
        },
      ],
      next: null,
    },
  },
}

/** What a subagent asked the agent of this thread, still held by it. */
const fromSubagent: Question = {
  ...base,
  id: 'q-9',
  askedBy: 'mcp:codex-mcp-client',
  threadId: 't-2',
  threadTitle: 'Try the new form',
  heldBy: { threadId: 't-1', until: at + 300_000 },
}
const subagentAsks = SubagentQuestions.of([fromSubagent])

/** The thread's page holding it as it is stored, and the question the card reads for its state. */
const subagentQuestion = [
  {
    operation: 'messages.list',
    reply: {
      ok: true as const,
      output: {
        messages: [
          {
            id: 'm-44',
            thread: 't-1',
            seq: 8,
            parts: [
              { _tag: 'Extension', kind: SubagentQuestions.partKind, data: subagentAsks },
              { _tag: 'Text', text: SubagentQuestions.text(subagentAsks, 300) },
            ],
            author: { id: 'mcp:codex-mcp-client', kind: 'mcp', installation: null },
            onBehalfOf: null,
            correlationId: 'turn-8',
            at: at + 60_000,
          },
        ],
        next: null,
      },
    },
  },
  { operation: 'questions.get', reply: { ok: true as const, output: fromSubagent } },
]

/** The thread was set to only read while a subagent, in a thread below it, was in the middle of a turn that may write. */
const stillWriting: OnlyReadsReport = {
  threadId: 't-1',
  state: 'pending',
  by: 't-1',
  why: 'setting',
  writers: [{ runId: 'r-2', threadId: 't-2', agent: 'claude-code', kind: 'turn', startedAt: at - 240_000, label: null, title: 'Try the new form' }],
}

/**
 * The Questions list (`src/ui/questions.ts`): four invented rows, Alice's and Bob's, and tab counts larger than the rows
 * drawn, with a next page, so the tabs show more than the list holds. The panel's reads are the board, the thread titles
 * the rows name, and the last read of each thread.
 */
const panelRows: ReadonlyArray<Question> = [
  base,
  { ...base, id: 'q-5', askedBy: 'agent:coder', recipient: 'person:bob', threadId: 't-2', question: 'Keep the CSV export for one more release?' },
  answered,
  {
    ...answered,
    id: 'q-6',
    threadId: 't-2',
    question: 'Use the new invoice template?',
    options: [{ label: 'Yes' }, { label: 'No' }],
    answer: { selected: ['Yes'], custom: null, by: 'person:bob', at: at + 90_000 },
  },
]
const panelBoard = {
  ...questionBoardOf(panelRows.map(questionRowOf), { viewer: 'person:alice', now: at + 120_000 }),
  groups: { open: 14, answered: 9, history: 2, needs: 6 },
  next: 'cursor-page-2',
}
const panelFixtures = [
  { operation: 'questions.board', reply: { ok: true as const, output: panelBoard } },
  {
    operation: 'threads.titles',
    reply: {
      ok: true as const,
      output: {
        threads: [
          {
            ref: 't-1',
            id: 't-1',
            title: 'Ship the composer',
            project: null,
            createdBy: { id: 'person:alice', kind: 'human', installation: null },
            updatedAt: at,
          },
          {
            ref: 't-2',
            id: 't-2',
            title: 'Retire the CSV export',
            project: null,
            createdBy: { id: 'person:bob', kind: 'human', installation: null },
            updatedAt: at + 90_000,
          },
        ],
      },
    },
  },
  {
    operation: 'threads.seenMany',
    reply: {
      ok: true as const,
      output: {
        seen: [
          { thread: 't-1', seq: 4, at },
          { thread: 't-2', seq: 6, at: at + 90_000 },
        ],
      },
    },
  },
]

export default defineScenes({
  plugin: 'agent-loop',
  scenes: [
    { id: 'agent-loop-question-card-loading', label: 'The question is still being read', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'agent-loop-question-card-error',
      label: 'The question could not be read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'questions.batch', reply: { ok: false, error: 'QuestionNotFound: no question for this call' } }],
    },
    {
      id: 'agent-loop-question-card-populated',
      label: 'A question that waits for an answer',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [question(open), summary([turn]), timings([timing])],
    },
    {
      id: 'agent-loop-question-card-answered',
      label: 'An answered question, its turn line and its tool timing',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [question(answered), summary([]), timings([])],
    },
    {
      id: 'agent-loop-visual-review-card',
      label: 'A visual review waiting to be looked at',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [question(review), summary([]), timings([])],
    },
    {
      id: 'agent-loop-mockup-card',
      label: 'A mockup set waiting to be looked at',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [question(mockup), summary([]), timings([])],
    },
    {
      id: 'agent-loop-question-card-several',
      label: 'One call that asked two questions: one answered, one waiting',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [question(answered, { ...base, question: 'Which database do we keep?' }), summary([]), timings([])],
    },
    {
      id: 'agent-loop-question-card-phone',
      label: 'The waiting question on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [question(open), summary([turn]), timings([timing])],
    },
    {
      id: 'agent-loop-answers-record-populated',
      label: 'Three answers sent together: one with a note, one late, one skipped',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [answers],
    },
    {
      id: 'agent-loop-subagent-question-populated',
      label: 'A subagent asks the agent of this thread, which has not answered yet',
      state: 'populated',
      viewport: 'desktop',
      fixtures: subagentQuestion,
    },
    {
      id: 'agent-loop-only-reads-pending',
      label: 'A thread that only reads, with a subagent that can still change files',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'agent.onlyReads', reply: { ok: true, output: stillWriting } }],
    },
    {
      id: 'agent-loop-questions-panel-populated',
      label: 'The Questions list: its tabs count more rows than the list draws, and a next page',
      state: 'populated',
      viewport: 'desktop',
      fixtures: panelFixtures,
    },
    {
      id: 'agent-loop-questions-panel-phone',
      label: 'The Questions list on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: panelFixtures,
    },
  ],
})
