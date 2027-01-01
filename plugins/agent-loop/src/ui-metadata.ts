import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'
import { QuestionAnswers } from './question-answers.ts'
import { SubagentQuestions } from './subagent-question.ts'

/**
 * The Questions panel (`plugins/agent-loop/README.md`): every question of a thread, or the
 * person's across threads, with the asks the workstream contributes, grouped Open / Answered / History. It is its own
 * panel kind, not a lens inside Work, because the list must work with the workstream off; the Work card and Work rows
 * link into it instead of copying it. `multiple: true`: two Questions panels are two views with their own filters in
 * the URL (writing plugins, rule 7). `thread` and `item` are what a card or a link opens it with, `review` the visual
 * review it opens over the whole window (a thread's own card draws that review itself, `ui/question-card.ts`).
 */
export const questionsPanel = {
  _tag: 'PanelKind',
  plugin: 'agent-loop',
  id: 'questions.questions',
  title: 'Questions',
  category: 'work',
  description: 'Everything asked and answered in a thread, or your own questions across threads, with the work that resolved them.',
  icon: 'chat',
  multiple: true,
  params: ['thread', 'item', 'review'],
  instanceKey: 'thread',
  keywords: 'questions asks answers proposals open answered withdrawn',
  // Title, thread filter and search share one row.
  header: 'own',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/questions' },
} satisfies UiContribution

/**
 * The visual reviews of one thread in a tab of their own, one after the other (`ui/reviews.ts`): "Review all" on the line
 * they fold to above the composer opens it. `thread` is whose they are, `review` the one it starts on.
 */
export const reviewsPanel = {
  _tag: 'PanelKind',
  plugin: 'agent-loop',
  id: 'questions.reviews',
  title: 'Visual reviews',
  category: 'work',
  description: 'The visual reviews of a thread, one after the other: look at the pictures, answer each, send, and the next one opens.',
  icon: 'image',
  multiple: true,
  params: ['thread', 'review'],
  instanceKey: 'thread',
  keywords: 'visual review pictures screenshots before after approve refuse',
  header: 'own',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/reviews' },
} satisfies UiContribution

/**
 * The thread context column's Questions card, before Work (rank 340): open questions first, then the newest answer, and
 * a line the person presses to open the panel on that row. Withdrawn and older answers fold into one action whose count
 * the counts carry, so the card stays short.
 */
