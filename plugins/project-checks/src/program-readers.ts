import { Effect } from 'effect'

/**
 * Who runs a program: a file the repository keeps for a child process (`*.sh`, `*.py`), which no import names and no read
 * trace sees. A unit file runs it when it, or a module it loaded, spells the program's name and finds the checkout, and
 * when anything it loaded can start a process: the module that names a script often hands the command line to another one
 * that spawns it. A program that names the changed one stands for it, however long
 * the chain: a test starts `own-timeout-stub.sh`, and the stub sources `land-git.sh` (2026-12-23: an edit of the lander
 * selected none of the tests that only name their stub).
 */

const programs = /\.(?:sh|bash|zsh|py)$/u

const isProgram = (path: string) => programs.test(path)

/** A program's name as code spells it, with the folders in front of it that are written out. */
const spelled = /[\w@./-]*[\w-]\.(?:sh|bash|zsh|py)\b/gu

/** A folder kept in a shell variable (`$HERE/run.sh`): which one is not known here, so the name is looked for in every place. */
const variableFolder = /\$\w+(?=\/)/gu

/** The modules a Python program imports: `from .a.b import c`, `import a, b as c`. */
const imported = /^[ \t]*(?:from[ \t]+([\w.]+)[ \t]+import\b|import[ \t]+([\w., \t]+))/gmu

/** Every program `text` names: by file name, and in Python by module name. */
const namesIn = (from: string, text: string) => {
  const modules = from.endsWith('.py') ? [...text.matchAll(imported)].flatMap(([, one, many = '']) => (one ?? many).split(',')) : []
  const files = modules.map(name => name.trim().replace(/\s.*$/u, '').replace(/^\.+/u, '').replaceAll('.', '/'))

  return new Set([...(text.replace(variableFolder, '').match(spelled) ?? []), ...files.filter(file => file !== '').map(file => `${file}.py`)])
}

const baseOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/** A program's text without its comment lines: a note that mentions another script does not run it. */
const withoutComments = (text: string) => text.replace(/^\s*#.*$/gmu, '')

/** `folder/name` with its `.` and `..` segments resolved; both are `/`-joined paths of the checkout. */
const joined = (folder: string, name: string) => {
  const out: Array<string> = []
  for (const part of `${folder}/${name}`.split('/')) {
    if (part === '..') out.pop()
    else if (part !== '' && part !== '.') out.push(part)
  }

  return out.join('/')
}

/** Where a name can point: beside the file that spells it, one folder up (`$(dirname "$0")/..` hides the step), or from the root. */
const places = (from: string, name: string) => {
  const folder = from.split('/').slice(0, -1).join('/')

  return [...new Set([joined(folder, name), joined(`${folder}/..`, name), joined('', name)])]
}

/**
 * Per module, the changed programs its code names, directly or through the programs it names, and in how many steps a path
 * leads there: 1 for one it names itself, 2 for one the program it names does. A name that leads elsewhere, as in the title
 * of a test, counts for the program too, but in no number of steps (`Infinity`). Paths are relative to the checkout.
 */
const namesPrograms = <R>(input: {
  readonly changed: ReadonlyArray<string>
  /** A file's text, `''` when there is none. */
  readonly text: (file: string) => Effect.Effect<string, never, R>
}) => {
  const byName = Map.groupBy(input.changed, baseOf)
  const texts = new Map<string, string>()
  const programText = Effect.fnUntraced(function* (file: string) {
    const text = texts.get(file) ?? withoutComments(yield* input.text(file))
    texts.set(file, text)

    return text
  })

  return Effect.fn('test-select program names')(function* (module: { readonly path: string; readonly code: string }) {
    const found = new Map<string, number>()
    const seen = new Set<string>()
    let wave = [{ from: module.path, text: module.code }]
    for (let steps = 1; wave.length > 0; steps++) {
      const named = wave.flatMap(({ from, text }) => [...namesIn(from, text)].map(name => ({ from, name })))
      for (const { from, name } of named)
        for (const path of byName.get(baseOf(name)) ?? [])
          found.set(path, Math.min(found.get(path) ?? Infinity, places(from, name).includes(path) ? steps : Infinity))
      const next = new Set(named.flatMap(({ from, name }) => places(from, name)).filter(place => !seen.has(place)))
      for (const place of next) seen.add(place)
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a program's names are known once it is read
      const read = yield* Effect.forEach(next, place => Effect.map(programText(place), text => ({ from: place, text })))
      wave = read.filter(({ text }) => text !== '')
    }

    return found
  })
}

/** The programs among changed paths, and the ones a module's code names. */
export class ProgramReaders {
  static readonly isProgram = isProgram
  static readonly namesPrograms = namesPrograms
}
