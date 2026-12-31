import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { PlanDefinition, PlanDetail, PlanStepView, PlanSummary } from '../src/contracts.ts'

/**
 * The Plans panel (`plugins/plans/src/ui/plans.ts`): no plan yet, the list in flight, a refused read, and three plans —
 * one waiting at a production gate (opened, with what to read and Approve / Reject), one parked on its round cap
 * (opened, with Give more rounds), one done — on a desktop and on a phone.
 */

const at = 1_796_490_000_000

const summary = (id: string, title: string, state: string, currentStep: string | null, steps: number, minutesAgo: number): PlanSummary => ({
  id,
  threadId: 't1',
  title,
  runId: `run-${id}`,
  owner: 'local',
  createdBy: 'local',
  createdAt: at - 3_600_000,
  updatedAt: at - minutesAgo * 60_000,
  state,
  currentStep,
  steps,
})

const gateRow = summary('p-gate', 'Upgrade the workspace to Effect 4.1', 'waitingApproval', 'deploy', 4, 3)
const parkRow = summary('p-park', 'Port the billing exporter to the new client', 'waiting', 'tests', 3, 26)
const rows = [gateRow, parkRow, summary('p-done', 'Rename the storage adapters', 'completed', null, 2, 180)]

const step = (key: string, title: string, state: PlanStepView['state'], rounds: number, condition: PlanStepView['condition']): PlanStepView => ({
  key,
  title,
  condition,
  state,
  rounds,
  receiptId: null,
  rollback: null,
  decidedBy: null,
  roundTokens: null,
})

const asStep = (view: PlanStepView) => ({ key: view.key, title: view.title ?? view.key, condition: view.condition })

const definitionOf = (title: string, first: PlanStepView, rest: ReadonlyArray<PlanStepView>): PlanDefinition => ({
  title,
  steps: [asStep(first), ...rest.map(asStep)],
})

const detailOf = (row: PlanSummary, run: Partial<PlanDetail['run']>, first: PlanStepView, rest: ReadonlyArray<PlanStepView>): PlanDetail => ({
  plan: {
    id: row.id,
    threadId: row.threadId,
    title: row.title,
    runId: row.runId,
    owner: row.owner,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  },
  run: {
    runId: row.runId,
    kind: 'plan.run',
    threadId: row.threadId,
    state: 'running',
    reason: null,
    pendingApproval: null,
    pendingWait: null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    input: {},
    output: null,
    pin: { identity: 'scene', plugins: ['plans@0.1.0'] },
    activities: [],
    redrives: 0,
    ...run,
  },
  definition: definitionOf(row.title, first, rest),
  steps: [first, ...rest],
})

const gate = detailOf(
  gateRow,
  { state: 'waitingApproval', pendingApproval: { key: 'plan.p-gate.deploy', reason: 'production' } },
  step('bump', 'Bump effect and @effect/* to 4.1', 'done', 1, { _tag: 'Checks', checks: ['typecheck'] }),
  [
    step('migrate', 'Migrate the removed Schema APIs', 'done', 4, { _tag: 'Judge', criteria: 'No call to a removed 4.0 API remains.' }),
    step('tests', 'Make the unit suite pass', 'done', 2, { _tag: 'Checks' }),
    step('deploy', 'Deploy to production', 'waiting', 0, {
      _tag: 'Approval',
      reason: 'production',
      note: 'The diff is in the thread’s review panel; CI is green on the upgrade branch.',
    }),
  ],
)

const parked = detailOf(
  parkRow,
  {
    state: 'waiting',
    reason: 'step tests used its 20 rounds; the last 3 changed nothing',
    pendingWait: { key: 'plan.p-park.tests.extend', kind: 'event', until: null, event: 'plan.extend' },
  },
  step('port', 'Port the exporter to the new client', 'done', 6, { _tag: 'Checks', checks: ['typecheck'] }),
  [
    step('tests', 'Make the exporter suite pass', 'waiting', 20, { _tag: 'Checks', checks: ['unit'] }),
    step('review', 'Review the exporter diff', 'pending', 0, { _tag: 'Approval', reason: 'requested-by-user' }),
  ],
)

const list = { operation: 'plans.list', reply: { ok: true as const, output: rows } }
const get = (plan: PlanDetail) => ({ operation: 'plans.get', reply: { ok: true as const, output: { plan, phase: 'waiting', steps: [] } } })

export default defineScenes({
  plugin: 'plans',
  scenes: [
    { id: 'plans-empty', label: 'No plan yet', state: 'empty', viewport: 'desktop', fixtures: [{ operation: 'plans.list', reply: { ok: true, output: [] } }] },
    { id: 'plans-loading', label: 'Reading the plans', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'plans-error',
      label: 'The read was refused',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'plans.list', reply: { ok: false, error: 'PlansStorageFailure: the plans could not be read: database is locked' } }],
    },
    {
      id: 'plans-populated',
      label: 'Three plans; the open one waits for a production plan approval',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [list, get(gate)],
    },
    {
      id: 'plans-parked',
      label: 'A plan parked on its round cap, asking for more rounds',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [list, get(parked)],
    },
    { id: 'plans-phone', label: 'The plan approval on a phone', state: 'phone', viewport: 'phone', fixtures: [list, get(gate)] },
  ],
})
