import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Deferred, Effect, Schema, Stream } from 'effect'
import { ContextCards } from '../src/context-cards.ts'
import { uiContextCards } from '../src/context-cards.ts'
import { contributeUi } from '../src/ui.ts'
import { UiContribution } from '../src/ui-contribution.ts'
import { uiHostPlugin } from '../src/ui-host.ts'

/**
 * A card of the thread's context column as data (golden rule 16, owner round 39): a query, when the card has something
 * to say, when it needs the person, the rows and actions a generic renderer draws, and the one line a phone's strip
 * shows. The web column, the phone strip and `notre ui context-cards` all read the same evaluated cards.
 */

const checks = {
  _tag: 'ContextCard',
  plugin: 'project-checks',
  id: 'checks',
  title: 'Checks',
  rank: 500,
  query: { operation: 'checks.done', input: { threadId: '{threadId}' } },
  has: { field: 'run' },
  needs: { field: 'run.status', equals: 'failed', reason: ['{run.summary}'] },
  summary: ['{run.summary}'],
  rows: { list: 'run.results', label: ['{label}'], state: 'status', open: { command: 'page.panel.open', input: { kind: 'checks', run: '{checkId}' } } },
  actions: [{ id: 'rerun', title: 'Run again', command: 'page.projectchecks.run', input: {}, when: { field: 'run' } }],
} as const

const decode = Schema.decodeUnknownResult(UiContribution)

