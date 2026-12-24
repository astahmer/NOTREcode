import { chunkTries } from '@notrecode/transport/chunk-tries'
import { Effect } from 'effect'
import type { HighlighterCore, LanguageRegistration } from 'shiki/core'

/**
 * The one syntax highlighter every web view draws code with (golden rule 15): the timeline's fenced blocks and the Files
 * viewer. Adopted from dshfiles' `plugin-ui/src/shiki-slim.ts` (MIT): shiki's core with the JavaScript regex engine (no
 * 620 kB Oniguruma WASM) and a curated grammar list, each grammar its own chunk, loaded the first time a block names it.
 * Nothing here is in the page's entry chunk: shiki and every grammar arrive through dynamic imports.
 *
 * The colours are the page's own tokens, not a theme's: shiki's CSS-variables theme names each token's role
 * (`var(--shiki-token-keyword)`), and each role maps to one class in `highlight-tones.ts`, so light, dark and every built-in
 * theme follow. This module defines no styles, so the highlighter's worker loads it without the page's stylesheet.
 * Tokens become elements in the caller's view, never HTML.
 */

/** Code larger than this stays plain: a viewer, not an IDE, and a long answer or a big file stays fast. */
export const highlightLimits = { bytes: 200_000, lines: 5_000 } as const

type Grammar = () => Promise<{ readonly default: ReadonlyArray<LanguageRegistration> }>

const typescript: Grammar = () => import('@shikijs/langs/typescript')
const tsx: Grammar = () => import('@shikijs/langs/tsx')
const shellscript: Grammar = () => import('@shikijs/langs/shellscript')
const markdown: Grammar = () => import('@shikijs/langs/markdown')
const yaml: Grammar = () => import('@shikijs/langs/yaml')
const docker: Grammar = () => import('@shikijs/langs/docker')

/**
 * Grammars by the name shiki registers them under. JavaScript reuses the TypeScript grammars, which highlight it
 * correctly; grammars that embed others (HTML, Vue, GraphQL) stay out because each drags a second large grammar along.
 */
const grammars = new Map(
  Object.entries({
    typescript,
    tsx,
    json: () => import('@shikijs/langs/json'),
    jsonc: () => import('@shikijs/langs/jsonc'),
    css: () => import('@shikijs/langs/css'),
    scss: () => import('@shikijs/langs/scss'),
    markdown,
    yaml,
    toml: () => import('@shikijs/langs/toml'),
    ini: () => import('@shikijs/langs/ini'),
    shellscript,
    nix: () => import('@shikijs/langs/nix'),
    rust: () => import('@shikijs/langs/rust'),
    go: () => import('@shikijs/langs/go'),
    python: () => import('@shikijs/langs/python'),
    sql: () => import('@shikijs/langs/sql'),
    make: () => import('@shikijs/langs/make'),
    diff: () => import('@shikijs/langs/diff'),
    docker,
  }),
)

/** A fence's language or a file's extension, lower-cased, to the grammar that draws it. */
const aliases = new Map(
  Object.entries({
    ts: 'typescript',
    mts: 'typescript',
    cts: 'typescript',
    typescript: 'typescript',
    js: 'typescript',
    mjs: 'typescript',
    cjs: 'typescript',
    javascript: 'typescript',
    tsx: 'tsx',
    jsx: 'tsx',
    json: 'json',
    jsonc: 'jsonc',
    json5: 'jsonc',
    css: 'css',
    scss: 'scss',
    md: 'markdown',
    markdown: 'markdown',
    yml: 'yaml',
    yaml: 'yaml',
    toml: 'toml',
    ini: 'ini',
    sh: 'shellscript',
    bash: 'shellscript',
    zsh: 'shellscript',
    shell: 'shellscript',
    shellscript: 'shellscript',
    console: 'shellscript',
    nix: 'nix',
    rs: 'rust',
    rust: 'rust',
    go: 'go',
    py: 'python',
    python: 'python',
    sql: 'sql',
    make: 'make',
    makefile: 'make',
    mk: 'make',
    diff: 'diff',
    patch: 'diff',
    docker: 'docker',
    dockerfile: 'docker',
  }),
)

/** The grammar for a fence's language (`ts`) or a file path (`src/a.ts`, `Dockerfile`); undefined for anything else. */
const languageOf = (hint: string): string | undefined => {
  const name = (hint.split('/').at(-1) ?? '').toLowerCase()
  if (name === '') return undefined
  const dot = name.lastIndexOf('.')
  return aliases.get(name) ?? (dot > 0 ? aliases.get(name.slice(dot + 1)) : undefined)
}

/** The roles shiki's CSS-variables theme names, as the page colours them. */
const Tones = ['keyword', 'string', 'comment', 'constant', 'function', 'parameter', 'punctuation', 'link'] as const
export type Tone = (typeof Tones)[number]

