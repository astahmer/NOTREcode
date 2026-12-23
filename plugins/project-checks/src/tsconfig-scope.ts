import { Option, Schema } from 'effect'

/** The fields that say which files a tsconfig covers, never how they compile. */
const scopeFields = ['include', 'exclude', 'files'] as const

const Tsconfig = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
const Patterns = Schema.Array(Schema.String)

/** What a pattern may cover: the folder or file it names, or everything after the text before its first wildcard. */
interface Reach {
  readonly path: string
  readonly open: boolean
}

const reachOf = (directory: string, pattern: string): Option.Option<Reach> => {
  const text = pattern.replace(/^\.\//u, '').replace(/\/+$/u, '')
  const wildcard = text.search(/[*?]/u)
  const fixed = wildcard === -1 ? text : text.slice(0, wildcard)
  // A pattern with no fixed start, or one that leaves the folder, may cover anything.
  if (fixed === '' || fixed === '.' || /^\/|\$\{|(^|\/)\.\.(\/|$)/u.test(text)) return Option.none()
  return Option.some({ path: directory === '.' ? fixed : `${directory}/${fixed}`, open: wildcard !== -1 })
}

/**
 * A tsconfig edit that moves only `include`, `exclude` or `files`, as a test of which paths it may cover differently.
 * `none` is the whole project: any other field moved, a side does not decode as plain JSON, a moved field is missing on
 * one side (its default covers the folder), or a moved entry has no fixed start.
 *
 * The list is not only the typecheck's: Vite 8 compiles a file its tsconfig does not cover without that config's options,
 * so a file that leaves `include` loses `verbatimModuleSyntax` and with it its unused imports (measured on vite 8.4.4). The
 * tests that load a file under a moved entry therefore still run.
 */
const covers = (input: {
  readonly path: string
  readonly before: Option.Option<string>
  readonly after: Option.Option<string>
}): Option.Option<(file: string) => boolean> => {
  const decode = (side: Option.Option<string>) => Option.flatMap(side, Schema.decodeUnknownOption(Tsconfig))
  const [before, after] = [decode(input.before), decode(input.after)]
  if (Option.isNone(before) || Option.isNone(after)) return Option.none()
  const [was, is] = [before.value, after.value]
  const moved = [...new Set([...Object.keys(was), ...Object.keys(is)])].filter(key => JSON.stringify(was[key]) !== JSON.stringify(is[key]))
  const directory = input.path.includes('/') ? input.path.slice(0, input.path.lastIndexOf('/')) : '.'
  const reaches: Array<Reach> = []
  for (const key of moved) {
    if (!scopeFields.some(field => field === key)) return Option.none()
    const [left, right] = [Schema.decodeUnknownOption(Patterns)(was[key]), Schema.decodeUnknownOption(Patterns)(is[key])]
    if (Option.isNone(left) || Option.isNone(right)) return Option.none()
    const entries = [...left.value.filter(entry => !right.value.includes(entry)), ...right.value.filter(entry => !left.value.includes(entry))]
    for (const entry of entries) {
      const reach = reachOf(directory, entry)
      if (Option.isNone(reach)) return Option.none()
      reaches.push(reach.value)
    }
  }

  return Option.some(file => reaches.some(({ path, open }) => (open ? file.startsWith(path) : file === path || file.startsWith(`${path}/`))))
}

/** Which files a tsconfig edit may compile differently, when it moved nothing but the lists that say what it covers. */
export class TsconfigScope {
  static readonly isTsconfig = (path: string): boolean => /(^|\/)tsconfig[^/]*\.json$/u.test(path)
  static readonly covers = covers
}