describe('ContextCard', () => {
  // r54 (Linear's issue properties, GitHub's PR sidebar): a value reads as a name, the whole path rides its tooltip and
  // its copy, and a count opens the view that lists it.
  it("fills a fact's tooltip, its copy text and the command its press runs", () => {
    const card = {
      _tag: 'ContextCard',
      plugin: 'host-open',
      id: 'where',
      title: 'Where',
      query: { operation: 'host.where' },
      summary: ['{label}'],
      facts: [
        { label: 'Folder', value: ['{label}'], tip: ['{folder}'], copy: ['{folder}'] },
        { label: 'Files', value: ['{files}'], open: { command: 'page.panel.open', input: { kind: 'review', params: { threadId: '{threadId}' } } } },
      ],
    } as const
    assert.strictEqual(decode(card)._tag, 'Success')
    const view = ContextCards.view({
      card,
      answer: { label: 'notrecode workspace', folder: '/w/notrecode-threads/thread-1', files: 3 },
      threadId: 't1',
      now: 0,
    })
    assert.deepStrictEqual(view?.facts, [
      { label: 'Folder', value: 'notrecode workspace', icon: null, tip: '/w/notrecode-threads/thread-1', copy: '/w/notrecode-threads/thread-1', open: null },
      {
        label: 'Files',
        value: '3',
        icon: null,
        tip: null,
        copy: null,
        open: { command: 'page.panel.open', input: { kind: 'review', params: { threadId: 't1' } } },
      },
    ])
  })

  // Owner 2026-12-17 ("To land 0 into main" read as noise): a fact says what holds, and an action can be a fact's own.
  it('draws a fact only while its test holds, and names the fact an action belongs to', () => {
    const card = {
      _tag: 'ContextCard',
      plugin: 'workspace',
      id: 'changes',
      title: 'Changes',
      query: { operation: 'workspaces.changes' },
      summary: ['{ahead}'],
      facts: [
        { label: 'To land', value: ['{ahead|plural:revision|revisions} into {base}'], when: { field: 'ahead' } },
        { label: 'To land', value: ['Up to date with {base}'], when: { field: 'ahead', equals: 0 } },
        { label: 'Folder', value: ['{base}'] },
      ],
      actions: [
        { id: 'open', title: 'Open in editor', command: 'page.hostopen.open', input: {}, beside: 'Folder' },
        { id: 'land', title: 'Land', command: 'page.workspace.land', input: {}, head: true },
      ],
    } as const
    assert.strictEqual(decode(card)._tag, 'Success')
    const shown = (ahead: number) => ContextCards.view({ card, answer: { ahead, base: 'main' }, threadId: 't1', now: 0 })
    assert.deepStrictEqual(
      shown(0)?.facts.map(fact => fact.value),
      ['Up to date with main', 'main'],
    )
    assert.deepStrictEqual(
      shown(2)?.facts.map(fact => fact.value),
      ['2 revisions into main', 'main'],
    )
    assert.deepStrictEqual(
      shown(2)?.actions.map(action => [action.id, action.beside, action.head]),
      [
        ['open', 'Folder', undefined],
        ['land', undefined, true],
      ],
    )
  })

  // r116 (council round 1): a count reads in the words that agree with it, and the work a row names is a link it presses.
  it('writes a count with the form that agrees with it, and fills a row link from the row', () => {
    const card = {
      _tag: 'ContextCard',
      plugin: 'agent-loop',
      id: 'questions',
      title: 'Questions',
      query: { operation: 'questions.board', input: { threadId: '{threadId}' } },
      needs: { field: 'counts.needsYou', reason: ['{counts.needsYou|plural:question waits|questions wait}'] },
      summary: ['{counts.answered} answered'],
      rows: {
        list: 'card',
        label: ['{text}'],
        detail: ['{detail}'],
        links: {
          list: 'link',
          label: ['{kind} {value}'],
          command: 'page.panel.open',
          input: { kind: 'vcs-history', params: { threadId: '{threadId}', revision: '{value}' } },
        },
      },
    } as const
    assert.strictEqual(decode(card)._tag, 'Success')
    const board = (needsYou: number) => ({
      counts: { needsYou, answered: 1 },
      card: [
        { text: 'Keep the old API?', detail: '→ no', link: { kind: 'commit', value: '940b0ff3' } },
        { text: 'Rename the package?', detail: 'Withdrawn', link: null },
      ],
    })
    const one = ContextCards.view({ card, answer: board(1), threadId: 't1', now: 0 })
    const two = ContextCards.view({ card, answer: board(2), threadId: 't1', now: 0 })
    assert.strictEqual(one?.needs, '1 question waits')
    assert.strictEqual(two?.needs, '2 questions wait')
    assert.deepStrictEqual(one?.rows[0]?.links, [
      {
        label: 'commit 940b0ff3',
        command: 'page.panel.open',
        input: { kind: 'vcs-history', params: { threadId: 't1', revision: '940b0ff3' } },
      },
    ])
    assert.deepStrictEqual(one?.rows[1]?.links, [], 'a row with no link draws none')
  })

  it("fills a row's actions from the row itself, with the column's thread winning", () => {
    const card = {
      _tag: 'ContextCard',
      plugin: 'triggers',
      id: 'automations',
      title: 'Automations',
      query: { operation: 'triggers.list', input: { threadId: '{threadId}', enabled: true } },
      summary: ['{count|plural:automation|automations}'],
      rows: {
        label: ['{title}'],
        actions: [
          { id: 'run', title: 'Run now', command: 'page.triggers.run', input: { triggerId: '{id}', threadId: '{threadId}' } },
          { id: 'cancel', title: 'Cancel', command: 'page.triggers.cancel', input: { triggerId: '{id}' }, when: { field: 'cancellable' } },
        ],
      },
    } as const
    assert.strictEqual(decode(card)._tag, 'Success')
    const view = ContextCards.view({
      card,
      answer: [
        { id: 'w1', title: 'Check the deploy', threadId: 'not-this-one', cancellable: true },
        { id: 'w2', title: 'Weekday triage', cancellable: false },
      ],
      threadId: 't1',
      now: 0,
    })
    assert.strictEqual(view?.summary, '2 automations')
    assert.deepStrictEqual(
      view?.rows.map(row => row.actions),
      [
        [
          {
            id: 'run',
            title: 'Run now',
            icon: null,
            command: 'page.triggers.run',
            input: { triggerId: 'w1', threadId: 't1' },
            primary: false,
            places: true,
            quiet: false,
          },
          {
            id: 'cancel',
            title: 'Cancel',
            icon: null,
            command: 'page.triggers.cancel',
            input: { triggerId: 'w1' },
            primary: false,
            places: true,
            quiet: false,
          },
        ],
        [
          {
            id: 'run',
            title: 'Run now',
            icon: null,
            command: 'page.triggers.run',
            input: { triggerId: 'w2', threadId: 't1' },
            primary: false,
            places: true,
            quiet: false,
          },
        ],
      ],
    )
    assert.isUndefined(
      ContextCards.view({ card: { ...card, rows: { ...card.rows, actions: [] } }, answer: [{ id: 'w1', title: 'x' }], threadId: 't1', now: 0 })?.rows[0]
        ?.actions,
      'a row with no actions keeps the old shape',
    )
  })

  it('is a UI contribution any client decodes', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(checks), checks)
  })

  it('names a query, a summary and page commands', () => {
    assert.isTrue(decode({ ...checks, summary: [] })._tag === 'Failure', 'a card has a summary line')
    assert.isTrue(decode({ ...checks, query: { operation: '' } })._tag === 'Failure', 'a card reads a query')
    assert.isTrue(
      decode({ ...checks, actions: [{ id: 'x', title: 'X', command: 'checks.run', input: {} }] })._tag === 'Failure',
      'an action runs a page.* command',
    )
    assert.isTrue(
      decode({ ...checks, settled: { field: 'run.status', equals: 'passed', as: 'answered' } })._tag === 'Success',
      'a card may declare when it is done',
    )
    assert.isTrue(decode({ ...checks, settled: { field: 'run.status', as: 'done ✓' } })._tag === 'Failure', 'how it is done is a declared word, not free text')
  })

  it('carries settled only while its test holds', () => {
    const card = { ...checks, settled: { field: 'run.status', equals: 'passed', as: 'answered' as const } }
    const run = { status: 'passed', summary: '2 passed' }
    assert.strictEqual(ContextCards.view({ card, answer: { run }, threadId: 't1', now: 0 })?.settled, 'answered')
    assert.strictEqual(ContextCards.view({ card, answer: { run: { ...run, status: 'failed' } }, threadId: 't1', now: 0 })?.settled, undefined)
  })

  it('shows only with content, says why it needs the person, and fills its rows and actions', () => {
    const failed = {
      run: {
        status: 'failed',
        summary: '1 of 2 failed',
        results: [
          { checkId: 'lint', label: 'Lint', status: 'passed' },
          { checkId: 'test', label: 'Test', status: 'failed' },
        ],
      },
    }
    const view = ContextCards.view({ card: checks, answer: failed, threadId: 't1', now: 0 })
    assert.strictEqual(view?.id, 'project-checks.checks')
    assert.strictEqual(view?.needs, '1 of 2 failed')
    assert.strictEqual(view?.summary, '1 of 2 failed')
    assert.deepStrictEqual(
      view?.rows.map(row => [row.label, row.state, row.open?.input]),
      [
        ['Lint', 'passed', { kind: 'checks', run: 'lint' }],
        ['Test', 'failed', { kind: 'checks', run: 'test' }],
      ],
    )
    assert.deepStrictEqual(view?.facts, [])
    const branch = ContextCards.view({
      card: {
        ...checks,
        facts: [
          { label: 'Branch', value: ['{branch}'], tip: ['{remote}/{branch}'] },
          { label: 'Ahead', value: ['{ahead} to land'] },
          { label: 'Folder', value: ['{name}'], tip: ['{path}'] },
        ],
      },
      answer: { ...failed, branch: 'main', name: 'postplan own workspace', path: '/srv/postplan-threads/thread-t1' },
      threadId: 't1',
      now: 0,
    })
    // A fact's tooltip carries what its short value leaves out (a folder's full path); none when its template is unfilled.
    assert.deepStrictEqual(
      branch?.facts,
      [
        { label: 'Branch', value: 'main', tip: null, icon: null, copy: null, open: null },
        { label: 'Folder', value: 'postplan own workspace', tip: '/srv/postplan-threads/thread-t1', icon: null, copy: null, open: null },
      ],
      'a fact whose value is missing is left out',
    )
    assert.deepStrictEqual(
      ContextCards.view({
        card: { ...checks, actions: [{ id: 'rerun', title: 'Run again', command: 'page.projectchecks.run', input: {}, primary: true }] },
        answer: failed,
        threadId: 't1',
        now: 0,
      })?.actions.map(action => action.primary),
      [true],
      'an action may say it is the card’s main verb',
    )
    assert.deepStrictEqual(
      view?.actions.map(action => action.id),
      ['rerun'],
    )
    const passed = ContextCards.view({ card: checks, answer: { run: { ...failed.run, status: 'passed', summary: '2 passed' } }, threadId: 't1', now: 0 })
    assert.strictEqual(passed?.needs, null, 'a passing run needs nobody')
    assert.strictEqual(ContextCards.view({ card: checks, answer: { run: null }, threadId: 't1', now: 0 }), null, 'no run: no card')
  })

  it("fills an action's input from the answer, so a button decides the row the card is about", () => {
    const view = ContextCards.view({
      card: {
        ...checks,
        actions: [
          { id: 'rerun', title: 'Run again', command: 'page.projectchecks.run', input: { check: '{run.checkId}', thread: '{threadId}', gone: '{run.none}' } },
        ],
      },
      answer: { run: { checkId: 'c7', status: 'failed', summary: 'failed', threadId: 'not-this-one' }, threadId: 'not-this-one' },
      threadId: 't1',
      now: 0,
    })
    assert.deepStrictEqual(view?.actions[0]?.input, { check: 'c7', thread: 't1' }, "the column's thread wins over an answer field of that name")
  })

  it('draws a rule with a label before a row that opens a group, and dates a since marker', () => {
    const questions = {
      _tag: 'ContextCard',
      plugin: 'agent-loop',
      id: 'questions',
      title: 'Questions',
      query: { operation: 'questions.board', input: { threadId: '{threadId}' } },
      summary: ['{counts.answered} answered'],
      delta: { list: 'rows', at: 'updatedAt', label: ['New since {sinceDay}'] },
      rows: {
        list: 'card',
        label: ['{text}'],
        detail: ['{cardDetail}'],
        value: ['{age}'],
        divider: { field: 'latestAnswer', label: ['Latest answer'] },
        newer: 'updatedAt',
      },
    } as const
    // Fixed stamps, not the wall clock: the delta's day text is the only part that reads it, and it is asserted loosely.
    const at = 1_700_000_000_000
    const answer = {
      counts: { answered: 1 },
      rows: [
        { text: 'Ship the composer behind a flag?', cardDetail: '', age: '2m', latestAnswer: false, updatedAt: at },
        { text: 'Keep the old API?', cardDetail: '→ no', age: '1h', latestAnswer: true, updatedAt: at + 1_000 },
      ],
      card: [
        { text: 'Ship the composer behind a flag?', cardDetail: '', age: '2m', latestAnswer: false, updatedAt: at },
        { text: 'Keep the old API?', cardDetail: '→ no', age: '1h', latestAnswer: true, updatedAt: at + 1_000 },
      ],
    }
    const view = ContextCards.view({ card: questions, answer, threadId: 't1', now: at + 60_000, since: at - 1 })
    assert.deepStrictEqual(
      view?.rows.map(row => [row.label, row.detail, row.value, row.divider]),
      [
        ['Ship the composer behind a flag?', null, '2m', null],
        ['Keep the old API?', '→ no', '1h', 'Latest answer'],
      ],
    )
    assert.deepStrictEqual(
      view?.rows.map(row => row.new),
      [true, true],
      'a row changed after the last look carries the dot',
    )
    assert.match(view?.delta ?? '', /^New since \S/)
    assert.strictEqual(ContextCards.view({ card: questions, answer, threadId: 't1', now: 0, since: null })?.delta, null, 'a first visit has no day')
    assert.deepStrictEqual(
      ContextCards.view({ card: questions, answer, threadId: 't1', now: 0, since: null })?.rows.map(row => row.new),
      [false, false],
      'and no row reads as new',
    )
  })

  it('counts what changed since the viewer last read the thread, and says nothing on a first visit', () => {
    const { needs: _needs, ...unneeded } = checks
    const plan = {
      ...unneeded,
      has: { field: 'steps' },
      delta: { list: 'steps', at: 'completedAt', label: ['{count} done since you looked'] },
    } as const
    const answer = { steps: [{ completedAt: 10 }, { completedAt: 30 }, { completedAt: 40 }, { completedAt: null }], run: null }
    assert.strictEqual(ContextCards.view({ card: plan, answer, threadId: 't1', now: 0, since: 20 })?.delta, '2 done since you looked')
    assert.strictEqual(ContextCards.view({ card: plan, answer, threadId: 't1', now: 0, since: 50 })?.delta, null, 'nothing newer')
    assert.strictEqual(ContextCards.view({ card: plan, answer, threadId: 't1', now: 0, since: null })?.delta, null, 'a first visit')
    const run = { ...checks, delta: { at: 'run.startedAt', label: ['New run'] } } as const
    assert.strictEqual(
      ContextCards.view({ card: run, answer: { run: { status: 'passed', summary: 'ok', results: [], startedAt: 30 } }, threadId: 't1', now: 0, since: 20 })
        ?.delta,
      'New run',
    )
  })

  it('says a second count of the same baseline after the first, and alone when only it moved', () => {
    const { needs: _needs, ...unneeded } = checks
    const board = {
      ...unneeded,
      has: { field: 'rows' },
      delta: {
        list: 'card',
        at: 'cardNewAt',
        label: ['{count} new'],
        tip: ['since {sinceDay}'],
        also: { list: 'rows', at: 'othersAnsweredAt', label: ['{count} answered'] },
      },
    } as const
    const answer = { card: [{ cardNewAt: 30 }, { cardNewAt: 40 }], rows: [{ othersAnsweredAt: 35 }, { othersAnsweredAt: 10 }, { othersAnsweredAt: null }] }
    assert.strictEqual(ContextCards.view({ card: board, answer, threadId: 't1', now: 0, since: 20 })?.delta, '2 new · 1 answered')
    const quiet = { card: [{ cardNewAt: 10 }], rows: [{ othersAnsweredAt: 35 }] }
    const alone = ContextCards.view({ card: board, answer: quiet, threadId: 't1', now: 0, since: 20 })
    assert.strictEqual(alone?.delta, '1 answered', 'only the second count moved')
    assert.match(alone?.deltaTip ?? '', /^since \S/u, 'and the anchor still names the baseline')
    assert.strictEqual(ContextCards.view({ card: board, answer: quiet, threadId: 't1', now: 0, since: 50 })?.delta, null, 'nothing newer')
  })

  it('fills the query input with the thread and the time the viewer last read it', () => {
    const delta = { ...checks, query: { operation: 'x', input: { threadId: '{threadId}', since: '{since}' } } }
    assert.deepStrictEqual(ContextCards.input({ card: delta, threadId: 't1', since: 42 }), { threadId: 't1', since: 42 })
    assert.deepStrictEqual(ContextCards.input({ card: delta, threadId: 't1', since: null }), { threadId: 't1' })
    const nested = { ...checks, query: { operation: 'x', input: { params: { threadId: '{threadId}' } } } }
    assert.deepStrictEqual(ContextCards.input({ card: nested, threadId: 't1', since: null }), { params: { threadId: 't1' } })
  })
})

