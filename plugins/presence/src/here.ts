import type { HereEntry, PresenceOverview, RowWatcher } from './contracts/views.ts'

/**
 * "Here now" (plan §9 M17) in one place for the server's `presence.here` and the sidebar section: who else is where,
 * read from what `presence.overview` already holds, so both keep its D1 rules (only threads the caller can read, never a
 * person who hides where they are, never the caller). People come first, then agents; each keeps the overview's order
 * (the thread seen last first, then its faces seen last first).
 */

type Placed = Pick<RowWatcher, 'kind' | 'focus' | 'activity'>

/** "Here now"'s helpers: where one is, who a press follows, the name a list shows, and the entries of an overview. */
export class Here {
  /**
   * The panels a focus may name: the `Focus` contract's list (`contracts/heartbeat.ts`). A heartbeat's `panel` is the
   * caller's own string, and everyone on the thread reads it back, so the server keeps only these (PR #82 review,
   * should-fix 6): any other word is stored as no focus, and one already stored reads as none.
   */
  static readonly panels: ReadonlySet<string> = new Set(['thread', 'plans', 'files', 'replay', 'tool'])

  /** A stored focus as others read it: none when no panel, or a panel this server does not know. */
  static readonly focusOf = (panel: string | null, anchor: string | null): { readonly panel: string; readonly anchor: string | null } | null =>
    panel === null || !Here.panels.has(panel) ? null : { panel, anchor }

  /** An agent's run, as presence words it (the header's words). */
  static readonly activityWords = { running: 'running', 'waiting-approval': 'waiting for approval' } as const

  /**
   * Where one is, as a reader says it. A message is named by its place only by the page that draws the thread
   * (`messagePlace`, "message 12"); the server, which holds no page, says `reading`. A panel is named, never its anchor
   * (an id is noise in a list). An agent says what its run is doing, else what its focus is.
   */
  static readonly placeOf = (watcher: Placed, messagePlace?: (anchor: string) => string): string => {
    const focus = watcher.focus ?? null
    const activity = watcher.kind === 'agent' ? (watcher.activity ?? null) : null
    if (activity !== null) return Here.activityWords[activity]
    if (focus === null) return watcher.kind === 'agent' ? 'working' : 'on the thread'
    if (focus.panel === 'tool') return 'running a tool'
    if (focus.panel === 'replay') return 'replaying'
    if (focus.panel === 'thread') return focus.anchor === null || messagePlace === undefined ? 'reading' : messagePlace(focus.anchor)
    // A panel is named by its own word only when it is one of ours: an unknown one is a client's free text.
    return Here.panels.has(focus.panel) ? focus.panel : 'on the thread'
  }

  /**
   * Who a press follows: an agent by its identity (M38, D102), so the follow reaches whichever of its runs is live; a
   * subagent, which wears its lead's identity ("via"), and an agent no participants plugin names, by its run (`run:<id>`,
   * D46); a person by its participant.
   */
  static readonly followOf = (watcher: Pick<RowWatcher, 'participant' | 'kind' | 'runId'> & { readonly agent?: RowWatcher['agent'] }): string => {
    if (watcher.kind !== 'agent') return watcher.participant
    const identity = watcher.agent?.via === undefined ? watcher.agent?.identity : undefined
    if (identity !== undefined) return identity
    return (watcher.runId ?? null) !== null ? `run:${String(watcher.runId)}` : watcher.participant
  }

  /** Whether a follow names an agent's identity (M38): it is followed from a thread, the one its runs are watched in. */
  static readonly followsAgent = (follow: string): boolean => follow.startsWith('agent:')

  /** The name a list shows: the agent's, the profile's, else the id. */
  static readonly nameOf = (watcher: Pick<RowWatcher, 'participant' | 'name' | 'agent'>): string =>
    watcher.agent === null
      ? (watcher.name ?? watcher.participant)
      : watcher.agent.via === undefined
        ? watcher.agent.name
        : `${watcher.agent.name} via ${watcher.agent.via.name}`

  /** Each face of an overview as an entry of "Here now": people first, then agents. */
  static readonly hereOf = (overview: PresenceOverview, messagePlace?: (thread: string, anchor: string) => string): ReadonlyArray<HereEntry> => {
    const entries = overview.threads.flatMap(row =>
      row.watchers.map((watcher): HereEntry => ({
        participant: watcher.participant,
        kind: watcher.kind,
        name: Here.nameOf(watcher),
        agent: watcher.agent,
        thread: row.thread,
        title: row.title ?? row.thread,
        place: Here.placeOf(watcher, messagePlace === undefined ? undefined : anchor => messagePlace(row.thread, anchor)),
        follow: Here.followOf(watcher),
      })),
    )
    return [...entries.filter(entry => entry.kind !== 'agent'), ...entries.filter(entry => entry.kind === 'agent')]
  }
}