export const questionsCard = {
  _tag: 'ContextCard',
  plugin: 'agent-loop',
  id: 'questions',
  title: 'Questions',
  icon: 'chat',
  rank: 340,
  // Without its watch, an answer given on another page or in a subagent's thread showed here up to 30 s late.
  query: { operation: 'questions.board', input: { threadId: '{threadId}' }, watch: 'questions.watch', watchSnapshot: false },
  // A visual review that waits stands above the composer with its own number: this card neither lists nor counts it.
  has: { field: 'listed' },
  // "Questions · 3 waiting · 1 new": one line that never wraps; the anchor of "new" rides in the tip and a quiet line.
  needs: { field: 'counts.waiting', reason: ['{counts.waiting} waiting'] },
  answeredInPlace: ['{counts.waiting} waiting'],
  summary: ['{settled}', '{counts.answered} answered of {counts.listed}'],
  // Every question answered: the strip and the folded card wear the answered check (golden rule 16, not a "✓" in the words).
  settled: { field: 'settled', equals: 'answered', as: 'answered' },
  // What changed since this viewer last read the thread, dated: the card's one marker for a person coming back.
  // Coming back, what others answered while you were away counts too ("2 new · 1 answered"); your own answers never do.
  delta: {
    list: 'card',
    at: 'cardNewAt',
    label: ['{count} new'],
    tip: ['since {sinceDay}, your last visit'],
    short: ['since {sinceDayShort}'],
    also: { list: 'rows', at: 'othersAnsweredAt', label: ['{count} answered'] },
  },
  rows: {
    list: 'card',
    label: ['{cardText}'],
    detail: ['{cardDetail}'],
    value: ['{cardValue}'],
    // The answer under "Latest answer" carries the answered glyph instead of a dot.
    state: 'cardMark',
    // The answered row sits under a thin rule, apart from what still waits.
    divider: { field: 'latestAnswer', label: ['Latest answer'] },
    // The panel's row grammar: whose it is as a tile, the words, then the age.
    avatar: { id: 'cardWho', name: ['{cardWhoName}'] },
    // A row that changed since this viewer last looked carries the panel's one dot.
    newer: 'cardNewAt',
    links: {
      list: 'link',
      label: ['{kind} {label}', '{kind} {value}'],
      command: 'page.panel.open',
      input: { kind: 'vcs-history', params: { threadId: '{threadId}', revision: '{value}' } },
    },
    open: { command: 'page.panel.open', input: { kind: 'questions.questions', params: { thread: '{threadId}', item: '{id}' } } },
  },
  // What still waits first; what was answered and every question a press away, the panel's own filters in small.
  tabs: [
    { value: 'unanswered', label: 'Unanswered', list: 'unanswered' },
    { value: 'answered', label: 'Answered', list: 'answered' },
    { value: 'all', label: 'All', list: 'listed' },
  ],
  actions: [
    {
      id: 'open-questions',
      title: 'See all questions',
      icon: 'list',
      command: 'page.panel.open',
      input: { kind: 'questions.questions', params: { thread: '{threadId}' } },
      // The header's quiet icon verb (owner 2026-12-19: a row of its own under the tabs read as content). No places menu:
      // a caret beside it read as an unlabelled button.
      places: false,
      quiet: true,
      head: true,
    },
  ],
} satisfies UiContribution

/** A question's row is its card's own: what was asked and where it stands, never the call's name and raw input. */
export const askToolView = {
  _tag: 'ToolView',
  plugin: 'agent-loop',
  id: 'agent-loop.view.questions.ask',
  tool: 'questions.ask',
  label: 'Ask',
  row: 'hidden',
} satisfies UiContribution

/** A compaction while it runs, as the Working card names it: "Waiting for · Shortening this thread · 1m 12s". */
export const compactToolView = {
  _tag: 'ToolView',
  plugin: 'agent-loop',
  id: 'agent-loop.view.context.compact',
  tool: 'context.compact',
  label: 'Shortening this thread',
} satisfies UiContribution

/**
 * The card under a `questions.ask` row: the question and the composer the Questions panel draws (`src/ui/question-card.ts`).
 * Claude Code's own AskUserQuestion row reads and carries the same bare Ask row and card, so its timeline has one row.
 */
export const questionTimelineCard = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'timeline.card:questions.ask',
  id: 'questions.card',
  title: 'Question',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/question-card' },
} satisfies UiContribution

/**
 * The questions a run or a subagent is parked on, whole on the composer in every mode (RM-1, plans/work/web-thread-ux.md;
 * t3code's pending-input banner, dshfiles' form over the composer).
 */
export const questionDockItem = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'thread.composer.dock',
  id: 'questions.dock',
  rank: 450,
  // A new thread asked nothing yet: its page neither draws the dock nor loads the card (`threadScope`, thread-regions.ts).
  when: [{ param: 'scope', not: 'draft' }],
  title: 'Questions',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/question-card' },
} satisfies UiContribution

/**
 * What a thread that only reads says above its composer: pending, with who can still change files and the stop, then on.
 * Never folded away: until it is on, the lock does not hold yet.
 */
export const onlyReadsDockItem = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'thread.composer.dock',
  id: 'only-reads',
  rank: 460,
  // A new thread has no setting of its own and started nobody.
  when: [{ param: 'scope', not: 'draft' }],
  title: 'Only reads',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/only-reads' },
} satisfies UiContribution

