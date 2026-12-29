import { vi } from 'vitest'

export const useBrowserPage = (refusesToWrite: () => boolean = () => false): Map<string, string> => {
  const held = new Map<string, string>()
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('localStorage', {
    getItem: (name: string) => held.get(name) ?? null,
    setItem: (name: string, value: string) => {
      if (refusesToWrite()) {
        throw new Error('QuotaExceededError')
      }
      held.set(name, value)
    },
    removeItem: (name: string) => void held.delete(name),
  })
  return held
}
