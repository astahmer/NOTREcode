import { Efforts, type ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'

/** `gemini-4-neon-high<TAB>Gemini Neon (High)`: the id, then its name with the reasoning level last. */
const listedLine = /^([\w.-]+)\t(.+)$/
const suffixed = /^(.+)-([a-z]+)$/

/** The model an id runs and the level it names, when its suffix is a reasoning level. */
const partsOf = (id: string) => {
  const [, base = id, suffix = ''] = suffixed.exec(id) ?? []
  const [level] = Efforts.among([suffix])
  return level === undefined ? undefined : { base, suffix, level }
}

/** The ids Antigravity's CLI spells one per reasoning level (`gemini-4-neon-high`), read as a model and its levels. */
export class AntigravityModels {
  /**
   * What `agy models` printed, one entry per model: `--model` takes the id without its level. An id is split only when
   * its name ends with the same level, so a model whose own name ends in such a word stays whole.
   */
  static grouped(lines: ReadonlyArray<string>): ReadonlyArray<{ readonly id: string; readonly efforts: ReadonlyArray<ReasoningEffort> }> {
    const levels = new Map<string, Array<ReasoningEffort>>()
    for (const line of lines) {
      const [, id, name] = listedLine.exec(line.trim()) ?? []
      if (id === undefined || name === undefined) continue
      const parts = partsOf(id)
      const split = parts !== undefined && name.toLowerCase().endsWith(`(${parts.suffix})`) ? parts : undefined
      const model = split?.base ?? id
      levels.set(model, [...(levels.get(model) ?? []), ...(split === undefined ? [] : [split.level])])
    }
    return [...levels].map(([id, names]) => ({ id, efforts: Efforts.among(names) }))
  }

  /** The model `gemini-4-neon-high` runs, `gemini-4-neon`; `undefined` for an id that ends in no level. */
  static withoutLevel(model: string): string | undefined {
    return partsOf(model)?.base
  }

  /**
   * Whether `model` is a listed model spelled with one of its levels, as older lists did and a thread may still name it:
   * agy runs that id too.
   */
  static namesLevelOf(model: string, efforts: Readonly<Record<string, ReadonlyArray<ReasoningEffort>>> | undefined): boolean {
    const parts = partsOf(model)
    return parts !== undefined && (efforts?.[parts.base] ?? []).includes(parts.level)
  }
}
