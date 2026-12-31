import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import {
  landingClaim,
  landingClosePullRequest,
  landingDrop,
  landingEnqueue,
  landingEntry,
  landingFleetSetup,
  landingHistory,
  landingInstallScripts,
  landingLanders,
  landingLog,
  landingMain,
  landingPushTurn,
  landingQueue,
  landingReorder,
  landingRenew,
  landingRequeue,
  landingScripts,
  landingStats,
  landingWait,
  landingPlace,
  landingRefused,
  landingUnlock,
  landingSettle,
} from './contracts.ts'

/**
 * What `landing.*` offers each channel, as data: the agent tool, the MCP tool, the generated `notre landing …` command and
 * the palette action all read these renderings, so a line of the fleet queue reads the same in a terminal and a palette.
 * `landing.queue` is the one a person reads: a numbered line per entry, its bookmark, where it stands, and the lane and
 * lander when it runs. The two writes answer the queue they leave, so a refusal is visible in the same shape as a read.
 */

const queueEntryLine =
  '{position}. {bookmark}\t{status|map:queued=waiting,running=running,pushed=landed,refused=refused,host-failed=host-failed,cancelled=cancelled}[[\tlane {lane}]][[\t{lander}]][[\tsince {since}]]\t{id}'

/** One integration entry, as `integrations.*` and a thread `landing.enqueue` answer it. */
export const integrationEntryLine = '{id|head:8}\t{status}\t{thread}\t{target}[[\t{note|firstLine|head:80}]]'

const queueLines = {
  _tag: 'Text',
  lines: [
    {
      each: '',
      lines: [queueEntryLine, { when: '{detail}', lines: [{ status: '   {detail|firstLine|brief:160}' }] }],
      empty: 'the fleet landing queue is empty',
    },
  ],
} as const

/** `landing.queue`: the queue, then the stopped lines whose work main does not have. The writes answer the queue alone. */
const queueViewLines = {
  _tag: 'Text',
  lines: [
    {
      each: 'entries',
      lines: [queueEntryLine, { when: '{detail}', lines: [{ status: '   {detail|firstLine|brief:160}' }] }],
      empty: 'the fleet landing queue is empty',
    },
    {
      each: 'open',
      lines: [
        'stopped, not on main: {bookmark}\tland:{seq}\t{state}\tsince {stoppedAt}[[\t{by}]]',
        { each: 'commits', lines: ['   {sha|head:12}\t{title|brief:120}[[\tnow in land:{carriedBy}]]'], empty: '   its commits are unknown' },
      ],
    },
  ],
} as const

/** `notre landing queue --brief`: one line an entry, with the seq `landq.sh wait` takes and how long it has stood. */
const queueBrief = {
  _tag: 'Text',
  lines: [
    {
      each: 'entries',
      lines: ['{bookmark|pad:28} land:{seq|default:-|pad:5} {status|pad:7} lane:{lane|default:-|pad:2}{sinceAt|ago|default:-}'],
      empty: 'the fleet landing queue is empty',
    },
    { each: 'open', lines: ['{bookmark|pad:28} land:{seq|pad:5} {state}, not on main'] },
  ],
} as const

const historyLine = '{at}\t{bookmark|pad:28}\t{verdict}[[\tgate {gateText}]][[\t{lander}]][[\tlane {lane}]]'

const historyLines = {
  _tag: 'Text',
  lines: [
    {
      when: '{total}',
      lines: [
        { each: 'rows', lines: [historyLine, { when: '{firstRed}', lines: [{ status: '   first red: {firstRed|brief:140}' }] }], empty: 'no verdicts yet' },
      ],
    },
  ],
} as const

const enqueueLines = {
  _tag: 'Text',
  lines: [
    {
      when: '{integration.id}',
      lines: ['{integration.id|head:8}\t{integration.status}\t{integration.thread}\t{integration.target}[[\t{integration.note|firstLine|head:80}]]'],
    },
    {
      when: '{entry.bookmark}',
      lines: [
        '{entry.position}. {entry.bookmark}\t{entry.status|map:queued=waiting,running=running,pushed=landed,refused=refused,host-failed=host-failed,cancelled=cancelled}[[\tseq {entry.seq}]]\t{entry.id}',
        { status: 'the queue holds {queueLength} line(s): `notre landing queue` lists them' },
      ],
    },
    { when: '{warning}', lines: [{ status: 'warning: {warning}' }] },
  ],
} as const