/** The read every client shares (`ContextCards.read`), on a real kernel: `ui.contributions`, then each card's query. */
describe('reading the context cards', () => {
  const plan = defineOperation({
    id: 'demo.plan',
    kind: 'query',
    description: 'A plan.',
    input: Schema.Struct({ threadId: Schema.String }),
    output: Schema.Struct({ threadId: Schema.String, label: Schema.String, blocked: Schema.Boolean }),
  })
  const none = defineOperation({ id: 'demo.none', kind: 'query', description: 'Nothing.', input: Schema.Struct({}), output: Schema.Array(Schema.String) })
  const cards: ReadonlyArray<UiContribution> = [
    {
      _tag: 'ContextCard',
      plugin: 'demo',
      id: 'where',
      title: 'Where',
      rank: 100,
      query: { operation: 'demo.plan', input: { threadId: '{threadId}' } },
      summary: ['{threadId}'],
    },
    {
      _tag: 'ContextCard',
      plugin: 'demo',
      id: 'plan',
      title: 'Plan',
      rank: 400,
      query: { operation: 'demo.plan', input: { threadId: '{threadId}' } },
      needs: { field: 'blocked', reason: ['Blocked: {label}'] },
      summary: ['{label}'],
    },
    { _tag: 'ContextCard', plugin: 'demo', id: 'broken', title: 'Broken', query: { operation: 'demo.off' }, summary: ['never'] },
    { _tag: 'ContextCard', plugin: 'demo', id: 'empty', title: 'Empty', query: { operation: 'demo.none' }, summary: ['never'] },
  ]
  const demo = definePlugin({
    id: 'demo',
    version: '1.0.0',
    operations: [plan, none],
    setup: Effect.succeed([
      contributeUi({ plugin: 'demo', entries: cards }),
      contribute(plan).impl({
        name: 'demo',
        strength: 'default',
        run: input => Effect.succeed({ threadId: input.threadId, label: 'Step 2 of 3', blocked: true }),
      }),
    ]),
  })

  const crash = defineOperation({
    id: 'demo.crash',
    kind: 'query',
    description: 'A card query that dies.',
    input: Schema.Struct({ threadId: Schema.String }),
    output: Schema.String,
  })
  const crashing = definePlugin({
    id: 'demo-crash',
    version: '1.0.0',
    operations: [crash],
    setup: Effect.succeed([
      contributeUi({
        plugin: 'demo-crash',
        entries: [
          {
            _tag: 'ContextCard',
            plugin: 'demo-crash',
            id: 'crash',
            title: 'Crash',
            query: { operation: 'demo.crash', input: { threadId: '{threadId}' } },
            summary: ['never'],
          },
        ],
      }),
      // A thread without a workspace is a normal state: `workspace.root` refuses it, and the card layer must not raise it.
      contribute(crash).impl({ name: 'demo-crash', run: () => Effect.die(new Error('workspace.root: no workspace for this thread')) }),
    ]),
  })

  it.effect('puts the cards that need the person first, then by rank, and drops an empty answer and a query nobody serves', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([uiHostPlugin(), demo])
      const read = yield* kernel.invoke(uiContextCards, { threadId: 't9' })
      assert.deepStrictEqual(
        read.map(card => [card.id, card.needs, card.summary]),
        [
          ['demo.plan', 'Blocked: Step 2 of 3', 'Step 2 of 3'],
          ['demo.where', null, 't9'],
        ],
      )
    }).pipe(Effect.scoped),
  )

  const hang = defineOperation({
    id: 'demo.hang',
    kind: 'query',
    description: 'A card query that never answers.',
    input: Schema.Struct({}),
    output: Schema.String,
  })
  const hanging = definePlugin({
    id: 'demo-hang',
    version: '1.0.0',
    operations: [hang],
    setup: Effect.succeed([
      contributeUi({
        plugin: 'demo-hang',
        entries: [{ _tag: 'ContextCard', plugin: 'demo-hang', id: 'hang', title: 'Hang', query: { operation: 'demo.hang' }, summary: ['never'] }],
      }),
      contribute(hang).impl({ name: 'demo-hang', run: () => Effect.never }),
    ]),
  })

  // Live clock: the budget is the input's, so the read answers within it instead of waiting on the hung card. Owner
  // 2026-12-16: a slow query keeps its card with a quiet marker, so the card set never changes with load.
  it.live('keeps a card whose query never answers, marked unread with no words, so the card set stays the same', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([uiHostPlugin(), demo, hanging])
      const read = yield* kernel.invoke(uiContextCards, { threadId: 't9', timeoutMillis: 50 })
      assert.deepStrictEqual(
        read.map(card => [card.id, card.summary, card.unread ?? false]),
        [
          ['demo.plan', 'Step 2 of 3', false],
          ['demo.where', 't9', false],
          // Marked, so a client keeps the card's last view instead of a header that contradicts its own body.
          ['demo-hang.hang', null, true],
        ],
      )
    }).pipe(Effect.scoped),
  )

  // 2026-12-20: the Where card's editor detection and the Changes card's `jj log` fill their cache only when they finish.
  // Interrupted at the budget, they started cold on every read, so the card stayed unread and the column re-read all its
  // cards every 10 s (~45 MB of garbage per read on the owner's server).
  it.live('lets a query that runs past the budget finish, and shares it with the reads that ask for it meanwhile', () =>
    Effect.gen(function* () {
      const slow = defineOperation({
        id: 'demo.slow',
        kind: 'query',
        description: 'A cold query.',
        input: Schema.Struct({}),
        output: Schema.Struct({ state: Schema.String }),
      })
      const runs = { started: 0, finished: 0 }
      let warm: { state: string } | undefined
      const release = yield* Deferred.make<void>()
      const finished = yield* Deferred.make<void>()
      const cold = definePlugin({
        id: 'demo-slow',
        version: '1.0.0',
        operations: [slow],
        setup: Effect.succeed([
          contributeUi({
            plugin: 'demo-slow',
            entries: [{ _tag: 'ContextCard', plugin: 'demo-slow', id: 'slow', title: 'Slow', query: { operation: 'demo.slow' }, summary: ['{state}'] }],
          }),
          contribute(slow).impl({
            name: 'demo-slow',
            run: () =>
              warm !== undefined
                ? Effect.succeed(warm)
                : Effect.sync(() => runs.started++).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.andThen(Effect.sync(() => (runs.finished++, (warm = { state: 'warm' })))),
                    Effect.tap(() => Deferred.succeed(finished, undefined)),
                  ),
          }),
        ]),
      })
      const kernel = yield* makeKernel([uiHostPlugin(), cold])
      const read = kernel.invoke(uiContextCards, { threadId: 't9', timeoutMillis: 30 })
      const [first, second] = yield* Effect.all([read, read], { concurrency: 'unbounded' })
      assert.deepStrictEqual(
        [first, second].map(cards => cards.map(card => card.unread ?? false)),
        [[true], [true]],
      )
      yield* Deferred.succeed(release, undefined)
      yield* Deferred.await(finished)
      const after = yield* read
      assert.deepStrictEqual(
        after.map(card => [card.summary, card.unread ?? false]),
        [['warm', false]],
      )
      assert.deepStrictEqual(runs, { started: 1, finished: 1 }, 'one cold run for both reads, finished past the budget')
    }).pipe(Effect.scoped),
  )

  it.effect('drops a card whose query dies instead of failing the whole column', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([uiHostPlugin(), demo, crashing])
      const read = yield* kernel.invoke(uiContextCards, { threadId: 't9' })
      assert.deepStrictEqual(
        read.map(card => card.id),
        ['demo.plan', 'demo.where'],
        'the cards that answered are drawn, and the one that died is left out',
      )
    }).pipe(Effect.scoped),
  )
})