/** The questions nobody waits for, answered in Status: the same form, among the bands that fold into the thread's one line. */
export const questionStatusItem = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'thread.composer.dock',
  id: 'questions.status',
  rank: 450,
  folds: true,
  asks: true,
  when: [{ param: 'scope', not: 'draft' }],
  title: 'Questions to answer later',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/question-status' },
} satisfies UiContribution

/**
 * What waits for the person's answer, as one line among the rows Status opens (owner 2026-12-29: "shouldnt the stuff to
 * answer be there too?"): the questions and visual reviews of this thread, and apart how many wait in other threads. A
 * press opens the Questions or the Visual reviews panel on them. Nothing waiting draws nothing. Above the questions' form
 * (450), which holds the ones answered here.
 */
export const questionWaitingItem = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'thread.composer.dock',
  id: 'questions.waiting',
  rank: 440,
  folds: true,
  when: [{ param: 'scope', not: 'draft' }],
  title: 'To answer',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/question-waiting' },
} satisfies UiContribution

/** What that row says while it is folded: a question is a named action the person has not taken (RM-4). */
export const questionBand = {
  _tag: 'ThreadBand',
  plugin: 'agent-loop',
  id: 'questions',
  title: 'Questions',
  rank: 50,
  query: { operation: 'questions.pending', input: { threadId: '{threadId}' }, watch: 'questions.watch', watchSnapshot: false },
  // A visual review is counted by its own band.
  needs: [{ where: { field: 'detached', equals: true }, unless: { field: 'review' }, text: ['{count|plural:question|questions} to answer'] }],
} satisfies UiContribution

/** The visual reviews that wait, while Status is folded: open, their own line there carries the number (`review-group.ts`). */
export const reviewBand = {
  _tag: 'ThreadBand',
  plugin: 'agent-loop',
  id: 'reviews',
  title: 'Visual reviews',
  rank: 51,
  query: { operation: 'questions.pending', input: { threadId: '{threadId}' }, watch: 'questions.watch', watchSnapshot: false },
  foldedOnly: true,
  needs: [{ where: { field: 'review' }, text: ['{count|plural:visual review|visual reviews} to answer'] }],
} satisfies UiContribution

/**
 * What the To answer row says while it is folded, for what waits in other threads only: this thread's own questions and
 * reviews are said by the two bands above. Without it the one line would say nothing when only other threads wait.
 */
export const waitingBand = {
  _tag: 'ThreadBand',
  plugin: 'agent-loop',
  id: 'waiting',
  title: 'To answer',
  rank: 52,
  // Every question that waits on the person, not this thread's alone: the count is of the other threads.
  query: { operation: 'questions.waiting', input: { threadId: '{threadId}' }, watch: 'questions.watch', watchInput: {}, watchSnapshot: false },
  foldedOnly: true,
  // The number a band counts is the first one a `|plural` writes: both forms are the same so the total is that number.
  needs: [
    {
      when: { field: 'elsewhere.threads' },
      text: ['{elsewhere.total|plural:to answer|to answer} in {elsewhere.threads|plural:other thread|other threads}'],
    },
    { when: { field: 'elsewhere.total' }, text: ['{elsewhere.total|plural:to answer|to answer} outside a thread'] },
  ],
} satisfies UiContribution

/**
 * What the queue says while it is folded into the thread's one line (`core:queue` is the thread panel's own item): a
 * message that was not sent first, else how many wait. Last of the counts, the one a narrow line keeps.
 */
export const queueBand = {
  _tag: 'ThreadBand',
  plugin: 'agent-loop',
  id: 'queue',
  title: 'Queue',
  rank: 900,
  query: { operation: 'agent.queue.list', input: { threadId: '{threadId}' } },
  list: 'messages',
  failed: [{ where: { field: 'state', equals: 'failed' }, text: ['{count|plural:queued message|queued messages} not sent'] }],
  needs: [{ where: { field: 'state', equals: 'uncertain' }, text: ['{count|plural:queued message|queued messages} to check'] }],
  counts: [{ text: ['{count} queued'] }],
} satisfies UiContribution

