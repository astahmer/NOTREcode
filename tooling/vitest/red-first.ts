import { BaseSequencer, type TestSpecification } from 'vitest/node'

/** Moves the named files to the front, in the order they are named; the others keep theirs. */
const namedFirst = <A>(input: { readonly items: ReadonlyArray<A>; readonly named: ReadonlyArray<string>; readonly fileOf: (item: A) => string }) => {
  const place = new Map(input.named.map((file, index) => [file, index]))
  const at = (item: A) => place.get(input.fileOf(item)) ?? input.named.length

  return input.items.toSorted((a, b) => at(a) - at(b))
}

const named = (value: string | undefined): ReadonlyArray<string> => (value ?? '').split(/\s+/u).filter(file => file !== '')

/**
 * Vitest's own order (last failed, then longest first) with the files a landing gate expects to be red in front:
 * `LAND_RED_FIRST` names them, separated by spaces (`lander red-first` picks them, `land-git.sh` exports them, `vitest.config.ts`
 * reads it). The name has no `NOTRECODE_` prefix because the result cache keys on every variable that has one, and an order
 * changes no result.
 */
const sequencer = (files: ReadonlyArray<string>) =>
  class extends BaseSequencer {
    override async sort(specifications: Array<TestSpecification>): Promise<Array<TestSpecification>> {
      const root = `${this.ctx.config.root}/`

      return namedFirst({
        items: await super.sort(specifications),
        named: files,
        fileOf: ({ moduleId }) => (moduleId.startsWith(root) ? moduleId.slice(root.length) : moduleId),
      })
    }
  }

export const RedFirst = { named, namedFirst, sequencer }
