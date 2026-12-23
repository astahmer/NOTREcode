import { Effect } from 'effect'
import HistoryItemList from 'happy-dom/lib/history/HistoryItemList.js'
import { builtinEnvironments } from 'vitest/runtime'

type Globals = Map<string, PropertyDescriptor>

/** Effect keeps the fiber that runs now on `globalThis`: putting an older one back breaks whatever runs next. */
const isEffects = (name: string) => name.startsWith('~effect/')

const own = (): Globals => new Map(Object.entries(Object.getOwnPropertyDescriptors(globalThis)).filter(([name]) => !isEffects(name)))

const same = (left: PropertyDescriptor | undefined, right: PropertyDescriptor) =>
  left !== undefined && left.value === right.value && left.get === right.get && left.set === right.set

/** `replaceState` keeps the entries Forward goes to, as every browser does; happy-dom 21.0.4 drops them. */
HistoryItemList.prototype.replace = function (this: HistoryItemList, item: HistoryItemList['currentItem']) {
  this.items[this.items.indexOf(this.currentItem)] = item
  this.currentItem = item
}

/** What happy-dom's window adds to the process, or replaces in it. */
let page: Globals | undefined

const windowGlobals = async () => {
  if (page !== undefined) return page
  const before = own()
  await builtinEnvironments['happy-dom'].setup(globalThis, {})
  page = new Map([...own()].filter(([name, after]) => !same(before.get(name), after)))
  restore(before, page)
  return page
}

const restore = (before: Globals, added: Globals) => {
  for (const name of added.keys()) {
    const value = before.get(name)
    if (value === undefined) Reflect.deleteProperty(globalThis, name)
    else Object.defineProperty(globalThis, name, value)
  }
}

/**
 * The process has a document while the scope is open, and is plain Node again after it: test files share a worker. The
 * worker keeps one window, because the page's modules load once and hold on to the document they loaded with.
 */
export const documentInProcess = Effect.acquireRelease(
  Effect.promise(async () => {
    const added = await windowGlobals()
    const before = own()
    for (const [name, value] of added) Object.defineProperty(globalThis, name, value)
    return { before, added }
  }),
  ({ before, added }) => Effect.sync(() => restore(before, added)),
)