describe('ContextCards.changes', () => {
  // Owner 2026-12-17 (follow-up c): a draft annotation added shows its card at once, not on the column's 30 s timer.
  // 2026-12-19: a watch opens with the state the column has just read (`inbox.watch`'s snapshot): passed on, each thread
  // tab read `ui.contextCards` again half a second after mounting.
  it.effect("emits a card's id on each event of its declared watch after the state it opens with, with the card's own query input", () =>
    Effect.gen(function* () {
      const watched = { ...checks, id: 'watched', query: { operation: 'checks.done', input: { threadId: '{threadId}' }, watch: 'checks.watch' } }
      const inputs: Array<Schema.Json> = []
      const events = yield* ContextCards.changes(
        (operation, input) => {
          inputs.push(input)
          return operation === 'checks.watch' ? Stream.make('opened', 1, 2) : Stream.fail('no such watch')
        },
        [checks, watched, { ...watched, id: 'broken', query: { ...watched.query, watch: 'gone.watch' } }],
        't1',
      ).pipe(Stream.runCollect)
      assert.deepStrictEqual(events, [{ card: 'project-checks.watched' }, { card: 'project-checks.watched' }])
      assert.deepStrictEqual(inputs, [{ threadId: 't1' }, { threadId: 't1' }])
    }),
  )

  it.effect('reads a watch that takes another input than the query with its own, a list filled entry by entry', () =>
    Effect.gen(function* () {
      const inputs: Array<Schema.Json> = []
      const query = { operation: 'checks.done', watch: 'checks.watch', watchInput: { threads: ['{threadId}', '{gone}', 'kept'], limit: 3 } }
      yield* ContextCards.changes(
        (_operation, input) => {
          inputs.push(input)
          return Stream.empty
        },
        [{ ...checks, id: 'watched', query }],
        't1',
      ).pipe(Stream.runDrain)
      assert.deepStrictEqual(inputs, [{ threads: ['t1', 'kept'], limit: 3 }])
    }),
  )
})