export const askUserQuestionView = {
  _tag: 'ToolView',
  plugin: 'agent-loop',
  id: 'agent-loop.view.ask-user-question',
  tool: 'AskUserQuestion',
  label: 'Ask',
  row: 'hidden',
} satisfies UiContribution

export const askUserQuestionTimelineCard = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'timeline.card:AskUserQuestion',
  id: 'questions.card.ask-user-question',
  title: 'Question',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/question-card' },
} satisfies UiContribution

/** The reminder the loop posts when its runtime context changed: one quiet "Context updated" row, not its raw text. */
export const contextUpdatedRow = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'timeline.part:agent-loop.context-injection',
  id: 'agent-loop.context-updated',
  title: 'Context updated',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/context-row' },
} satisfies UiContribution

/**
 * The answers a person gave, as one record in place of the text the agent reads: answers in a row are one record, and
 * those sent before they had a part of their own are known by their text.
 */
export const answersRecordItem = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: `timeline.part:${QuestionAnswers.partKind}`,
  id: 'questions.answers',
  title: 'Answers',
  group: true,
  fromText: QuestionAnswers.oldText,
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/answers-record' },
} satisfies UiContribution

/**
 * What a subagent asks the agent of this thread, as a card in place of the text that agent reads; the ones sent before
 * the questions had a part of their own are known by their text.
 */
export const subagentQuestionItem = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: `timeline.part:${SubagentQuestions.partKind}`,
  id: 'questions.subagent',
  title: 'Subagent question',
  fromText: SubagentQuestions.oldText,
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/subagent-question' },
} satisfies UiContribution

/**
 * The open thread's share of the context window, and of its input the provider cache served, on a terminal status line.
 * Whole percents: a decimal costs two columns nobody acts on, and at 80 columns the chip dropped from the line. A window
 * share that rounds to 0% draws nothing, so an idle fresh thread shows no number to act on. Offered off (owner
 * 2026-12-17): the composer's meter already shows both shares under the thread, so a bar adds it back only on request.
 */
export const contextStatusItem = {
  _tag: 'StatusItem',
  plugin: 'agent-loop',
  id: 'context',
  title: 'Context',
  icon: 'gauge',
  query: { operation: 'agent.context', input: { threadId: '{threadId}', summary: true }, field: 'window.percent' },
  label: ['ctx {window.percent}% · cache {cache.hitPercent}%', 'ctx {window.percent}%'],
  hiddenByDefault: true,
} satisfies UiContribution

/** The line under each finished agent turn (`turnSummary.footer`). */
export const turnFooter = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'timeline.turn.footer',
  id: 'turn-summary.footer',
  title: 'Turn summary',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/turn-footer' },
} satisfies UiContribution

/** How long each tool call took, beside its row (`turnSummary.toolTiming`). */
export const toolTimingMeta = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'timeline.tool.meta',
  id: 'turn-summary.tool-meta',
  title: 'Tool timing',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/tool-meta' },
} satisfies UiContribution

/**
 * DSH's Working row, the top of the stack above the composer: what the running turn does now, its time and its steps.
 * First on the Working line (`thread.composer.working`), which the thread panel draws only while a turn works, with
 * that turn as `runId`. The subagents have a row of their own under it (`delegation.subagents`, in the dock).
 */
export const liveWorkItem = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'thread.composer.working',
  id: 'agent-loop.live-work',
  rank: 50,
  title: 'Working',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/live-work' },
} satisfies UiContribution

/**
 * What the thread waits on, under its Working row (the turn's live view, `timeline.turn.live`): the running processes
 * the thread owns, a host-attributed test runner or harness, background commands, running subagents and remote test
 * runs, each with its clock and a press that opens it. The same island as the composer's Working row (`live-work.ts`),
 * which branches on the slot's params: the timeline's `turn: running` picks the live list.
 */
