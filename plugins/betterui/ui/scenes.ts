import { defineScenes } from '../../../tooling/ui-scenes/contracts.ts'

/**
 * One ```` ```betterui ```` fence as the timeline draws it (`plugins/betterui/src/ui/card.ts`): an empty fence, the card
 * waiting on its stored state, a program with lines left out, a dashboard (metrics, chart, table) on a desktop and on a
 * phone, a booking wizard, and a choice already answered once, locked until Change (also on a phone). The viewer hands each card scene its
 * fence from `fences` (`apps/web/sandbox/islands.ts`); every card scene but the loading one answers the card's two reads.
 * The `betterui-saved` scenes draw the Saved cards panel (`src/ui/saved.ts`) instead, on a desktop and on a phone.
 */

/** The fence body each scene's card is handed, as the Markdown renderer passes it (`markdown.code:betterui`). */
export const fences = {
  'betterui-empty': '',
  'betterui-loading': dashboard(),
  'betterui-error': [
    'root = Card("Release checklist", [steps, total])',
    'steps = Steps(["Plan", "Build", "Ship"], 1)',
    'total = Metric("Open issues", 12 +)',
    'this line is not a statement',
  ].join('\n'),
  'betterui-populated': dashboard(),
  'betterui-phone': dashboard(),
  'betterui-populated-wizard': [
    'root = Card("Book a table", "Friday evening", [wiz], {card: true})',
    '$step = 0',
    '$people = 2',
    '$time = "20:00"',
    '$name = ""',
    '$notes = ""',
    'when = Step("When", [Stepper("People", $people, 1, 12), Segmented("Time", ["19:30", "20:00", "20:30"], $time)])',
    'who = Step("Who", [Input("Name", $name, "Your name", {required: true}), TextArea("Notes", $notes, "Allergies, a high chair…")])',
    'check = Step("Confirm", [KeyValue([["People", $people], ["Time", $time], ["Name", $name]])])',
    'wiz = Wizard("Booking", [when, who, check], $step, reply("Booking request for Friday: " + $people + " people at " + $time + " for " + $name))',
  ].join('\n'),
  'betterui-populated-answered': deployChoice(),
  'betterui-phone-answered': deployChoice(),
} satisfies Readonly<Record<string, string>>

/** The fence `scene`'s card is handed; an id with none (the Saved cards scenes) gets an empty fence. */
export const fenceOf = (scene: string): string => new Map<string, string>(Object.entries(fences)).get(scene) ?? ''

function deployChoice(): string {
  return [
    'root = Card("Deploy strategy", "How should v2.4 roll out?", "rocket", [pick])',
    'pick = Choice([Option("Canary", "5% first, watch errors for 15 min", "flask"), Option("Blue-green", "Instant rollback, 2x capacity", "refresh"), Option("Rolling", "One pod at a time", "cube")])',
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

/** The card's stored state as `betterui.state.get` answers it: a card nobody touched, or one answered once. */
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
  { operation: 'betterui.state.get', reply: { ok: true as const, output: state } },
  { operation: 'betterui.saved.list', reply: { ok: true as const, output: { cards: [] } } },
]

/** The Saved cards panel's list: two pinned from threads and one imported, newest first. */
const savedCards = {
  cards: [
    { id: 's3', title: 'Weekly revenue', source: dashboard(), vars: {}, threadId: 't1', createdAt: Date.UTC(2026, 11, 20, 9, 30) },
    {
      id: 's2',
      title: 'Deploy strategy',
      source: 'root = Card("Deploy strategy", [pick])\npick = Choice("How should 4.2 roll out?", ["Canary", "Blue-green", "Rolling"])',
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

const savedReads = [{ operation: 'betterui.saved.list', reply: { ok: true as const, output: savedCards } }]

export default defineScenes({
  plugin: 'betterui',
  scenes: [
    { id: 'betterui-empty', label: 'An empty betterui fence shows its (empty) code', state: 'empty', viewport: 'desktop', fixtures: reads() },
    {
      id: 'betterui-loading',
      label: 'The card draws its starting values, locked, while its stored state is read',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [],
    },
    {
      id: 'betterui-error',
      label: 'A program with broken lines draws the rest and folds the lines left out',
      state: 'error',
      viewport: 'desktop',
      fixtures: reads(),
    },
    {
      id: 'betterui-populated',
      label: 'A dashboard: metrics, an area chart, a table and suggestions',
      state: 'populated',
      viewport: 'desktop',
      fixtures: reads(),
    },
    { id: 'betterui-populated-wizard', label: 'A booking wizard on its first step', state: 'populated', viewport: 'desktop', fixtures: reads() },
    {
      id: 'betterui-populated-answered',
      label: 'A choice answered once: locked, the pick marked, Change to answer again',
      state: 'populated',
      viewport: 'desktop',
      fixtures: reads(stored({ locked: true, answered: ['Canary'] })),
    },
    { id: 'betterui-phone', label: 'The same dashboard on a phone', state: 'phone', viewport: 'phone', fixtures: reads() },
    {
      id: 'betterui-phone-answered',
      label: 'The answered choice on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: reads(stored({ locked: true, answered: ['Canary'] })),
    },
    { id: 'betterui-saved', label: 'Saved cards: two pinned from threads and one imported', state: 'populated', viewport: 'desktop', fixtures: savedReads },
    { id: 'betterui-saved-phone', label: 'Saved cards on a phone', state: 'phone', viewport: 'phone', fixtures: savedReads },
  ],
})