/** One run of text in one colour; `tone: null` is the code's own text colour. */
export interface Token {
  readonly text: string
  readonly tone: Tone | null
}

const toneByVariable: ReadonlyMap<string, Tone> = new Map([
  ['var(--shiki-token-keyword)', 'keyword'],
  ['var(--shiki-token-string)', 'string'],
  ['var(--shiki-token-string-expression)', 'string'],
  ['var(--shiki-token-comment)', 'comment'],
  ['var(--shiki-token-constant)', 'constant'],
  ['var(--shiki-token-function)', 'function'],
  ['var(--shiki-token-parameter)', 'parameter'],
  ['var(--shiki-token-punctuation)', 'punctuation'],
  ['var(--shiki-token-link)', 'link'],
])

const theme = 'notrecode'

let core: Promise<HighlighterCore> | undefined

/** One highlighter for the page, made on the first block that asks; grammars join it as blocks name them. */
const highlighter = (): Promise<HighlighterCore> => {
  core ??= Promise.all([import('shiki/core'), import('shiki/engine/javascript')]).then(([shiki, engine]) =>
    shiki.createHighlighterCore({
      themes: [shiki.createCssVariablesTheme({ name: theme, variablePrefix: '--shiki-', fontStyle: false })],
      langs: [],
      engine: engine.createJavaScriptRegexEngine(),
    }),
  )
  // A load that was cut off is not kept, or no block of the page would be coloured again.
  core.catch(() => {
    core = undefined
  })
  return core
}

const tokensOf = async (code: string, language: string): Promise<ReadonlyArray<ReadonlyArray<Token>>> => {
  const shiki = await highlighter()
  if (!shiki.getLoadedLanguages().includes(language)) {
    const grammar = grammars.get(language)
    if (grammar === undefined) return []
    await shiki.loadLanguage(...(await grammar()).default)
  }
  return shiki
    .codeToTokensBase(code, { lang: language, theme })
    .map(line => line.map(token => ({ text: token.content, tone: toneByVariable.get(token.color ?? '') ?? null })))
}

/**
 * `code` as lines of tokens in `language` (a fence's name or a file path), or null when it stays plain: a language this
 * list has no grammar for, code over `highlightLimits` (`maxBytes`, the code viewer's setting, replaces both caps), or a grammar or
 * chunk that failed to load.
 */
const lines = Effect.fn('code highlight')(function* (input: { readonly code: string; readonly language: string; readonly maxBytes?: number }) {
  const language = languageOf(input.language)
  if (language === undefined || input.code.length > (input.maxBytes ?? highlightLimits.bytes)) return null
  if (input.maxBytes === undefined && input.code.split('\n', highlightLimits.lines + 2).length > highlightLimits.lines + 1) return null
  const tokens = yield* chunkTries(() => tokensOf(input.code, language)).pipe(Effect.orElseSucceed(() => []))

  return tokens.length === 0 ? null : tokens
})

/** A run of one line's text: its highlighter tone (null for plain) and, when a match covers it, which match. */
interface Piece<T> {
  readonly text: string
  readonly tone: T | null
  /** The index of the match (in the file's match list) this run belongs to; null outside every match. */
  readonly match: number | null
}

/**
 * One line's tokens cut at the edges of the ranges on it, so a mark (a find match, a changed word) draws over the colours
 * without losing them. `ranges` carry their index in the caller's own list (the Files find box, the Review word marks).
 */
const splitPieces = <T>(input: {
  readonly tokens: ReadonlyArray<{ readonly text: string; readonly tone: T | null }>
  readonly ranges: ReadonlyArray<{ readonly start: number; readonly end: number; readonly index: number }>
}): ReadonlyArray<Piece<T>> => {
  if (input.ranges.length === 0) return input.tokens.map(token => ({ text: token.text, tone: token.tone, match: null }))
  const cuts = [...new Set(input.ranges.flatMap(range => [range.start, range.end]))]
  const pieces: Array<Piece<T>> = []
  let offset = 0
  for (const token of input.tokens) {
    const end = offset + token.text.length
    const inside = cuts.filter(cut => cut > offset && cut < end)
    const edges = [offset, ...inside, end]
    for (const [at, from] of edges.slice(0, -1).entries()) {
      const to = edges[at + 1] ?? end
      const range = input.ranges.find(each => from >= each.start && to <= each.end)
      pieces.push({ text: token.text.slice(from - offset, to - offset), tone: token.tone, match: range?.index ?? null })
    }
    offset = end
  }
  return pieces
}

export class Highlight {
  static readonly tones = Tones
  static readonly languageOf = languageOf
  static readonly lines = lines
  static readonly splitPieces = splitPieces
}
