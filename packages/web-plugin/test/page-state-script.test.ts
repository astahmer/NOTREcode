/* oxlint-disable antislop/no-unknown-parameters, antislop/no-unknown-returns, antislop/no-unsafe-dictionary-type -- the script under test takes whatever an agent's page hands it, and these tests hand it wrong values on purpose. */
import { assert, describe, it } from '@effect/vitest'
import { SandboxedPage } from '../src/sandboxed-page.ts'

interface ScriptStateApi {
  readonly on: (listener: (values: Record<string, unknown>) => void) => void
  readonly set: (key: unknown, value: unknown) => void
}

interface ScriptGlobal {
  notre?: { readonly state: ScriptStateApi }
}

interface Timer {
  readonly ms: number
  readonly run: () => void
}

const fieldOf = (message: unknown, name: string): unknown => {
  if (typeof message !== 'object' || message === null || !(name in message)) return undefined
  const found = Object.entries(message).find(([key]) => key === name)
  return found?.[1]
}

const makePage = (options: { readonly userActivation?: boolean } = {}) => {
  const posted: Array<unknown> = []
  const warnings: Array<ReadonlyArray<unknown>> = []
  const errors: Array<ReadonlyArray<unknown>> = []
  const listeners = new Map<string, Array<(event: unknown) => void>>()
  const timers: Array<Timer> = []
  let nextPost = 0
  const parent = { postMessage: (message: unknown) => posted.push(message) }
  const addEventListener = (name: string, listener: (event: unknown) => void) => {
    const current = listeners.get(name) ?? []
    current.push(listener)
    listeners.set(name, current)
  }
  const navigator = options.userActivation === undefined ? {} : { userActivation: { isActive: options.userActivation } }
  const setTimeout = (callback: () => void, ms = 0) => {
    timers.push({ ms, run: callback })
  }
  const console = {
    warn: (...args: ReadonlyArray<unknown>) => warnings.push(args),
    error: (...args: ReadonlyArray<unknown>) => errors.push(args),
  }
  const globalObject: ScriptGlobal = {}
  // Runs the frame's own script string against hand-made globals, as a page would.
  // oxlint-disable-next-line typescript/no-new-func -- the script is a string to run in fake globals
  const execute = new Function('parent', 'addEventListener', 'navigator', 'setTimeout', 'console', 'globalThis', SandboxedPage.stateScript)
  execute(parent, addEventListener, navigator, setTimeout, console, globalObject)
  const dispatch = (name: string, event: unknown) => {
    for (const listener of listeners.get(name) ?? []) listener(event)
  }
  const runTimers = (ms: number) => {
    const due = timers.filter(timer => timer.ms === ms)
    for (const timer of due) {
      const index = timers.indexOf(timer)
      if (index >= 0) timers.splice(index, 1)
    }
    for (const timer of due) timer.run()
  }
  const flush = () => {
    let rounds = 0
    while (timers.some(timer => timer.ms === 0) && rounds < 100) {
      runTimers(0)
      rounds += 1
    }
  }
  const notre = () => {
    if (globalObject.notre === undefined) throw new Error('notre was not defined')
    return globalObject.notre
  }
  return {
    posted,
    warnings,
    errors,
    timers,
    dispatch,
    runTimers,
    flush,
    globalObject,
    notre,
    values: (seen: number, values: Record<string, unknown>, source: unknown = parent, post = ++nextPost) => {
      dispatch('message', { data: { type: 'notre.state-values', post, seen, values }, source })
    },
  }
}

