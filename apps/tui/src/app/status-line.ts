import { defaultStatusLineItems, type StatusLineSession } from '@notrecode/runtime-contracts/status-line'
import { RunWaits } from '@notrecode/runs/contracts'
import { ModelChanges } from '@notrecode/threads/contracts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import type { Model } from './model.ts'
import type { ThemeRole } from './theme.ts'

/** One run-state label and the theme role it draws with. */
interface RunLabel {
  readonly text: string
  readonly style: ThemeRole
}

/** The compact run state the status line's `status` item and the TUI chip both show. */
const runLabel = (model: Model): RunLabel => {
  if (model.connection === 'connecting') return { text: '○ connecting', style: 'muted' }
  if (model.connection === 'failed') return { text: '✗ offline', style: 'error' }
  if (model.run !== null) {
    if (model.run.state === 'waitingApproval') return { text: '⏸ permission', style: 'warn' }
    const reason = model.run.state === 'waiting' ? model.run.wait?.reason : undefined
    if (reason !== undefined)
      return { text: `⏳ ${RunWaits.line({ reason, until: model.run.wait?.until ?? null, now: WallClock.currentTimeMillis() })}`, style: 'warn' }
    if (model.run.state === 'running') return { text: `▶ step ${model.run.step}`, style: 'accent' }
    return { text: `▶ ${model.run.state}`, style: 'accent' }
  }
  if (model.lastRun !== null)
    return { text: model.lastRun.state === 'completed' ? '✓ done' : `✗ ${model.lastRun.state}`, style: model.lastRun.state === 'completed' ? 'ok' : 'error' }
  return { text: '● idle', style: 'muted' }
}

/**
 * The facts the shared status line renderer and the command's stdin JSON read from this terminal's model. No field
 * carries a credential; a fact the terminal has not read yet is null and its item omits itself.
 */
const statusLineSession = (model: Model): StatusLineSession => {
  const thread = model.selected === null ? undefined : model.threads.find(candidate => candidate.id === model.selected)
  const running = ModelChanges.currentOf(model.messages)
  const modelId = model.choice.model ?? (running === null ? model.statusFacts.model : ModelChanges.label(running))
  return {
    threadId: model.selected,
    threadName: thread?.title ?? null,
    project: model.project ?? thread?.project ?? null,
    home: model.home,
    model: modelId,
    agent: model.choice.agent ?? 'default',
    effort: model.statusFacts.effort,
    approval: model.statusFacts.approval,
    branch: model.statusFacts.branch,
    contextUsed: model.context?.contextUsed ?? null,
    tokens: model.context?.tokens ?? null,
    status: runLabel(model).text,
    mode: model.context?.mode ?? null,
    place: model.place,
    pairing: model.pairing?.id ?? null,
    notice: model.notice === '' ? null : model.notice,
    runState: model.run?.state ?? model.lastRun?.state ?? null,
  }
}

/** Whether any configured status line or terminal title item needs a fact no screen has read yet. */
const needsStatusFacts = (model: Model): boolean => {
  // The look's footer names the approval mode and the warning count in its own words, so it needs the facts whatever the
  // status line holds.
  if (model.look.status === 'footer' || model.look.warningsHint !== undefined) return true
  const items = [...(model.statusLine?.items ?? defaultStatusLineItems), ...(model.terminalTitle?.items ?? [])]
  // `model` and `model-effort` read the start model (`agent-loop.modelRoute`) until a message or a pick names one.
  return items.some(id => id === 'approval' || id === 'effort' || id === 'branch' || id === 'git-branch' || id === 'model' || id === 'model-effort')
}

/** The hidden plugin status items the configured status line names, so `ui.statusItems` reads them too. */
const hiddenStatusItems = (model: Model): ReadonlyArray<string> => (model.statusLine?.items ?? []).filter(id => id.includes('.'))

/** The TUI's own status line facts and labels, read from the open terminal's model. */
export class TuiStatusLine {
  static readonly runLabel = runLabel
  static readonly session = statusLineSession
  static readonly needsFacts = needsStatusFacts
  static readonly hiddenItems = hiddenStatusItems
}
