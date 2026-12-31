import { Option, Schema } from 'effect'
import { Results } from '../test-select/results.ts'

/**
 * How fast the shard hosts are to each other, measured on the files they both ran. `host-durations.json` is
 * `results.json`'s shape with a host in the place of a project, in that host's own ms.
 */

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Results))

type Hosts = Results['projects']

const parse = (text: string): Hosts => Option.match(decode(text), { onNone: () => ({}), onSome: ({ projects }) => projects })

/** Two hosts are compared once this many files ran on both. */
const minCommonFiles = 20

const median = (values: ReadonlyArray<number>) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] ?? 1

type Files = Hosts[string]['files']

/** How many times longer the host of `to` takes than the host of `from`: the median over the files both ran, undefined under 20. */
const ratio = (input: { readonly from: Files | undefined; readonly to: Files | undefined }) => {
  const both = Object.entries(input.from ?? {}).flatMap(([file, { duration }]) => {
    const other = input.to?.[file]?.duration
    return other !== undefined && other > 0 && duration > 0 ? [other / duration] : []
  })

  return both.length < minCommonFiles ? undefined : median(both)
}

export const HostSpeed = { parse, ratio }