describe('the page state script', () => {
  it('defines a frozen notre.state on globalThis that cannot be replaced', () => {
    const page = makePage()
    const descriptor = Object.getOwnPropertyDescriptor(page.globalObject, 'notre')
    assert.isDefined(descriptor)
    assert.isFalse(descriptor?.writable)
    assert.isFalse(descriptor?.configurable)
    assert.isTrue(Object.isFrozen(page.notre()))
    assert.isTrue(Object.isFrozen(page.notre().state))
    assert.isTrue(Object.isFrozen(page.notre().state.on))
    assert.isTrue(Object.isFrozen(page.notre().state.set))
  })

  it('posts notre.state-on once on the first on and calls a listener late when values are known', () => {
    const page = makePage()
    const seen: Array<Record<string, unknown>> = []
    page.notre().state.on(values => seen.push(values))
    assert.deepStrictEqual(page.posted, [{ type: 'notre.state-on' }])
    assert.lengthOf(seen, 0)

    page.values(0, { a: 1 })
    assert.deepStrictEqual(seen, [{ a: 1 }])

    let second = 0
    page.notre().state.on(() => {
      second += 1
    })
    assert.deepStrictEqual(page.posted, [{ type: 'notre.state-on' }], 'only the first on posts')
    assert.strictEqual(second, 0, 'never called inside on')
    page.flush()
    assert.strictEqual(second, 1)
  })

  it('gives each listener its own copy and rethrows a throwing listener from a timer', () => {
    const page = makePage()
    const seen: Array<Record<string, unknown>> = []
    page.notre().state.on(() => {
      throw new Error('boom')
    })
    page.notre().state.on(values => {
      values['a'] = 99
      seen.push(values)
    })
    page.notre().state.on(values => {
      seen.push(values)
    })
    page.values(0, { a: 1 })
    assert.deepStrictEqual(seen, [{ a: 99 }, { a: 1 }])
    assert.throws(() => page.flush(), /boom/)
    assert.lengthOf(page.errors, 0)
  })

  it('refuses set before values, a bad key and an unwritable value without throwing', () => {
    const page = makePage()
    const api = page.notre().state
    assert.doesNotThrow(() => api.set('a', 1))
    assert.lengthOf(page.warnings, 1)
    assert.lengthOf(page.posted, 0)

    page.values(0, {})
    assert.doesNotThrow(() => api.set(1, 'x'))
    assert.doesNotThrow(() => api.set('', 'x'))
    assert.doesNotThrow(() => api.set('k'.repeat(201), 'x'))
    const circular: Record<string, unknown> = {}
    circular['self'] = circular
    assert.doesNotThrow(() => api.set('a', circular))
    assert.doesNotThrow(() => api.set('a', () => undefined))
    assert.lengthOf(page.errors, 5)
    assert.lengthOf(page.posted, 0)
  })

  it('does nothing when set writes the JSON the key already has', () => {
    const page = makePage()
    let calls = 0
    page.notre().state.on(() => {
      calls += 1
    })
    page.values(0, { a: 1 })
    calls = 0
    page.notre().state.set('a', 1)
    page.flush()
    assert.lengthOf(page.posted, 1, 'only the state-on message')
    assert.strictEqual(calls, 0)

    page.notre().state.set('a', 2)
    assert.deepStrictEqual(page.posted.slice(1), [{ type: 'notre.state-set', n: 1, key: 'a', value: 2, pressed: false, at: 1 }])
    page.flush()
    assert.strictEqual(calls, 1)
    page.notre().state.set('a', 2)
    page.flush()
    assert.lengthOf(page.posted, 2)
    assert.strictEqual(calls, 1)
  })

  it('changes the local value at once, numbers each set and calls listeners once for several sets', () => {
    const page = makePage()
    const seen: Array<Record<string, unknown>> = []
    page.notre().state.on(values => seen.push(values))
    page.values(0, {})
    seen.length = 0
    page.notre().state.set('a', 1)
    page.notre().state.set('b', 2)
    assert.lengthOf(seen, 0, 'called soon, not inside set')
    assert.deepStrictEqual(page.posted.slice(1), [
      { type: 'notre.state-set', n: 1, key: 'a', value: 1, pressed: false, at: 1 },
      { type: 'notre.state-set', n: 2, key: 'b', value: 2, pressed: false, at: 1 },
    ])
    page.flush()
    assert.deepStrictEqual(seen, [{ a: 1, b: 2 }])
    page.notre().state.set('a', 1)
    assert.lengthOf(page.posted, 3, 'the same local JSON posts nothing')
  })

  it('reports pressed from userActivation or from a recent pointerdown or keydown', () => {
    const active = makePage({ userActivation: true })
    active.notre().state.on(() => undefined)
    active.values(0, {})
    active.notre().state.set('a', 1)
    assert.strictEqual(fieldOf(active.posted[1], 'pressed'), true)

    const inactive = makePage({ userActivation: false })
    inactive.notre().state.on(() => undefined)
    inactive.values(0, {})
    inactive.dispatch('pointerdown', {})
    inactive.notre().state.set('a', 1)
    assert.strictEqual(fieldOf(inactive.posted[1], 'pressed'), false)

    const fallback = makePage()
    fallback.notre().state.on(() => undefined)
    fallback.values(0, {})
    fallback.notre().state.set('a', 1)
    assert.strictEqual(fieldOf(fallback.posted[1], 'pressed'), false)
    fallback.dispatch('pointerdown', {})
    fallback.notre().state.set('a', 2)
    assert.strictEqual(fieldOf(fallback.posted[2], 'pressed'), true)
    fallback.flush()
    fallback.runTimers(5000)
    fallback.notre().state.set('a', 3)
    assert.strictEqual(fieldOf(fallback.posted[3], 'pressed'), false)
    fallback.dispatch('keydown', {})
    fallback.notre().state.set('a', 4)
    assert.strictEqual(fieldOf(fallback.posted[4], 'pressed'), true)
  })

  it('takes values only from parent, replays unseen local sets and forgets acknowledged ones', () => {
    const page = makePage()
    const seen: Array<Record<string, unknown>> = []
    page.notre().state.on(values => seen.push(values))
    page.values(0, {})
    assert.deepStrictEqual(seen, [{}], 'the first values message calls the listener')
    page.values(0, {})
    assert.lengthOf(seen, 1, 'an unchanged message does not call')

    page.values(99, { a: 7 }, {})
    assert.deepStrictEqual(seen, [{}], 'another source is ignored')

    page.notre().state.set('a', 2)
    page.notre().state.set('b', 3)
    page.flush()
    assert.deepStrictEqual(seen.at(-1), { a: 2, b: 3 })
    const before = seen.length

    page.values(1, { a: 9, c: 4 })
    assert.strictEqual(seen.length, before + 1)
    assert.deepStrictEqual(seen.at(-1), { a: 9, c: 4, b: 3 }, 'unseen local b stays, acknowledged local a goes')

    const settled = seen.length
    page.values(2, { a: 9, c: 4, b: 3 })
    assert.strictEqual(seen.length, settled, 'same values again after forgetting local b does not call')
  })

  it('sends the post of the values message it last applied with each set', () => {
    const page = makePage()
    page.notre().state.on(() => undefined)
    page.values(0, {})
    page.notre().state.set('a', 1)
    page.values(0, { x: 1 }, undefined, 5)
    page.notre().state.set('b', 2)
    assert.deepStrictEqual(page.posted.slice(1), [
      { type: 'notre.state-set', n: 1, key: 'a', value: 1, pressed: false, at: 1 },
      { type: 'notre.state-set', n: 2, key: 'b', value: 2, pressed: false, at: 5 },
    ])
  })
})
