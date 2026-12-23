import type { AnyOperation } from '@notrecode/kernel/operation'

/**
 * Every operation `operation` may look up by id, as its contract names them (`callsOthersById`) and as the contracts it
 * names do in turn. `undefined` when one of them says nobody can name them (`true`). Empty when it calls nobody by id.
 */
export const callsOf = (operation: string, contractOf: (id: string) => Pick<AnyOperation, 'callsOthersById'> | undefined): ReadonlySet<string> | undefined => {
  const seen = new Set<string>()
  const waiting = [operation]
  for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
    const calls = contractOf(id)?.callsOthersById
    if (calls === true) return undefined
    for (const each of calls ?? []) {
      if (seen.has(each)) continue
      seen.add(each)
      waiting.push(each)
    }
  }
  return seen
}