export const turnWorkItem = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'timeline.turn.live',
  id: 'agent-loop.turn-work',
  rank: 50,
  title: 'Running work',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/live-work' },
} satisfies UiContribution

/**
 * The tool the turn runs now, first in the composer's end group (this, more, the model, the context ring, Send): its label
 * and clock change width on every tick, and the group is pinned right, so only the free space to its left moves.
 */
export const runningToolItem = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'thread.composer.end',
  id: 'agent-loop.running-tool',
  rank: 50,
  title: 'Running tool',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/running-tool' },
} satisfies UiContribution

/**
 * The composer's `@` lists the agents the Agents panel shows (`available` not false: a CLI agent whose CLI this machine
 * lacks is left out of both), minus the ones disabled there; each row wears its agent's glyph. In a thread another
 * installation hosts and shares to write in, that installation's agents join the list by identity (`scout@<did>`, M54),
 * and a chip naming one reads it back from that installation.
 */
export const agentsMentionSource = {
  _tag: 'MentionSource',
  plugin: 'agent-loop',
  id: 'agent-loop.agents',
  kind: 'agent',
  title: 'Agents',
  icon: 'bot',
  iconField: 'glyph',
  rank: 40,
  operation: 'agents.list',
  input: { thread: '{threadId}' },
  target: 'id',
  // The Agents panel's row: its name, its @handle beside it, then its description.
  label: ['{name}', '{id}'],
  handle: ['@{id}'],
  detail: ['{description}'],
  search: ['{id} {name} {description}'],
  skip: [
    { field: 'enabled', equals: false },
    { field: 'available', equals: false },
  ],
  chip: {
    // The targets ride along: one naming another installation's agent is read back from that installation.
    read: { operation: 'agents.list', input: { agents: '{targets}' }, match: 'id' },
    label: ['{name}', '{id}'],
    prefix: '@',
    card: ['{description}', '{model}'],
    tone: 'tone',
    glyph: 'glyph',
  },
} satisfies UiContribution

const takesNothing = PageCommands.input(Schema.Struct({}))

/**
 * Approves the call the focused thread's run waits on, as the run card's Approve does: bound to the call the card shows
 * (M6), once per press however often it is retried. The shell's id from before it moved here stays an alias.
 */
export const approveCommand = {
  _tag: 'PageCommand',
  plugin: 'agent-loop',
  id: 'page.agentloop.approve',
  aliases: ['page.approval.approve'],
  title: 'Approve the pending tool call',
  description: "Approves the tool call the focused thread's run waits on, as its Approve button does. Runs only when the person asked.",
  input: takesNothing,
  authority: 'human',
  when: 'approval',
  run: {
    _tag: 'Operation',
    operation: 'runs.approve',
    input: { runId: '{run.id}', approval: '{run.approval}', request: '{run.request}', idempotencyKey: '{run.intent}' },
  },
  palette: [{ label: 'Approve pending tool call', icon: 'check', keywords: 'allow accept', input: {} }],
} satisfies UiContribution

/** Approves the waiting call and lets the same tool run unasked in this thread (D49), as Allow for this thread does. */
export const rememberCommand = {
  _tag: 'PageCommand',
  plugin: 'agent-loop',
  id: 'page.agentloop.remember',
  aliases: ['page.approval.remember'],
  title: 'Allow the pending tool for this thread',
  description:
    "Approves the tool call the focused thread's run waits on and lets the same tool run unasked in this thread for the rest of your turns, as its Allow for this thread button does. Runs only when the person asked.",
  input: takesNothing,
  authority: 'human',
  when: 'approval',
  run: {
    _tag: 'Operation',
    operation: 'runs.approve',
    input: { runId: '{run.id}', approval: '{run.approval}', request: '{run.request}', remember: 'thread', idempotencyKey: '{run.intent}' },
  },
  palette: [{ label: 'Allow pending tool for this thread', icon: 'shield', keywords: 'approve always remember', input: {} }],
} satisfies UiContribution

