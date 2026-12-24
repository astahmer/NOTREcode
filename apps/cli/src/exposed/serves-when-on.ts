import { builtinOperations } from './builtin-operations.gen.ts'
import { exposedPlan } from './plan.ts'
import { spells } from './spells.ts'

/**
 * Whether a default installation serves this line from `plugin` (`notre threads list` is the threads plugin's). A plugin
 * that is off lists no generated verb, so a hand-written group of the same name (`notre threads show`) would call the verb
 * unknown. It reads the whole operations table, so it is a module of its own: only that refusal loads it, never the
 * off-plugin guard (`./plugin-state.ts`) every typed command asks.
 */
export const servesWhenOn = (plugin: string, words: ReadonlyArray<string>): boolean =>
  exposedPlan.paths(builtinOperations.filter(each => each.origin?.plugin === plugin)).some(path => path.length > 1 && spells(path, words))
