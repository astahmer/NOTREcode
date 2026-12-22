import { describe, expect, it } from '@effect/vitest'
import type { ToolDescriptor } from '@notrecode/runtime-contracts/exposure'
import type { Message, MessagePart, Thread } from '@notrecode/threads/contracts'
import { type Model, TuiModel } from '../src/app/model.ts'
import { TranscriptViewport } from '../src/app/transcript-viewport.ts'
import { darkTheme, monoTheme } from '../src/app/theme.ts'
import { view } from '../src/app/view.ts'
import { Paint } from '../src/render/paint.ts'
import { Canvas } from '../src/render/screen.ts'

/**
 * Screens rendered by the TUI's own renderer at fixed sizes, compared with the files in `__screens__/` (written by
 * `vitest -u` from the renderer's output, never by hand). A layout change shows up as a diff of those files.
 */

const human = { id: 'local', kind: 'human' as const, installation: null }
const agent = { id: 'agent:default', kind: 'agent' as const, installation: null }

const thread = (id: string, title: string, updatedAt: number): Thread => ({
  id,
  title,
  project: null,
  createdBy: human,
  createdAt: 0,
  updatedAt,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

let seq = 0
const message = (author: 'human' | 'agent', parts: ReadonlyArray<MessagePart>): Message => {
  seq += 1
  return { id: `m${seq}`, thread: 't1', seq, parts, author: author === 'human' ? human : agent, onBehalfOf: null, correlationId: 'c', at: 0 }
}

const threads = [
  thread('t1', 'Fix the flaky watcher test', 5),
  thread('t2', 'Port the inbox to the TUI', 4),
  thread('t3', 'Budget alerts for nightly runs', 3),
  thread('t4', 'Why is startup slow on Linux?', 2),
]

const answer = [
  'The watcher races its **first event** with the `ready` line. Fix:',
  '',
  '```ts',
  "yield* Deferred.await(ready) // wait for the child's ready line",
  'const event = yield* Queue.take(events)',
  '```',
  '',
  '1. wait on the signal, not a sleep',
  '2. keep the 2 s default timeout',
].join('\n')

const conversation: ReadonlyArray<Message> = [
  message('human', [{ _tag: 'Text', text: 'The watcher test fails one run in ten. Find out why.' }]),
  message('agent', [
    { _tag: 'Text', text: 'Reading the test and the watcher.' },
    { _tag: 'ToolCall', callId: 'c1', tool: 'fs.read', input: { path: 'packages/runtime/test/watcher.test.ts' } },
    { _tag: 'ToolCall', callId: 'c2', tool: 'shell.run', input: { command: 'pnpm exec vitest run watcher --run' } },
  ]),
  message('agent', [
    { _tag: 'ToolResult', callId: 'c1', output: 'it.effect("reloads", …)', isError: false },
    { _tag: 'ToolResult', callId: 'c2', output: { exitCode: 1, stdout: '1 failed | 12 passed' }, isError: false },
  ]),
  message('agent', [{ _tag: 'Text', text: answer }]),
  message('human', [{ _tag: 'Text', text: 'Apply the fix.' }]),
  message('agent', [{ _tag: 'ToolCall', callId: 'c3', tool: 'fs.edit', input: { path: 'packages/runtime/test/watcher.test.ts', search: 'sleep' } }]),
]

const tools: ReadonlyArray<ToolDescriptor> = [
  ['threads.list', 'query', 'One page of threads, most recently updated first.'],
  ['threads.rename', 'mutation', 'Rename a thread. Runs only when the user asked.'],
  ['runs.list', 'query', 'Runs, most recently updated first, filtered by state, kind or thread.'],
  ['memory.search', 'query', 'Ranked search over durable notes.'],
  ['team.feed', 'query', 'The threads of every teammate this installation may see.'],
].map(([operation, kind, description]) => ({
  operation: operation ?? '',
  kind: kind === 'mutation' ? 'mutation' : 'query',
  description: description ?? '',
  readOnly: kind === 'query',
  destructive: false,
  inputSchema: {},
  outputSchema: {},
}))

const ready = (width: number, height: number, change: Partial<Model> = {}): Model => ({
  ...TuiModel.initial({ width, height, channel: 'local' }),
  connection: 'ready',
  me: 'local',
  threads,
  ...change,
})

const inThread = (width: number, height: number, change: Partial<Model> = {}): Model =>
  ready(width, height, {
    selected: 't1',
    messages: conversation,
    run: { runId: 'r1', state: 'waitingApproval', step: 2 },
    toolStatus: { c3: 'approval' },
    pending: { runId: 'r1', key: 'k', reason: 'fs.edit changes the workspace and the approval mode is ask.', request: null },
    focus: 'card',
    timeline: { view: TranscriptViewport.make(), selected: null, expanded: ['c2'] },
    statusItems: [
      { id: 'inbox.unread', text: '✉ 3', tone: null },
      { id: 'inbox.needs-you', text: '!1', tone: 'warning' },
      { id: 'budgets.thread', text: 'budget 42%', tone: null },
    ],
    ...change,
  })

const screen = (model: Model, theme = darkTheme) => Canvas.toPlainText(view(model, theme).screen)

const snapshot = (name: string, model: Model, theme = darkTheme) =>
  expect(screen(model, theme)).toMatchFileSnapshot(`./__screens__/${name}-${model.width}x${model.height}.txt`)

describe('screens', () => {
  it('connecting, before the runtime answered', () => snapshot('connecting', TuiModel.initial({ width: 80, height: 24, channel: 'local' })))

  it('a thread with prose, code, tool rows (one expanded) and an approval card', async () => {
    await snapshot('thread-approval', inThread(80, 24))
    await snapshot('thread-approval', inThread(120, 40))
  })

  it('a running turn streaming text and a steer in flight', () =>
    snapshot(
      'thread-running',
      inThread(100, 30, {
        pending: null,
        toolStatus: {},
        focus: 'composer',
        run: { runId: 'r1', state: 'running', step: 3 },
        messages: [...conversation.slice(0, 4), message('human', [{ _tag: 'Text', text: 'Also keep the 2 s timeout.' }])],
        steers: { [`m${seq}`]: { state: 'queued', mode: 'next-step' } },
        live: { runId: 'r1', step: 3, text: 'Applying the fix to `watcher.test.ts`', calls: [] },
        composer: { text: 'and run the suite three times', caret: 29 },
      }),
    ))

  it('a goal-bearing thread shows its rounds and why it stopped in the status line', () =>
    snapshot(
      'thread-goal',
      inThread(100, 30, {
        pending: null,
        toolStatus: {},
        focus: 'composer',
        run: null,
        statusItems: [{ id: 'goals.goal', text: 'goal 4/20 paused', tone: null }],
      }),
    ))

  it('the palette lists actions and exposed operations', () =>
    snapshot('palette', inThread(80, 24, { tools, overlay: { _tag: 'Palette', query: { text: '', caret: 0 }, index: 1 } })))

  it('the palette filters by query', () =>
    snapshot('palette-query', inThread(80, 24, { tools, overlay: { _tag: 'Palette', query: { text: 'thr', caret: 3 }, index: 0 } })))

  it('the agent and model picker', () =>
    snapshot(
      'picker',
      ready(80, 24, {
        agents: [
          {
            id: 'default',
            description: '',
            model: 'anthropic/claude-sonnet',
            systemPrompt: '',
            tools: [],
            approvalMode: 'inherit',
            maxSteps: 20,
            isDefault: true,
          },
        ],
        pickers: [
          {
            feature: 'models',
            rows: [
              { id: 'anthropic/claude-sonnet', label: 'model anthropic/claude-sonnet', detail: 'anthropic' },
              { id: 'openai/gpt-5', label: 'model openai/gpt-5', detail: 'openai · no account' },
            ],
          },
        ],
        overlay: { _tag: 'Picker', query: { text: '', caret: 0 }, index: 0 },
      }),
    ))

  it('sidebar search', () =>
    snapshot(
      'search',
      ready(80, 24, { focus: 'sidebar', sidebar: { index: 0, searching: true, query: { text: 'inb', caret: 3 }, hits: [], archived: false, purging: null } }),
    ))

  it('an attached file shows as a chip under the message', () =>
    snapshot(
      'attachment-chip',
      ready(80, 16, {
        selected: 't1',
        messages: [
          message('human', [
            { _tag: 'Text', text: 'What does this chart show?' },
            { _tag: 'AttachmentRef', uri: 'artifact:sha256:abc', mediaType: 'image/png', name: 'build-times.png', size: 7_230 },
            { _tag: 'AttachmentRef', uri: 'artifact:sha256:def', mediaType: 'text/markdown', name: 'notes.md', size: 22 },
          ]),
          message('agent', [{ _tag: 'Text', text: 'Build times are trending down.' }]),
        ],
      }),
    ))

  it('the keys overlay', () => snapshot('help', ready(80, 24, { overlay: { _tag: 'Help', page: 'current', scroll: 0 } })))

  it('narrow terminals hide the sidebar', () => snapshot('narrow', inThread(60, 20)))

  it('a terminal below the minimum says what it needs', () => snapshot('too-small', ready(30, 8)))

  it('an operation failure shows the recovery hint', () =>
    snapshot('error', ready(80, 24, { error: 'ThreadNotFound → List threads with threads.list and pass an existing id.' })))

  it('the monochrome theme keeps the same layout', () => snapshot('mono', inThread(80, 24), monoTheme))

  it('the status line and the title that open what they name, with the inbox badge drawn as a status item', async () => {
    const status = (width: number, height: number, change: Partial<Model>) =>
      ready(width, height, { selected: 't1', messages: conversation.slice(0, 2), focus: 'composer', ...change })
    await snapshot(
      'status-affordances',
      status(80, 24, {
        context: { through: 3, mode: 'plan' },
        statusItems: [
          { id: 'agent-loop.context', text: 'ctx 12%', tone: null },
          { id: 'inbox.unread', text: '✉ 2', tone: null },
        ],
      }),
    )
    await snapshot(
      'status-affordances',
      status(120, 40, {
        choice: { agent: null, model: 'scripted/default' },
        context: { through: 3, mode: 'plan' },
        statusItems: [
          { id: 'agent-loop.context', text: 'ctx 12% · cache 40%', tone: null },
          { id: 'inbox.unread', text: '✉ 3', tone: null },
          { id: 'inbox.needs-you', text: '!1', tone: 'warning' },
        ],
      }),
    )
  })

  it('256-color bytes for a full frame', () =>
    expect(Paint.frame({ previous: undefined, next: view(inThread(80, 24), darkTheme).screen, depth: '256', cursor: null })).toMatchFileSnapshot(
      './__screens__/thread-approval-80x24.256.ansi',
    ))
})