/**
 * `landing.entry`: one ledger number as a person reads it — the bookmark, where it stands, who queued it — and the
 * verdict's gate and first red once it settled. A number the ledger does not hold says so on one line.
 */
const entryLines = {
  _tag: 'Text',
  lines: [
    '{n|missing:the ledger holds no landing by that number}',
    {
      when: '{n}',
      lines: [
        'landing {n}\t{bookmark}\t{status}\t{at}[[\tby {by}]][[\tgate {verdict.gateText}]][[\t{verdict.lander}]]',
        { when: '{verdict.firstRed}', lines: [{ status: '   first red: {verdict.firstRed|brief:140}' }] },
      ],
    },
  ],
} as const

/**
 * The four shared-store lease writes answer a landing worker, not a person, so each one prints the decision it makes:
 * the lines it holds, the expiry it renewed, the push turn it took, or the verdict that closed it. A `Lost` or `Fenced`
 * answer is the one that must never read as success.
 */
const claimLines = {
  _tag: 'Text',
  lines: [
    {
      when: '{_tag|map:Claimed=yes,*=}',
      lines: ['claimed {lines|count} line(s) on lease {lease|head:8}, held until {expiresAt|time}'],
    },
    { when: '{lines}', lines: [{ each: 'lines', lines: ['  {seq}\t{branch}\t{state}\t{detail|firstLine|brief:120}'] }] },
    { when: '{_tag|map:Empty=yes,*=}', lines: ['nothing was queued to claim'] },
  ],
} as const

const renewLines = {
  _tag: 'Text',
  lines: [
    { when: '{_tag|map:Renewed=yes,*=}', lines: ['renewed until {expiresAt|time}'] },
    { when: '{_tag|map:Lost=yes,*=}', lines: ['the lease expired: its lines are queued again, so stop landing them'] },
  ],
} as const

const pushTurnLines = {
  _tag: 'Text',
  lines: [
    { when: '{_tag|map:Granted=yes,*=}', lines: ['push turn granted, fence {fence}: settle with it'] },
    { when: '{_tag|map:Busy=yes,*=}', lines: ['push turn held by lease {lease|head:8} on {host}'] },
    { when: '{_tag|map:Lost=yes,*=}', lines: ['the lease expired: another lease owns the push now, so do not push'] },
  ],
} as const

const settleLines = {
  _tag: 'Text',
  lines: [
    { when: '{_tag|map:Settled=yes,*=}', lines: ['settled: the lease ended and each of its lines has its verdict'] },
    {
      when: '{_tag|map:Fenced=yes,*=}',
      lines: ['another lease owns the push now (fence {fence}): do not report this push as this machine’s'],
    },
    { when: '{_tag|map:Lost=yes,*=}', lines: ['the lease expired: its lines are queued again'] },
  ],
} as const

const landerLine = '{name|pad:16} {state|pad:7}[[\t{seq}:{bookmark} lane {lane}]][[\t{never|map:true=never-lands}]]'

const landersLines = {
  _tag: 'Text',
  lines: [{ each: '', lines: [landerLine], empty: 'no fleet landers are configured' }],
} as const

const scriptsLines = {
  _tag: 'Text',
  lines: [
    { each: '', lines: ['{host|default:this host|pad:16} {state|pad:11} {path}[[\t{detail|firstLine|brief:120}]]'], empty: 'no landing script is configured' },
  ],
} as const

const installScriptsLines = {
  _tag: 'Text',
  lines: [
    { when: '{installed}', lines: [{ each: 'installed', lines: ['updated {host|default:this host}\t{path}'] }] },
    { when: '{skipped}', lines: [{ each: 'skipped', lines: ['left {host|default:this host}\t{why|firstLine|brief:160}'] }] },
    '{installed|count} updated, {skipped|count} left',
  ],
} as const

const statsLines = {
  _tag: 'Text',
  lines: ['{total} verdicts: {pushed} pushed, {refused} refused, {hostFailed} host-failed, {cancelled} cancelled[[\tmedian gate {medianGateText}]]'],
} as const

