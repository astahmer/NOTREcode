/** The worker also goes quiet during system sleep. A late tick restarts the observation window. */
export const pageWatch = () => {
  let last = 0
  let answered = 0
  let reported = false
  return {
    answer(now: number) {
      last = answered = now
      reported = false
    },
    tick(now: number) {
      if (now - last > 2000) answered = now
      last = now
      if (reported || now - answered < 5000) return false
      reported = true
      return true
    },
  }
}

interface Script {
  readonly duration: number
  readonly sourceURL: string
  readonly sourceFunctionName: string
}

export const frameOf = (entry: { readonly duration: number; readonly scripts?: ReadonlyArray<Script> }, origin: string) => {
  let top: Script | undefined
  for (const candidate of entry.scripts ?? []) if (!top || candidate.duration > top.duration) top = candidate
  const prefix = origin + '/assets/'
  const source = top?.sourceURL ?? ''
  const script = source.startsWith(prefix) ? (/^([\w-]{1,76}\.js)(?:[?#]|$)/u.exec(source.slice(prefix.length))?.[1] ?? '') : ''
  const name = top?.sourceFunctionName ?? ''
  return { ms: Math.round(entry.duration), script, fn: script !== '' && /^[\w$]{1,80}$/u.test(name) ? name : '' }
}

export interface PageSample {
  readonly build: string
  readonly view: string
  readonly command: string
  readonly panels: number
  readonly actions: number
  readonly frame: ReturnType<typeof frameOf> | null
}