/** Rejects the waiting call, as the run card's Reject does; the run goes on without it. */
export const rejectCommand = {
  _tag: 'PageCommand',
  plugin: 'agent-loop',
  id: 'page.agentloop.reject',
  aliases: ['page.approval.reject'],
  title: 'Reject the pending tool call',
  description:
    "Rejects the tool call the focused thread's run waits on, as its Reject button does; the run goes on without it. Runs only when the person asked.",
  input: takesNothing,
  authority: 'human',
  when: 'approval',
  run: {
    _tag: 'Operation',
    operation: 'runs.reject',
    input: { runId: '{run.id}', approval: '{run.approval}', reason: 'rejected in the command palette', idempotencyKey: '{run.intent}' },
  },
  palette: [{ label: 'Reject pending tool call', icon: 'close', keywords: 'deny decline', input: {} }],
} satisfies UiContribution

/** Stops the focused thread's running turn, as Stop does. */
export const interruptCommand = {
  _tag: 'PageCommand',
  plugin: 'agent-loop',
  id: 'page.agentloop.interrupt',
  aliases: ['page.run.interrupt'],
  title: 'Stop the turn',
  description: "Stops the focused thread's running turn, as Stop does. Runs only when the person asked.",
  input: takesNothing,
  authority: 'human',
  when: 'running',
  run: { _tag: 'Operation', operation: 'agent.interrupt', input: { runId: '{run.id}' } },
  palette: [{ label: 'Stop turn', icon: 'stop', keywords: 'stop cancel', input: {} }],
} satisfies UiContribution

/**
 * The page event `page.agentloop.review.open` sends, as a `PageEvent` run: the page's own opener shows the review in this
 * page and never in another page or device an agent's call might reach (`ui/review-opener.ts`).
 */
export const reviewOpenEvent = 'notre:agentloop.review.open'

/** What `page.agentloop.review.open` takes: the thread whose card draws the review, and the question it is about. */
export const ReviewOpenInput = Schema.Struct({
  threadId: Schema.String.annotate({ description: 'The thread the question was asked in: its card draws the visual review over it.' }),
  questionId: Schema.String.annotate({ description: 'The question to show the visual review of (`questions.get` answers it in full).' }),
})

/**
 * The visual review opened from outside the card that asks it: an inbox row's Open, a notification, the palette. It shows
 * the thread the question belongs to with the review over it, so Back, Close and its last screen leave the person there,
 * and a question answered meanwhile opens the thread and says nothing is left to look at. `PageEvent`: the page's own
 * opener (`ui/review-opener.ts`) shows it in this page, never in another page or device.
 */
export const reviewOpenCommand = {
  _tag: 'PageCommand',
  plugin: 'agent-loop',
  id: 'page.agentloop.review.open',
  title: 'Open a visual review over its thread',
  description:
    'Shows a visual review over the thread its question belongs to, at its first change not answered yet, as its own Look does: Back, Close and its last page come back to that thread, and answers are saved one change at a time (`questions.mark`). A question already answered opens its thread and says so. Runs only when the person asked.',
  input: PageCommands.input(ReviewOpenInput),
  authority: 'any',
  run: { _tag: 'PageEvent', event: reviewOpenEvent, input: { threadId: '{input.threadId}', questionId: '{input.questionId}' } },
} satisfies UiContribution

/**
 * The page's own opener for a review asked for from elsewhere (`ui/review-opener.ts`, `shell.overlays`): it hears
 * `page.agentloop.review.open`, names the review in the address bar and brings its thread into view. It draws nothing and
 * loads only when the page draws the overlays, so the review's own code stays out of the first page load.
 */
export const reviewOpenerItem = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'shell.overlays',
  id: 'agent-loop.review-opener',
  title: 'Visual review opener',
  rank: 900,
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/review-opener' },
} satisfies UiContribution
