import { Config, Effect, Match, Option, Schema } from 'effect'

/**
 * What leaves an installation through federation passes these rules: every string in a peer call's input, every peer
 * answer and every streamed element. `Secrets` is a built-in set of credential shapes; `Paths` replaces absolute
 * prefixes (the home directory by default); `Env` redacts the values of named environment variables; `Pattern` is any
 * regular expression.
 */
const RedactionRule = Schema.Union([
  Schema.TaggedStruct('Secrets', {}),
  Schema.TaggedStruct('Paths', { prefixes: Schema.Array(Schema.NonEmptyString), replacement: Schema.optionalKey(Schema.String) }),
  Schema.TaggedStruct('Env', { names: Schema.Array(Schema.NonEmptyString) }),
  Schema.TaggedStruct('Pattern', {
    name: Schema.NonEmptyString,
    pattern: Schema.NonEmptyString,
    flags: Schema.optionalKey(Schema.String),
    replacement: Schema.optionalKey(Schema.String),
  }),
])
type RedactionRule = typeof RedactionRule.Type

/** `plugins.builtin.federation.config.redaction` in the installation file. Default: on, with `Secrets` and the home directory as `~`. */
export const RedactionSettings = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  /** Replaces the default rules; `Secrets` and the home path are not added back. */
  rules: Schema.optionalKey(Schema.Array(RedactionRule)),
  /** Added to the default rules (or to `rules`). */
  extraRules: Schema.optionalKey(Schema.Array(RedactionRule)),
})
export type RedactionSettings = typeof RedactionSettings.Type

/** A shape, its pattern, and optionally what stands in its place; the default is `[redacted:<name>]`. */
type SecretShape = readonly [name: string, pattern: RegExp, format?: (match: string, groups: ReadonlyArray<string>) => string]

/**
 * Ordered: a shape that names its own kind (an Anthropic key is also an `sk-` key) runs before the general one. Each
 * shape here is proven by `test/fixtures/leak-corpus.ts`; a shape the corpus cannot show leaking does not belong.
 */
