import type { OnboardingReport, OnboardingStepStatus } from '@notrecode/plugin-manager/contracts'

/**
 * The full-page setup flow's screens (`?setup`, Raycast's and Linear's first run: one decision per screen), as data a
 * unit test pins without a page. Each screen is one or a few of the steps `onboarding.status` reports — the steps
 * `notre setup` and the TUI's `/setup` walk — plus the page's own welcome, theme and closing screens. A screen's id is
 * what the address bar carries (`?setup=accounts`), so a reload stays on it.
 */

type SetupScreenKind = 'welcome' | 'theme' | 'accounts' | 'project' | 'step' | 'plugins' | 'thread' | 'done'

export interface SetupScreen {
  readonly id: string
  readonly kind: SetupScreenKind
  readonly title: string
  readonly steps: ReadonlyArray<OnboardingStepStatus>
}

const keyOf = (step: OnboardingStepStatus) => `${step.plugin}/${step.id}`

/** The steps the accounts screen answers with the Accounts view: importing, adopting and connecting a model. */
const accountKeys: ReadonlySet<string> = new Set(['ai-accounts/import-dsh', 'ai-accounts/adopt-logins', 'ai-accounts/agent-runtimes', 'harness/model-source'])

/** The steps that get a screen of their own when no other screen covers them: the ones a first run decides. */
const decidedKeys: ReadonlySet<string> = new Set(['harness/approvals'])

const covered: ReadonlySet<string> = new Set([...accountKeys, 'harness/trust', 'harness/recommended-plugins', 'harness/first-thread'])

/** A step a screen can show: one whose check runs here. */
const shown = (step: OnboardingStepStatus) => step.status !== 'unavailable'

/**
 * Welcome, theme, accounts, the model choices, the project, approvals, the recommended plugins, the first thread, done.
 * A step of its own is one a first run decides or one that blocks completion; the optional extras stay in the card's
 * All steps list. A screen whose steps are all missing or unavailable is left out, except the accounts and project
 * screens: their views work whatever the report says.
 */
const setupScreens = (report: OnboardingReport | null): ReadonlyArray<SetupScreen> => {
  const steps = (report?.steps ?? []).filter(shown)
  const find = (key: string) => steps.filter(step => keyOf(step) === key)
  const own = steps.filter(step => !covered.has(keyOf(step)) && (decidedKeys.has(keyOf(step)) || !step.optional))
  const single = (step: OnboardingStepStatus): SetupScreen => ({ id: keyOf(step), kind: 'step', title: step.title, steps: [step] })
  const beforeProject = own.filter(step => keyOf(step) !== 'harness/approvals')
  const afterProject = own.filter(step => keyOf(step) === 'harness/approvals')
  const plugins = find('harness/recommended-plugins')
  const thread = find('harness/first-thread')
  return [
    { id: 'welcome', kind: 'welcome', title: 'Welcome to NOTREcode', steps: [] },
    { id: 'theme', kind: 'theme', title: 'Choose your theme', steps: [] },
    { id: 'accounts', kind: 'accounts', title: 'Add your AI accounts', steps: steps.filter(step => accountKeys.has(keyOf(step))) },
    ...beforeProject.map(single),
    { id: 'project', kind: 'project', title: 'Choose a project', steps: find('harness/trust') },
    ...afterProject.map(single),
    ...(plugins.length === 0 ? [] : [{ id: 'plugins', kind: 'plugins', title: 'Recommended plugins', steps: plugins } satisfies SetupScreen]),
    ...(thread.length === 0 ? [] : [{ id: 'thread', kind: 'thread', title: 'Explain this project', steps: thread } satisfies SetupScreen]),
    { id: 'done', kind: 'done', title: 'You’re all set', steps: [] },
  ]
}

/** Where a screen stands: every step done, every one left skipped or done, or still to do; a screen with no step has none. */
const screenStatus = (screen: SetupScreen): 'done' | 'skipped' | 'todo' | 'none' => {
  if (screen.steps.length === 0) return 'none'
  if (screen.steps.every(step => step.status === 'done')) return 'done'
  return screen.steps.every(step => step.status !== 'todo') ? 'skipped' : 'todo'
}

/** The screen the address bar (or a saved place) names, the one asking the step it names, else the first one. */
const screenIndex = (screens: ReadonlyArray<SetupScreen>, id: string): number => {
  const named = screens.findIndex(screen => screen.id === id)
  return Math.max(0, named === -1 ? screens.findIndex(screen => screen.steps.some(step => keyOf(step) === id)) : named)
}

export class SetupScreens {
  static readonly of = setupScreens
  static readonly status = screenStatus
  static readonly index = screenIndex
}
