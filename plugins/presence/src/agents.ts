import type { Watcher } from './contracts/heartbeat.ts'
import type { AgentsChoice } from './contracts/views.ts'
import type { LeaseRow } from './store.ts'

/**
 * The "Agents" setting (M21), per person: how the agents on a thread show to one reader. `grouped` and `all` only
 * change how "Here now" draws them; `hidden` leaves them out of every presence answer that reader gets (the header,
 * the rows, "Here now", the reading marks), except an agent waiting for approval, which still needs a person.
 */
export class Agents {
  /** The three choices in the order every control lists them, with the words they show. */
  static readonly choices: ReadonlyArray<{ readonly value: AgentsChoice; readonly label: string }> = [
    { value: 'grouped', label: 'Grouped' },
    { value: 'all', label: 'All' },
    { value: 'hidden', label: 'Hidden' },
  ]

  /** What every control says under the choices. */
  static readonly help = 'Hidden still shows an agent waiting for your approval.'

  /** Whether a watcher stays in a reader's view: hiding agents keeps one waiting for approval, and the reader itself. */
  static keeps(choice: AgentsChoice, watcher: Pick<Watcher, 'kind' | 'activity' | 'participant'>, reader: string) {
    return choice !== 'hidden' || watcher.kind !== 'agent' || watcher.activity === 'waiting-approval' || watcher.participant === reader
  }

  /** A thread's watchers as one reader sees them. */
  static shown<W extends Pick<Watcher, 'kind' | 'activity' | 'participant'>>(choice: AgentsChoice, watchers: ReadonlyArray<W>, reader: string) {
    return choice === 'hidden' ? watchers.filter(watcher => Agents.keeps(choice, watcher, reader)) : watchers
  }

  /** The runs of the agent leases a reader would see, whose activity decides which stay when agents are hidden. */
  static runsOf(rows: ReadonlyArray<Pick<LeaseRow, 'kind' | 'participant' | 'run_id'>>, reader: string) {
    return [...new Set(rows.flatMap(row => (row.kind === 'agent' && row.participant !== reader && row.run_id !== null ? [row.run_id] : [])))]
  }

  /** Whether a lease stays on a row while agents are hidden: a person always, an agent only while it waits for approval. */
  static keepsRow(row: Pick<LeaseRow, 'kind' | 'run_id'>, activities: ReadonlyMap<string, Watcher['activity']>) {
    return row.kind !== 'agent' || (row.run_id !== null && activities.get(row.run_id) === 'waiting-approval')
  }
}