const secretShapes: ReadonlyArray<SecretShape> = [
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g],
  ['anthropic-key', /sk-ant-[A-Za-z0-9_-]{16,}/g],
  ['openai-key', /sk-(?:proj-)?[A-Za-z0-9_-]{20,}/g],
  ['github-token', /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/g],
  ['gitlab-token', /\bglpat-[A-Za-z0-9_-]{20,}/g],
  ['aws-access-key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35,}/g],
  ['stripe-key', /\b[sr]k_live_[A-Za-z0-9]{16,}/g],
  ['slack-token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/g],
  ['bearer', /\b[Bb]earer\s+[A-Za-z0-9._~+/-]{16,}=*/g],
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g],
  // A password in a URL (`postgres://app:hunter2@db`) arrives in a paste far more often than in a config example. The
  // scheme stays so the reader still sees where the credential was; a URL with only a user (`git@host`) has no colon
  // and does not match, and neither does a bare `host:port`.
  ['url-userinfo', /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*:[^\s/@]+@/g, (_match, groups) => `${groups[0] ?? ''}[redacted:userinfo]@`],
  [
    'assignment',
    /\b([A-Z][A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|API_KEY|PRIVATE_KEY|_KEY)[A-Z0-9_]*)\s*=\s*['"]?[^\s'"]{6,}/g,
    (_match, groups) => `${groups[0] ?? 'SECRET'}=[redacted:secret]`,
  ],
]

interface CompiledRule {
  readonly name: string
  readonly apply: (text: string) => { readonly text: string; readonly count: number }
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const replaceAll = (text: string, pattern: RegExp, replacement: string | ((match: string, ...groups: ReadonlyArray<string>) => string)) => {
  let count = 0
  const next = text.replace(pattern, (match: string, ...groups: ReadonlyArray<string>) => {
    count++
    return typeof replacement === 'string' ? replacement : replacement(match, ...groups)
  })
  return { text: next, count }
}

const literalRule = (name: string, values: ReadonlyArray<string>, replacement: string): CompiledRule | undefined => {
  const usable = values.filter(value => value.length >= 4).sort((left, right) => right.length - left.length)
  if (usable.length === 0) return undefined
  const pattern = new RegExp(usable.map(escapeRegExp).join('|'), 'g')
  return { name, apply: text => replaceAll(text, pattern, replacement) }
}

type Compiled = Effect.Effect<ReadonlyArray<CompiledRule>>

const compile = (rule: RedactionRule): Compiled =>
  Match.valueTags(rule, {
    Secrets: (): Compiled =>
      Effect.succeed(
        secretShapes.map(([name, pattern, format]) => ({
          name: `secrets:${name}`,
          apply: (text: string) =>
            replaceAll(text, new RegExp(pattern.source, pattern.flags), (_match, ...groups) =>
              format === undefined ? `[redacted:${name}]` : format(_match, groups),
            ),
        })),
      ),
    Paths: (paths): Compiled => {
      const compiled = literalRule('paths', paths.prefixes, paths.replacement ?? '~')
      return Effect.succeed(compiled === undefined ? [] : [compiled])
    },
    Env: (env): Compiled =>
      Effect.gen(function* () {
        const values = yield* Effect.forEach(env.names, name => Config.option(Config.String(name)).pipe(Effect.orElseSucceed(() => Option.none<string>())))

        const compiled = literalRule(
          'env',
          values.flatMap(value => (Option.isSome(value) ? [value.value] : [])),
          '[redacted:env]',
        )
        return compiled === undefined ? [] : [compiled]
      }),
    Pattern: (custom): Compiled => {
      const flags = (custom.flags ?? 'g').includes('g') ? (custom.flags ?? 'g') : `${custom.flags ?? ''}g`
      const pattern = new RegExp(custom.pattern, flags)
      return Effect.succeed([
        {
          name: `pattern:${custom.name}`,
          apply: text => replaceAll(text, new RegExp(pattern.source, pattern.flags), custom.replacement ?? `[redacted:${custom.name}]`),
        },
      ])
    },
  })

export interface Redactor {
  readonly text: (text: string) => { readonly text: string; readonly redactions: number; readonly rules: ReadonlyArray<string> }
  /** Every string inside a JSON value, keys and `signature` values untouched. */
  readonly json: (value: Json) => Json
}

export type Json = typeof Schema.Json.Type

export const walkStrings = (value: Json, text: (input: string) => string): Json => {
  if (typeof value === 'string') return text(value)
  if (Array.isArray(value)) return value.map(each => walkStrings(each, text))
  if (value !== null && typeof value === 'object') {
    const entries: Record<string, Json> = {}
    // Signatures are base64 over signed payloads: rewriting one would only break verification, never hide a secret.
    for (const [key, each] of Object.entries(value)) entries[key] = key === 'signature' ? each : walkStrings(each, text)
    return entries
  }
  return value
}

/**
 * `redacted` with the values at `paths` taken back from `raw`, for a field the receiver already holds verbatim and must
 * compare exactly (a shared draft's text, which reached the host raw in its Yjs updates): redacting it again would hide
 * nothing and only make two equal values differ. A path that does not exist in both is skipped.
 */
export const withVerbatim = (redacted: Json, raw: Json, paths: ReadonlyArray<ReadonlyArray<string>>): Json =>
  paths.reduce<Json>((current, path) => restorePath(current, raw, path), redacted)

/** A JSON object, as opposed to an array or a scalar: `Array.isArray` does not narrow a readonly array away. */
const isJsonObject = (value: Json): value is { readonly [key: string]: Json } => value !== null && typeof value === 'object' && !Array.isArray(value)

const restorePath = (redacted: Json, raw: Json, path: ReadonlyArray<string>): Json => {
  const [key, ...rest] = path
  if (key === undefined) return raw
  if (!isJsonObject(redacted) || !isJsonObject(raw)) return redacted
  const inner = redacted[key]
  const source = raw[key]
  if (inner === undefined || source === undefined) return redacted
  return { ...redacted, [key]: restorePath(inner, source, rest) }
}

const identity: Redactor = { text: text => ({ text, redactions: 0, rules: [] }), json: value => value }

/** Builds the redactor once at setup: env values are read then, so a rule cannot leak a value set later. */
export const makeRedactor = Effect.fn('redactor make')(function* (settings: RedactionSettings | undefined): Effect.fn.Return<Redactor> {
  if (settings?.enabled === false) return identity
  const home = yield* Config.option(Config.String('HOME')).pipe(Effect.orElseSucceed(() => Option.none<string>()))
  const defaults: ReadonlyArray<RedactionRule> = [
    { _tag: 'Secrets' },
    ...(Option.isSome(home) && home.value.length > 1 ? [{ _tag: 'Paths' as const, prefixes: [home.value], replacement: '~' }] : []),
  ]
  const rules = [...(settings?.rules ?? defaults), ...(settings?.extraRules ?? [])]
  const compiled = (yield* Effect.forEach(rules, compile)).flat()

  const text = (input: string) => {
    let current = input
    let redactions = 0
    const fired: Array<string> = []
    for (const rule of compiled) {
      const result = rule.apply(current)
      if (result.count > 0) {
        redactions += result.count
        fired.push(rule.name)
        current = result.text
      }
    }
    return { text: current, redactions, rules: fired }
  }
  return { text, json: value => walkStrings(value, input => text(input).text) }
})
