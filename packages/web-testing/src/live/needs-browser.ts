/**
 * A claim the in-process page cannot prove: it has no layout, no style cascade, no real focus ring, no navigation and no
 * second tab. The error names what was asked, so the case opens a browser again instead of passing on a made-up answer.
 */
export class NeedsBrowser extends Error {
  override readonly name = 'NeedsBrowser'
  readonly asked: string
  constructor(asked: string) {
    super(`${asked} needs a browser: this page is drawn without layout in the test's own process. Open this case with openSession.`)
    this.asked = asked
  }
}

/** What a test may not read from an undrawn page. Read by the test's own code only: the app still measures what it wants. */
const measured = {
  element: ['getBoundingClientRect', 'checkVisibility'],
  sizes: ['clientWidth', 'clientHeight', 'scrollWidth', 'scrollHeight', 'scrollTop', 'scrollLeft'],
  html: ['offsetWidth', 'offsetHeight', 'offsetTop', 'offsetLeft', 'offsetParent'],
} as const

type Restore = () => void

type Measured = EventTarget | typeof globalThis

/** The object of the prototype chain that holds `name` itself. */
const ownerOf = (target: Measured, name: string) => {
  let holder: object | null = target
  while (holder !== null && !Object.hasOwn(holder, name)) holder = Object.getPrototypeOf(holder)
  return holder
}

const replace = (target: Measured, name: string, make: (own: PropertyDescriptor) => PropertyDescriptor): Restore => {
  const owner = ownerOf(target, name)
  const own = owner === null ? undefined : Object.getOwnPropertyDescriptor(owner, name)
  if (owner === null || own === undefined) return () => undefined
  Object.defineProperty(owner, name, { ...make(own), configurable: true })

  return () => void Object.defineProperty(owner, name, own)
}

/**
 * Runs a test's `evaluate` callback with every measurement refused. The app's own handlers, reached when the callback
 * clicks or dispatches, measure as usual: the refusal steps aside for the length of a dispatch.
 */
export const withoutMeasures = <A>(run: () => A): A => {
  let dispatches = 0
  const refuse =
    (name: string) =>
    (own: PropertyDescriptor): PropertyDescriptor => {
      const get = own.get
      const value: unknown = own.value
      return get === undefined
        ? {
            writable: true,
            value: function (this: Measured, ...args: ReadonlyArray<unknown>) {
              if (dispatches === 0) throw new NeedsBrowser(name)
              return typeof value === 'function' ? value.apply(this, args) : value
            },
          }
        : {
            get: function (this: Measured) {
              if (dispatches === 0) throw new NeedsBrowser(name)
              return get.call(this)
            },
            ...(own.set === undefined ? {} : { set: own.set }),
          }
    }
  const restores = [
    ...[...measured.element, ...measured.sizes].map(name => replace(Element.prototype, name, refuse(name))),
    ...measured.html.map(name => replace(HTMLElement.prototype, name, refuse(name))),
    replace(globalThis, 'getComputedStyle', refuse('getComputedStyle')),
    replace(EventTarget.prototype, 'dispatchEvent', own => ({
      writable: true,
      value: function (this: Measured, ...args: ReadonlyArray<unknown>) {
        dispatches++
        try {
          return own.value.apply(this, args)
        } finally {
          dispatches--
        }
      },
    })),
  ]
  try {
    return run()
  } finally {
    for (const restore of restores.toReversed()) restore()
  }
}
