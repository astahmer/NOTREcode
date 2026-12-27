import { treeRule } from '../rule.ts'

/** What a watch sends on a new connection: its state first (or what was missed, by cursor), or nothing until the next change. */
type Sends = 'state' | 'signals'

/** Every watch a view opens, by its operation constant. A new one is marked here before a view may follow it. */
const marks: ReadonlyMap<string, Sends> = new Map(
  Object.entries({
    annotationsWatch: 'state',
    commentsWatch: 'state',
    delegationSubagentsWatch: 'state',
    draftsKeptWatch: 'state',
    draftsWatch: 'state',
    dropWatch: 'state',
    fleetWatch: 'state',
    goalsWatch: 'state',
    hostStatus: 'state',
    hostWatch: 'state',
    integrationsWatch: 'state',
    keepAwakeWatch: 'state',
    messagesWatch: 'state',
    notreuiClosedWatch: 'state',
    // terminal.follow replays the exit of a command that has already ended.
    onboardingRunEnd: 'state',
    participantsWatch: 'state',
    plansWatch: 'state',
    presenceChanged: 'state',
    presenceOverview: 'state',
    presenceWhereabouts: 'state',
    processesFollow: 'state',
    serveHot: 'state',
    serverActivity: 'state',
    sessionsDshWatch: 'state',
    skillbenchLive: 'state',
    terminalFollow: 'state',
    threadsCountsWatch: 'state',
    threadsPersonWaits: 'state',
    threadsWatch: 'state',
    triggersWatch: 'state',
    usageWatchThread: 'state',
    // Requests still waiting are sent again; one that ended has nothing left to show.
    viewerWatch: 'state',
    webmcpOffers: 'state',
    workstreamAsksWatch: 'state',

    accountsWatch: 'signals',
    backlogWatch: 'signals',
    configChanges: 'signals',
    fsWatch: 'signals',
    inboxChanges: 'signals',
    installationWatch: 'signals',
    processesWatch: 'signals',
    // Only the questions still open: one answered during the cut is not said.
    questionsWatch: 'signals',
    runsWatchLifecycle: 'signals',
    spacesWatch: 'signals',
    uiContextCardsChanges: 'signals',
    uiThreadBandsChanges: 'signals',
    watchtowerWatch: 'signals',
    webServerTurns: 'signals',
  } as const),
)

/** These two resume from a cursor, except where the call holds none until the first event came. */
const byCall = (watch: string, rest: string): Sends | undefined => {
  if (watch === 'runsWatch') return /^\s*\{[^}]*\bfromNow\b/u.test(rest) ? 'signals' : 'state'
  if (watch === 'agentEvents') return /^\s*\{[^}]*\}\s*\)/u.test(rest) ? 'signals' : 'state'
  return undefined
}

/** The page's own client and its wrappers: they pass on the operation a caller names, and follow none themselves. */
const passes: ReadonlySet<string> = new Set([
  'apps/web/src/web/kernel-client.ts',
  'apps/web/src/web/shell/plugin-island.ts',
  'packages/web-plugin/src/followed-reads.ts',
  'packages/web-plugin/src/waiting-line.ts',
  'plugins/replay/src/web/transport.ts',
])

/**
 * A view that draws what the events themselves say has no answer to read again, so a signal is no use to it: it follows
 * its watches directly and corrects what it holds on `Connection.returns` itself. Only while the file does so.
 */
const drawsEvents: ReadonlySet<string> = new Set([
  // The thread list's working rows: held rows are let go, and each reads its thread's facts again.
  'apps/web/src/web/shell/turn-steps.ts',
])

const call = /\.stream\(\s*(?:([A-Za-z_$][\w$.]*)|encodedOperation\(\s*'([^']+)'[^)]*\))\s*,/gu

/** `ui.threadBandsChanges` as its constant is named: `uiThreadBandsChanges`. */
const constantOf = (id: string) => id.replace(/\.(\w)/gu, (_, letter: string) => letter.toUpperCase())

/**
 * A watch that only says "something changed" replays nothing, so a view that follows one directly shows an old value
 * after a lost connection, until the next change or a reload (the bell's number, 2026-12-24). `changeSignals`
 * (`@notrecode/web-plugin/change-signals`) signals the reconnect too. Counts the direct follows, and names the watches
 * nobody marked. A call this cannot name (an operation in a variable) counts as unmarked.
 */
export const signalWatches = treeRule({
  id: 'signal-watches',
  reads: path => /^(?:plugins\/[^/]+\/src\/(?:ui|web)|apps\/web\/src\/web|packages\/web-plugin\/src)\/.*\.ts$/u.test(path) && !passes.has(path),
  scan: file => {
    const follows = [...file.text.matchAll(call)].map(match => {
      const watch = match[2] === undefined ? (match[1]?.split('.').at(-1) ?? '') : constantOf(match[2])
      return { watch, sends: byCall(watch, file.text.slice(match.index + match[0].length)) ?? marks.get(watch) }
    })
    const corrects = drawsEvents.has(file.path) && file.text.includes('Connection.returns(')
    const direct = corrects ? 0 : follows.filter(({ sends }) => sends === 'signals').length
    const unmarked = follows.filter(({ sends }) => sends === undefined).map(({ watch }) => watch)
    return direct === 0 && unmarked.length === 0 ? undefined : { direct, unmarked }
  },
})
