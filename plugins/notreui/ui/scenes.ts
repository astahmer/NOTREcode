import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * One hidden `<!--notreui … -->` comment as the timeline draws it (`plugins/notreui/src/ui/card.ts`): a comment still
 * streaming (the "Building view…" placeholder, then the parts that have arrived), an empty program, the card waiting on its stored state, a program with
 * lines left out, a dashboard (metrics, chart, table) on a desktop and on a phone, and a card whose button already replied
 * once, locked until Change (also on a phone). The viewer hands each card scene the props `propsOf` gives
 * (`apps/web/sandbox/islands.ts`); every card scene but the loading and building ones answers the card's two reads.
 * The `notreui-saved` scenes draw the Saved cards panel (`src/ui/saved.ts`) instead, on a desktop and on a phone.
 */

/**
 * The comment body each scene's card is handed, as the Markdown renderer passes it (`markdown.comment:notreui`): a
 * comment still streaming is handed what has arrived of it.
 */
export const programs = {
  'notreui-building': '',
  'notreui-building-partial': partial(),
  'notreui-building-partial-phone': partial(),
  'notreui-empty': '',
  'notreui-loading': dashboard(),
  'notreui-error': [
    'root = Card("Release checklist", [steps, total])',
    'steps = Steps(["Plan", "Build", "Ship"], 1)',
    'total = Metric("Open issues", 12 +)',
    'this line is not a statement',
  ].join('\n'),
  'notreui-populated': dashboard(),
  'notreui-phone': dashboard(),
  'notreui-populated-answered': canaryNext(),
  'notreui-phone-answered': canaryNext(),
} satisfies Readonly<Record<string, string>>

/** The scenes whose comment has not closed yet: the renderer hands their card `open: 'true'`. */
const streaming = new Set(['notreui-building', 'notreui-building-partial', 'notreui-building-partial-phone'])

/** The props `scene`'s card is handed, its comment; an id with no program (the Saved cards scenes) gets an empty one. */
export const propsOf = (scene: string) => ({
  text: new Map<string, string>(Object.entries(programs)).get(scene) ?? '',
  open: String(streaming.has(scene)),
})

function canaryNext(): string {
  return [
    'root = Card("Canary deploy", "v2.4 at 5% for 15 min", "rocket", [health, next])',
    'health = Metrics([Metric("Error rate", "0.4%", "-0.1%"), Metric("p95 latency", "212 ms", "+4 ms")])',
    'next = Actions([Button("Promote to 100%", null, "primary"), Button("Watch 15 more min"), Button("Roll back", null, "danger")])',
  ].join('\n')
}

function dashboard(): string {
  return [
    'root = Card("Weekly revenue", "Dec 14 – Dec 20", "chart", [stats, trend, top, next])',
    'stats = Metrics([Metric("Revenue", money(48210, "$"), "+12.4%", [31, 34, 38, 44, 48]), Metric("Orders", 1284, "+5.1%"), Metric("Refunds", 23, "-8%")])',
    'trend = AreaChart("By day", ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], [Series("This week", [52, 61, 58, 74, 81, 66, 70]), Series("Last week", [48, 53, 56, 61, 72, 60, 64])])',
    'top = Table(["Product", "Units", "Revenue"], [["Headphones", 412, money(16480, "$")], ["Speakers", 268, money(13400, "$")], ["Chargers", 604, money(7248, "$")]])',
    'next = Suggestions(["Why did Friday spike?", "Compare with November"])',
  ].join('\n')
}

/** The dashboard as it streams, cut in the middle of its table's second row. */
function partial(): string {
  const whole = dashboard()
  return whole.slice(0, whole.indexOf('money(13400') + 'money(13'.length)
}

/** The card's stored state as `notreui.state.get` answers it: a card nobody touched, or one answered once. */
const stored = (over: { readonly locked?: boolean; readonly answered?: ReadonlyArray<string> } = {}) => ({
  threadId: 't1',
  cardKey: 'hash:0000000000000000',
  card: { vars: {}, initials: {} },
  shared: { vars: {}, initials: {} },
  locked: over.locked ?? false,
  answered: [...(over.answered ?? [])],
  revision: over.locked === true ? 1 : 0,
})

/** The card's two reads: its stored state and whether this program is pinned (it is not). */
const reads = (state: ReturnType<typeof stored> = stored()) => [
  { operation: 'notreui.state.get', reply: { ok: true as const, output: state } },
  { operation: 'notreui.saved.list', reply: { ok: true as const, output: { cards: [] } } },
]

/** The Saved cards panel's list: two pinned from threads and one imported, newest first. */
const savedCards = {
  cards: [
    { id: 's3', title: 'Weekly revenue', source: dashboard(), vars: {}, threadId: 't1', createdAt: Date.UTC(2026, 11, 20, 9, 30) },
    {
      id: 's2',
      title: 'Canary deploy',
      source: canaryNext(),
      vars: {},
      threadId: 't2',
      createdAt: Date.UTC(2026, 11, 18, 16, 5),
    },
    {
      id: 's1',
      title: 'Release checklist',
      source: 'root = Card("Release checklist", [Steps(["Freeze", "Tag", "Ship"])])',
      vars: {},
      threadId: null,
      createdAt: Date.UTC(2026, 11, 12, 11, 0),
    },
  ],
}

const savedReads = [{ operation: 'notreui.saved.list', reply: { ok: true as const, output: savedCards } }]

export default defineScenes({
  plugin: 'notreui',
  scenes: [
    {
      id: 'notreui-building',
      label: 'The comment still streams: a "Building view…" placeholder where the card will draw',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [],
    },
    {
      id: 'notreui-building-partial',
      label: 'The comment still streams: the parts that have arrived draw, over a "Building view…" line',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [],
    },
    {
      id: 'notreui-building-partial-phone',
      label: 'The comment still streams, on a phone',
      state: 'loading',
      viewport: 'phone',
      fixtures: [],
    },
    { id: 'notreui-empty', label: 'An empty notreui comment shows its (empty) program', state: 'empty', viewport: 'desktop', fixtures: reads() },
    {
      id: 'notreui-loading',
      label: 'The card draws its starting values, locked, while its stored state is read',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [],
    },
    {
      id: 'notreui-error',
      label: 'A program with broken lines draws the rest and folds the lines left out',
      state: 'error',
      viewport: 'desktop',
      fixtures: reads(),
    },
    {
      id: 'notreui-populated',
      label: 'A dashboard: metrics, an area chart, a table and suggestions',
      state: 'populated',
      viewport: 'desktop',
      fixtures: reads(),
    },
    {
      id: 'notreui-populated-answered',
      label: 'A card answered once: locked, the pressed button marked, Change to answer again',
      state: 'populated',
      viewport: 'desktop',
      fixtures: reads(stored({ locked: true, answered: ['Promote to 100%'] })),
    },
    { id: 'notreui-phone', label: 'The same dashboard on a phone', state: 'phone', viewport: 'phone', fixtures: reads() },
    {
      id: 'notreui-phone-answered',
      label: 'The answered card on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: reads(stored({ locked: true, answered: ['Promote to 100%'] })),
    },
    { id: 'notreui-saved', label: 'Saved cards: two pinned from threads and one imported', state: 'populated', viewport: 'desktop', fixtures: savedReads },
    { id: 'notreui-saved-phone', label: 'Saved cards on a phone', state: 'phone', viewport: 'phone', fixtures: savedReads },
  ],
})
