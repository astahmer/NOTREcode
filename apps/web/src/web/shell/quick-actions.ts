/* oxlint-disable antislop/no-export-bag -- the quick actions module's one seam: the button view, the update and the tests read these pure helpers and constants by name, and it imports nothing from the shell so the entry chunk carries it alone. */
import { Command, Component } from '@effect/ui'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { Effect, Option, Schema } from 'effect'

/**
 * The phone corner button's quick actions: the ids it can hold (built-ins and any shell action `page.<name>`), the arc
 * geometry that fans them out, and the action this device picked last. No shell imports live here: the entry chunk
 * already carries it.
 */

export const quickActionIds = ['new-thread', 'search', 'inbox', 'threads', 'settings'] as const
export type BuiltinQuickAction = (typeof quickActionIds)[number]
/** A shell action id (`page.<name>`) a quick action can run as a palette command. */
const pageActionPattern = /^page\.[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)*$/u
export const QuickAction = Schema.Union([Schema.Literals(quickActionIds), Schema.String.check(Schema.isPattern(pageActionPattern))])
export type QuickAction = typeof QuickAction.Type

export const defaultQuickActions: ReadonlyArray<QuickAction> = ['new-thread', 'search', 'inbox', 'settings']
/** The most actions the phone's fan can hold. */
export const maxQuickActions = 4

export type QuickActionIcon = 'compose' | 'search' | 'bell' | 'threads' | 'settings'
const quickActionCatalog = {
  'new-thread': { label: 'New thread', icon: 'compose' },
  search: { label: 'Search', icon: 'search' },
  inbox: { label: 'Inbox', icon: 'bell' },
  threads: { label: 'Threads', icon: 'threads' },
  settings: { label: 'Settings', icon: 'settings' },
} satisfies Record<BuiltinQuickAction, { readonly label: string; readonly icon: QuickActionIcon }>

/** The fan's CSS-pixel measurements: radius of the arc, dead zone around the button, cancel distance, hold and slop. */
export const fan = { radius: 120, deadZone: 36, cancelBeyond: 160, holdMs: 250, slop: 8 } as const

const StoredActions = Schema.Array(Schema.String)
export const builtinQuickActionOf = (id: string): BuiltinQuickAction | undefined => quickActionIds.find(action => action === id)
export const isCommandQuickAction = (id: string): boolean => id.startsWith('page.')
export const isQuickActionId = (id: string): boolean => builtinQuickActionOf(id) !== undefined || pageActionPattern.test(id)

/** The palette commands that do what a built-in quick action does: binding one binds the built-in, never both. */
const builtinAliases = {
  'new-thread': 'page.thread.new',
  search: 'page.palette.open',
  inbox: undefined,
  threads: undefined,
  settings: 'page.settings.open',
} as const satisfies Record<BuiltinQuickAction, string | undefined>
/** The id a quick action is bound under: a palette command that repeats a built-in becomes that built-in. */
export const canonicalQuickAction = (id: QuickAction): QuickAction => quickActionIds.find(builtin => builtinAliases[builtin] === id) ?? id

/** The bound actions from a stored setting: known unique ids, at most four; none left falls back to the default. */
// oxlint-disable-next-line antislop/no-unknown-parameters -- the decoder entry: the config value arrives unparsed (`Schema.Json | undefined`) and the schema above decodes it before use.
export const boundOf = (value: unknown): ReadonlyArray<QuickAction> =>
  Option.match(Schema.decodeUnknownOption(StoredActions)(value), {
    onNone: () => defaultQuickActions,
    onSome: ids => {
      const bound: Array<QuickAction> = []
      for (const stored of ids) {
        if (!isQuickActionId(stored)) continue
        const id = canonicalQuickAction(stored)
        if (!bound.includes(id)) bound.push(id)
        if (bound.length === maxQuickActions) break
      }
      return bound.length === 0 ? defaultQuickActions : bound
    },
  })

/** Adds an action at the end when it is new, bindable and the list has room; otherwise the list is unchanged. */
export const addQuickAction = (bound: ReadonlyArray<QuickAction>, id: string): ReadonlyArray<QuickAction> => {
  if (!isQuickActionId(id)) return bound
  const plan = quickActionAddPlan(bound, id)
  return plan.kind === 'added' ? plan.bound : bound
}

/** Removes an action, keeping the last bound one; an id not bound leaves the list unchanged. */
export const removeQuickAction = (bound: ReadonlyArray<QuickAction>, id: string): ReadonlyArray<QuickAction> =>
  bound.length <= 1 || !bound.includes(id) ? bound : bound.filter(each => each !== id)

