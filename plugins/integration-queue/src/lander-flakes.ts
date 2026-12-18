/**
 * The fleet lander's known flakes (one-landing-path P16): flakes.txt rows are `<date> <time> line=<branches> <id>`. A new
 * red whose id was recorded on or after the cut day is a flake without the rerun; an id whose test file the line itself
 * edited is that line's red and still reruns.
 */

const flakeRow = /^([0-9]{4}-[0-9]{2}-[0-9]{2}) [0-9]{2}:[0-9]{2}:[0-9]{2} line=[^ ]* (.+)$/u

export const LanderFlakes = {
  recent: (input: { readonly flakes: string; readonly cut: string }) =>
    [
      ...new Set(
        input.flakes.split('\n').flatMap(line => {
          const row = flakeRow.exec(line)
          const day = row?.[1]
          const id = row?.[2]

          return day === undefined || id === undefined || day < input.cut ? [] : [id]
        }),
      ),
    ].toSorted(),
  moveKnown: (input: { readonly known: ReadonlyArray<string>; readonly newIds: ReadonlyArray<string>; readonly tests: ReadonlyArray<string> }) => {
    const tests = new Set(input.tests)
    const fresh = new Set(input.newIds)
    const flaky = input.known.filter(id => id !== '' && fresh.has(id) && !tests.has(id.split(' ')[0] ?? id))
    const moved = new Set(flaky)

    return { flaky, newIds: input.newIds.filter(id => !moved.has(id)) }
  },
}
