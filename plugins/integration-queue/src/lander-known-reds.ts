/**
 * The fleet lander's known reds (one-landing-path P16): failing unit test ids at main's tip, so a refusal says "already
 * red on main" or "new". Line 1 is `main <sha> <time>`, then `checked <file>` and `red <file> > <test>` rows. A row whose
 * file ran without that test failing is green now and goes (rows were once only carried forward, and the list reached
 * 107 while main was green); only a gate that lands or a rerun of main itself drops rows, never a refused gate.
 */

const redPrefix = 'red '

const redId = (line: string) => (line.startsWith(redPrefix) ? line.slice(redPrefix.length) : undefined)

const fileOf = (id: string) => id.split(' > ')[0] ?? id

const linesOf = (text: string) => (text === '' ? [] : (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n'))

const joinLines = (lines: ReadonlyArray<string>) => lines.map(line => `${line}\n`).join('')

const valuesAfter = (input: { readonly text: string; readonly prefixes: ReadonlyArray<string> }) =>
  linesOf(input.text).flatMap(line => {
    const prefix = input.prefixes.find(candidate => line.startsWith(`${candidate} `))

    return prefix === undefined ? [] : [line.slice(prefix.length + 1)]
  })

/** A system file is never covered by `checked *`: that row stands for the unit project only. */
const isChecked = (input: { readonly rows: ReadonlySet<string>; readonly file: string }) =>
  input.rows.has(`checked ${input.file}`) || (!input.file.endsWith('.system.test.ts') && input.rows.has('checked *'))

export const LanderKnownReds = {
  redIds: (knownReds: string) => knownReds.split('\n').flatMap(line => redId(line) ?? []),
  fileOf,
  mainOf: (knownReds: string) => linesOf(knownReds)[0]?.split(' ')[1],
  forNewMain: (input: { readonly main: string; readonly time: string; readonly carried: ReadonlyArray<string> }) =>
    joinLines([`main ${input.main} ${input.time}`, ...input.carried.map(id => `${redPrefix}${id}`)]),
  unchecked: (input: { readonly knownReds: string; readonly ids: ReadonlyArray<string> }) => {
    const rows = new Set(linesOf(input.knownReds))

    return [...new Set(input.ids.map(fileOf))].toSorted().filter(file => !isChecked({ rows, file }))
  },
  addRows: (input: { readonly knownReds: string; readonly rows: ReadonlyArray<string> }) =>
    joinLines([...new Set([...linesOf(input.knownReds), ...input.rows])]),
  answers: (answered: string) => ({
    checked: valuesAfter({ text: answered, prefixes: ['green', 'red'] }),
    green: valuesAfter({ text: answered, prefixes: ['green'] }),
    unknown: valuesAfter({ text: answered, prefixes: ['unknown'] }),
  }),
  mainReds: (input: { readonly knownReds: string; readonly greenFiles: ReadonlyArray<string> }) => {
    const green = new Set(input.greenFiles)

    return linesOf(input.knownReds)
      .flatMap(line => redId(line) ?? [])
      .filter(id => !green.has(fileOf(id)))
  },
  dropPassed: (input: { readonly knownReds: string; readonly ranFiles: ReadonlyArray<string>; readonly failingIds: ReadonlyArray<string> }) => {
    if (input.ranFiles.length === 0 || input.knownReds === '') return input.knownReds
    const ran = new Set(input.ranFiles)
    const failing = new Set(input.failingIds)
    const kept = linesOf(input.knownReds).filter(line => {
      const id = redId(line)

      return id === undefined || !ran.has(fileOf(id)) || failing.has(id)
    })

    return joinLines([...new Set(kept)])
  },
}