/** Moves an action one step (`-1` up, `1` down) when it has a neighbour; otherwise the list is unchanged. */
export const moveQuickAction = (bound: ReadonlyArray<QuickAction>, id: string, step: number): ReadonlyArray<QuickAction> => {
  const at = bound.indexOf(id)
  const to = at + step
  if (at < 0 || step === 0 || to < 0 || to >= bound.length) return bound
  const next = [...bound]
  const [moved] = next.splice(at, 1)
  if (moved === undefined) return bound
  next.splice(to, 0, moved)
  return next
}

/** The action a device remembers when it is still bound, otherwise the first bound one. */
export const rememberedOf = (bound: ReadonlyArray<QuickAction>, stored: string): QuickAction =>
  bound.find(action => action === stored) ?? bound[0] ?? 'new-thread'

/** What adding a command to the bound actions does: nothing (already bound), append it, or ask which slot gives way. */
export type QuickActionAddPlan =
  | { readonly kind: 'bound'; readonly bound: ReadonlyArray<QuickAction> }
  | { readonly kind: 'added'; readonly bound: ReadonlyArray<QuickAction> }
  | { readonly kind: 'full'; readonly bound: ReadonlyArray<QuickAction> }

/**
 * Fewer than four bound appends `command`; four opens the replace sheet; one already bound changes nothing. A palette
 * command that repeats a built-in counts as that built-in (`page.thread.new` is `new-thread`).
 */
export const quickActionAddPlan = (bound: ReadonlyArray<QuickAction>, asked: QuickAction): QuickActionAddPlan => {
  const command = canonicalQuickAction(asked)
  if (bound.includes(command)) return { kind: 'bound', bound }
  if (bound.length >= maxQuickActions) return { kind: 'full', bound }
  return { kind: 'added', bound: [...bound, command] }
}

/** The bound actions with the slot at `index` replaced by `command`; an index off the list changes nothing. */
export const replacedQuickAction = (bound: ReadonlyArray<QuickAction>, index: number, command: QuickAction): ReadonlyArray<QuickAction> =>
  index < 0 || index >= bound.length ? bound : bound.map((id, at) => (at === index ? canonicalQuickAction(command) : id))

/** A shell action a `page.*` quick action names, as the fan reads it: its name and the title a person reads. */
export interface QuickActionCommand {
  readonly name: string
  readonly title: string
}

/** One bound action as the fan draws it: a built-in from its catalog entry, a command from its shell action. */
export interface QuickActionItem {
  readonly id: QuickAction
  readonly label: string
  readonly icon: QuickActionIcon | undefined
  readonly monogram: string
  readonly enabled: boolean
}

const leadingGenericWords = new Set(['open', 'show', 'toggle', 'go', 'the', 'a', 'an'])
const leadingArticles = new Set(['the', 'a', 'an'])
const monogramOf = (title: string): string => {
  const words = title.match(/[\p{L}\p{N}]+/gu) ?? []
  let first = 0
  if (words.length > 1 && leadingGenericWords.has((words[0] ?? '').toLowerCase())) {
    first = 1
    if (words.length > 2 && leadingArticles.has((words[1] ?? '').toLowerCase())) first = 2
  }
  const letter = [...(words[first] ?? '')].find(char => /[\p{L}\p{N}]/u.test(char))
  return letter === undefined ? '?' : letter.toUpperCase()
}

/**
 * The bound actions resolved for the fan: a built-in action is always ready; a `page.<name>` command takes the title
 * of the loaded shell action it names (and its first meaningful word's first letter as a monogram), and stays disabled
 * while none answers
 * (the actions chunk has not loaded, or the command's plugin is off).
 */
export const quickActionItems = (bound: ReadonlyArray<QuickAction>, commands?: ReadonlyArray<QuickActionCommand>): ReadonlyArray<QuickActionItem> =>
  bound.map(id => {
    const builtin = builtinQuickActionOf(id)
    if (builtin !== undefined) {
      const entry = quickActionCatalog[builtin]
      return { id, label: entry.label, icon: entry.icon, monogram: '', enabled: true }
    }
    const name = isCommandQuickAction(id) ? id.slice('page.'.length) : undefined
    const found = name === undefined ? undefined : commands?.find(action => action.name === name)
    if (found === undefined) return { id, label: id, icon: undefined, monogram: '?', enabled: false }
    return { id, label: found.title, icon: undefined, monogram: monogramOf(found.title), enabled: true }
  })

/** The action a tap on the corner button repeats: the remembered one while it is bound and enabled, else the first enabled bound one. */
export const repeatActionOf = (bound: ReadonlyArray<QuickAction>, last: QuickAction, commands?: ReadonlyArray<QuickActionCommand>): QuickAction | undefined => {
  const items = quickActionItems(bound, commands)
  const remembered = items.find(item => item.id === last)
  if (remembered?.enabled === true) return remembered.id
  return items.find(item => item.enabled)?.id
}

