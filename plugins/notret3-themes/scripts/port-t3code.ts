/**
 * Regenerates `plugins/notret3-themes/palettes/*.json` from a t3code checkout (MIT, Copyright (c) 2026 T3 Tools Inc.):
 * its five built-in palettes as plain palette documents (`name`, `appearance`, `canvas`, `accent`, `colors`, and the
 * dark `variants`), their OKLCH colours converted to opaque sRGB hex.
 *
 *   node plugins/notret3-themes/scripts/port-t3code.ts <t3code checkout>
 */
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Path, Schema, Stdio } from 'effect'

const palettesDirectory = new URL('../palettes/', import.meta.url)
const sourceCommit = '4ecc20bc96aaa95690cf0ad85d0d86a61ee68baa'
const sourceCommitShort = sourceCommit.slice(0, 8)

const ThemeDefinition = Schema.Struct({
  id: Schema.String,
  appearance: Schema.Literals(['light', 'dark']),
  colors: Schema.Record(Schema.String, Schema.String),
  variants: Schema.optionalKey(Schema.Struct({ dark: Schema.Record(Schema.String, Schema.String) })),
})
const ThemeRoles = Schema.Array(Schema.String)

const Rgb = Schema.Tuple([Schema.Number, Schema.Number, Schema.Number])
const clampByte = (value: number) => Math.min(255, Math.max(0, Math.round(value)))
const fromLinear = (value: number) => 255 * (value <= 0.0031308 ? 12.92 * value : 1.055 * Math.max(0, value) ** (1 / 2.4) - 0.055)
const hex = (rgb: ReadonlyArray<number>) =>
  `#${[rgb[0] ?? 0, rgb[1] ?? 0, rgb[2] ?? 0].map(channel => clampByte(channel).toString(16).padStart(2, '0')).join('')}`
const oklchToHex = (color: string): string => {
  if (/^#[0-9a-f]{6}$/iu.test(color)) return color.toLowerCase()
  const match = /^oklch\(\s*([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)\s*\)$/u.exec(color)
  if (match === null) throw new Error(`${color} is neither #rrggbb nor oklch(l c h)`)
  const lightness = Number(match[1])
  const chroma = Number(match[2])
  const hue = (Number(match[3]) * Math.PI) / 180
  const a = chroma * Math.cos(hue)
  const b = chroma * Math.sin(hue)
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ]
  return hex(Schema.decodeUnknownSync(Rgb)(linear.map(fromLinear)))
}

const ported = [
  { source: 't3-chat', id: 'notret3-chat', name: 'Chat' },
  { source: 'grove', id: 'notret3-grove', name: 'Grove' },
  { source: 'ocean', id: 'notret3-ocean', name: 'Ocean' },
  { source: 'ember', id: 'notret3-ember', name: 'Ember' },
  { source: 'iris', id: 'notret3-iris', name: 'Iris' },
] as const

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const [checkout] = yield* (yield* Stdio.Stdio).args
  if (checkout === undefined) return yield* Effect.fail(new Error('Usage: node plugins/notret3-themes/scripts/port-t3code.ts <t3code checkout>'))
  const source = path.resolve(checkout, 'packages/shared/src/themePalettes.ts')
  const sourceUrl = yield* path.toFileUrl(source)
  const module = yield* Effect.promise(() => import(sourceUrl.href))
  const definitions = yield* Schema.decodeUnknownEffect(Schema.Array(ThemeDefinition))(module.BUILT_IN_THEMES)
  const roles = yield* Schema.decodeUnknownEffect(ThemeRoles)(module.THEME_COLOR_ROLES)
  const hexColors = (colors: typeof ThemeDefinition.Type.colors): Record<string, string> => {
    const converted: Record<string, string> = {}
    for (const role of roles) converted[role] = oklchToHex(colors[role] ?? '')
    return converted
  }
  const directory = yield* path.fromFileUrl(palettesDirectory)
  yield* fs.makeDirectory(directory, { recursive: true })
  for (const entry of ported) {
    const definition = definitions.find(each => each.id === entry.source)
    if (definition === undefined) throw new Error(`t3code palette ${entry.source} not found in ${source}`)
    const baseColors = hexColors(definition.colors)
    const dark = definition.appearance === 'dark' ? undefined : definition.variants?.dark
    const document = {
      name: entry.name,
      appearance: definition.appearance,
      canvas: baseColors['canvas'] ?? '',
      accent: baseColors['accent'] ?? '',
      colors: baseColors,
      ...(dark === undefined ? {} : { variants: { dark: hexColors(dark) } }),
    }
    const file = path.join(directory, `${entry.id}.json`)
    yield* fs.writeFileString(file, `${JSON.stringify(document, null, 2)}\n`)
    yield* Effect.log(`${entry.id}.json written from t3code @ ${sourceCommitShort}`)
  }
}).pipe(Effect.provide(NodeServices.layer))

NodeRuntime.runMain(program)
