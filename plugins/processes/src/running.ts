import type { Process, ThreadRunning } from './contracts.ts'

/** The running jobs of each thread: a terminal is a person's shell, not a job. */
export const countRunning = (processes: Iterable<Process>): ReadonlyArray<ThreadRunning> => {
  const running = new Map<string, number>()
  for (const process of processes)
    if (process.status === 'running' && !process.terminal && process.thread !== null) running.set(process.thread, (running.get(process.thread) ?? 0) + 1)

  return Array.from(running, ([thread, count]) => ({ thread, running: count }))
}