/** The arc's angles in degrees, evenly from west (180°) to north (90°); fewer than two actions have no fan. */
export const anglesFor = (n: number): ReadonlyArray<number> => (n < 2 ? [] : Array.from({ length: n }, (_, index) => 180 - (index * 90) / (n - 1)))

const round2 = (value: number): number => {
  const rounded = Math.round(value * 100) / 100
  return rounded === 0 ? 0 : rounded
}

/** Each bubble's offset from the button centre on the arc, rounded to 0.01 px. */
export const offsetsFor = (n: number): ReadonlyArray<{ readonly x: number; readonly y: number }> =>
  anglesFor(n).map(angle => {
    const radians = (angle * Math.PI) / 180
    return { x: round2(fan.radius * Math.cos(radians)), y: round2(-fan.radius * Math.sin(radians)) }
  })

export type Pick = number | 'center' | 'outside'

/** Which bubble a point (dx, dy from the button centre) picks: its index, the dead zone or outside the arc. */
export const pickAt = (n: number, dx: number, dy: number): Pick => {
  const distance = Math.hypot(dx, dy)
  if (distance <= fan.deadZone) return 'center'
  if (distance > fan.cancelBeyond) return 'outside'
  const offsets = offsetsFor(n)
  if (offsets.length === 0) return 'center'
  let nearest = 0
  let nearestSquared = Number.POSITIVE_INFINITY
  for (const [index, offset] of offsets.entries()) {
    const squared = (dx - offset.x) ** 2 + (dy - offset.y) ** 2
    if (squared < nearestSquared) {
      nearest = index
      nearestSquared = squared
    }
  }
  return nearest
}

/** The storage key holding the quick action this device picked last. */
export const quickActionsKey = 'notrecode.quick-actions.last'

/** The storage key holding when each quick action last ran on this device (epoch ms by id). */
export const quickActionsUsedKey = 'notrecode.quick-actions.used'

const StoredUsage = Schema.Record(Schema.String, Schema.Number)
const StoredUsageJson = Schema.fromJsonString(StoredUsage)

/** The stored quick action id: `''` when nothing is stored, or when there is no storage to read. */
export const readRememberedQuickAction = (): string => {
  try {
    return globalThis.localStorage.getItem(quickActionsKey) ?? ''
  } catch {
    return ''
  }
}

/** The last time each bound action ran on this device, by id; `{}` with no storage or unreadable data. */
export const readQuickActionUsage = (): Readonly<Record<string, number>> => {
  try {
    const raw = globalThis.localStorage.getItem(quickActionsUsedKey)
    if (raw === null || raw === '') return {}
    return Option.getOrElse(Schema.decodeUnknownOption(StoredUsageJson)(raw), () => ({}))
  } catch {
    return {}
  }
}

const rememberQuickActionUse = (action: QuickAction): void => {
  try {
    const usage = { ...readQuickActionUsage(), [action]: WallClock.currentTimeMillis() }
    globalThis.localStorage.setItem(quickActionsUsedKey, JSON.stringify(usage))
  } catch {
    // No storage: the replace sheet falls back to the last slot that is not the remembered action.
  }
}

/**
 * The bound slot the replace sheet pre-selects: the least recently used action (an action this device never ran is
 * older than one it did), or with no record at all the last slot that is not the remembered action.
 */
export const replaceSlotOf = (bound: ReadonlyArray<QuickAction>, last: QuickAction, usage: Readonly<Record<string, number>>): number => {
  if (bound.length === 0) return 0
  const usedAt = (index: number): number | undefined => {
    const at = usage[bound[index] ?? '']
    return typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : undefined
  }
  const fallback = (indices: ReadonlyArray<number>): number => [...indices].reverse().find(index => bound[index] !== last) ?? indices[0] ?? 0
  const known = bound.map((_, index) => index).filter(index => usedAt(index) !== undefined)
  if (known.length === 0) return fallback(bound.map((_, index) => index))
  const unknown = bound.map((_, index) => index).filter(index => usedAt(index) === undefined)
  if (unknown.length > 0) return fallback(unknown)
  let oldest = known[0] ?? 0
  for (const index of known) if ((usedAt(index) ?? 0) < (usedAt(oldest) ?? 0)) oldest = index
  return oldest
}

export const RememberQuickAction = Command.make('RememberQuickAction', { args: { action: QuickAction } }, ({ action }) =>
  Effect.sync(() => {
    try {
      globalThis.localStorage.setItem(quickActionsKey, action)
    } catch {
      // No storage: the next load falls back to the first bound action.
    }
    rememberQuickActionUse(action)
  }).pipe(Effect.as(Component.noop)),
)
