import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { PlanStatus } from '../src/contracts.ts'

/**
 * Settings › ChatGPT plan (`src/ui/settings.ts`) in each state a person meets, and the composer's line (`src/ui/composer-line.ts`,
 * the `-line` scenes). Every address is synthetic, and no scene answers a write.
 */
const status = (patch: Partial<PlanStatus>) => ({
  operation: 'chatgptPlan.status',
  reply: {
    ok: true as const,
    output: { state: 'signed-out', email: null, problem: null, usage: 'https://chatgpt.com/settings/usage', ...patch } satisfies PlanStatus,
  },
})

const signedIn = [status({ state: 'signed-in', email: 'person@example.test' })]
const waiting = [status({ state: 'waiting' })]
const declined = [
  status({ problem: { message: 'The sign-in was declined on ChatGPT’s page.', hint: 'Start it again and allow the use of your plan, or use another model.' } }),
]

export default defineScenes({
  plugin: 'chatgpt-plan',
  scenes: [
    { id: 'chatgpt-plan-empty', label: 'Nobody signed in yet', state: 'empty', viewport: 'desktop', fixtures: [status({})] },
    // No fixture on purpose: the first read never settles.
    { id: 'chatgpt-plan-loading', label: 'Reading the kept sign-in', state: 'loading', viewport: 'desktop', fixtures: [] },
    { id: 'chatgpt-plan-error', label: 'The last sign-in was declined', state: 'error', viewport: 'desktop', fixtures: declined },
    { id: 'chatgpt-plan-waiting', label: 'A sign-in open in a browser', state: 'populated', viewport: 'desktop', fixtures: waiting },
    { id: 'chatgpt-plan-populated', label: 'Signed in', state: 'populated', viewport: 'desktop', fixtures: signedIn },
    {
      id: 'chatgpt-plan-not-granted',
      label: 'Signed in, but the plan was not allowed',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [status({ state: 'not-granted', email: 'person@example.test' })],
    },
    { id: 'chatgpt-plan-populated-line', label: 'The line by the composer', state: 'populated', viewport: 'desktop', fixtures: [] },
    { id: 'chatgpt-plan-phone-empty', label: 'Nobody signed in yet, on a phone', state: 'phone', viewport: 'phone', fixtures: [status({})] },
    { id: 'chatgpt-plan-phone-waiting', label: 'A sign-in open in a browser, on a phone', state: 'phone', viewport: 'phone', fixtures: waiting },
    { id: 'chatgpt-plan-phone', label: 'Signed in, on a phone', state: 'phone', viewport: 'phone', fixtures: signedIn },
    { id: 'chatgpt-plan-phone-line', label: 'The line by the composer, on a phone', state: 'phone', viewport: 'phone', fixtures: [] },
  ],
})
