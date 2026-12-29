/** A child's last answer: its text, when it was written, and the run its step stamp names (null without a stamp). */
export interface ChildAnswer {
  readonly text: string
  readonly at: number
  readonly run: string | null
}

/** The run a child's answer is read against: the turn it was started as and how it ended. */
export interface AnswerRun {
  readonly runId: string
  readonly kind: string
  readonly state: string
  readonly createdAt: number
  readonly updatedAt: number
}

/** The run kind of a native turn (`runs.start { kind: 'agent.turn' }`). Background CLI runs stamp another run's id, so only their time counts. */
const turnKind = 'agent.turn'

/**
 * Whether an answer was written before the run it is read against started, or by the turn before it: a turn that waited in
 * line behind a running one writes its answer while it waits, so its stamp names that earlier run.
 */
const writtenBefore = (answer: ChildAnswer, run: AnswerRun): boolean =>
  answer.at < run.createdAt || (run.kind === turnKind && answer.run !== null && answer.run !== run.runId && answer.at <= run.updatedAt)

/**
 * What a coordinator reads of a run that stopped before it wrote anything in this run: it says so, and an older answer
 * follows only marked as older, with its time. A run that completed or still works keeps its answer as it is.
 */
export const runAnswer = (input: { readonly answer: ChildAnswer | null; readonly run: AnswerRun | null }): string | null => {
  const unchanged = input.answer?.text ?? null
  const run = input.run
  if (run === null || (run.state !== 'failed' && run.state !== 'cancelled')) return unchanged
  if (input.answer === null) return '(wrote nothing before it stopped)'
  if (!writtenBefore(input.answer, run)) return input.answer.text
  return `(wrote nothing before it stopped)\n\nIts last answer is older, from ${new Date(input.answer.at).toISOString()}:\n${input.answer.text}`
}