const mainLines = {
  _tag: 'Text',
  lines: [
    'main {sha|head:12|default:-} is {status|map:red=red,green=green,unknown=not fully checked yet}[[\tchecked {checkedAt|ago}]]',
    { each: 'reds', take: 20, lines: ['  {.|brief:160}'] },
  ],
} as const

const waitLine = '{bookmark|default:-}\t{status}[[\tgate {verdict.gateText}]][[\t{verdict.firstRed|firstLine|brief:120}]]\texit {exitCode}'

const refusedLines = {
  _tag: 'Text',
  lines: [{ each: '', lines: ['{bookmark|pad:28}\t{note}'], empty: 'no refused line has a note' }],
} as const

const unlockLines = {
  _tag: 'Text',
  lines: ['{_tag|map:Unlocked=unlocked,Alive=the consumer is alive}[[: {owner}]]'],
} as const

const waitLines = {
  _tag: 'Text',
  lines: [waitLine],
} as const

const placeLines = {
  _tag: 'Text',
  lines: ['{commit|head:12|default:no such change here}[[\t{title}]][[\ton main as {main|head:12}]]', { each: 'lines', lines: ['  in the landing line {.}'] }],
} as const

const closePullRequestLines = {
  _tag: 'Text',
  lines: [
    '{action|map:preview=would close,closed=closed} pull request #{number} at {head|head:12}',
    {
      each: 'commits',
      lines: ['  {commit|head:12}\t{coveredBy}[[\tas {as|head:12}]][[\t{reason|brief:120}]]'],
      empty: 'its commits are none above the base',
    },
  ],
} as const

export const landingExposureEntries: ReadonlyArray<Exposure> = [
  { _tag: 'Tool', operation: landingQueue.id, cli: { server: { orHere: true } }, render: queueViewLines, brief: queueBrief },
  { _tag: 'Tool', operation: landingHistory.id, cli: { server: { orHere: true } }, render: historyLines },
  { _tag: 'Tool', operation: landingEntry.id, cli: { positional: ['n'] }, render: entryLines },
  {
    _tag: 'Tool',
    operation: landingEnqueue.id,
    // A thread source queues an integration entry the installation's pump runs; a revision goes to the fleet ledger here.
    cli: { positional: ['id', 'bookmark'], server: { set: ['thread'], only: { source: ['thread'] } } },
    render: enqueueLines,
  },
  { _tag: 'Tool', operation: landingReorder.id, cli: { positional: ['bookmark', 'before'] }, render: queueLines },
  { _tag: 'Tool', operation: landingDrop.id, cli: { positional: ['bookmark'] }, render: queueLines },
  { _tag: 'Tool', operation: landingClosePullRequest.id, cli: { positional: ['number'] }, render: closePullRequestLines },
  { _tag: 'Tool', operation: landingRequeue.id, cli: { positional: ['bookmark'] }, render: queueLines },
  { _tag: 'Tool', operation: landingLanders.id, render: landersLines },
  { _tag: 'Tool', operation: landingScripts.id, render: scriptsLines },
  { _tag: 'Tool', operation: landingInstallScripts.id, render: installScriptsLines },
  { _tag: 'Tool', operation: landingStats.id, render: statsLines },
  { _tag: 'Tool', operation: landingMain.id, render: mainLines },
  { _tag: 'Tool', operation: landingWait.id, render: waitLines },
  { _tag: 'Tool', operation: landingPlace.id, cli: { positional: ['name'] }, render: placeLines },
  { _tag: 'Tool', operation: landingRefused.id, render: refusedLines },
  { _tag: 'Tool', operation: landingUnlock.id, render: unlockLines },
  { _tag: 'Tool', operation: landingClaim.id, render: claimLines },
  { _tag: 'Tool', operation: landingRenew.id, render: renewLines },
  { _tag: 'Tool', operation: landingPushTurn.id, render: pushTurnLines },
  { _tag: 'Tool', operation: landingSettle.id, render: settleLines },
  {
    _tag: 'View',
    operation: landingFleetSetup.id,
    reason: 'page-only: the fleet landing setup form reads the queue and ledger paths it starts from; not a command of its own',
  },
  {
    _tag: 'View',
    operation: landingLog.id,
    reason: 'page-only: a refused line’s gate log panel reads the note and log files this machine keeps; not a command of its own',
  },
]
