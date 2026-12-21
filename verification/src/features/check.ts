import { Effect, FileSystem, Path, Record, Schema } from 'effect'
import { imageSizeOf } from '../../../plugins/artifacts/src/image-size.ts'
import { FeatureMap } from '../scratch/feature-map.ts'
import {
  type Caps,
  decodeCaps,
  decodeFile,
  type Feature,
  type FeaturesFile,
  GeneratedEvidence,
  type GeneratedIndex,
  SceneIndex,
  sceneIndexPath,
  type Surface,
  type SurfaceName,
  SurfaceEvidenceRules,
} from './schema.ts'

/**
 * The findings of `node --run features:check`. `broken` is always a failure: a reference that resolves to nothing, or a
 * surface a migrated plugin owes evidence for and does not have. `missing`, `debt` and `uncovered` are advisory (the UI
 * still churns): they say where proof is owed, and only a plugin named in `verification/features/caps.json` fails when its
 * count of `missing` goes above its cap. `uncovered` is also the migration advisory of plans/sandbox.md §4.7: a feature
 * without `evidenceVersion: 1` gets one per declared surface still to migrate, and nothing fails on it.
 */

type FindingKind = 'broken' | 'missing' | 'debt' | 'uncovered'

interface Finding {
  readonly plugin: string
  readonly feature: string
  readonly kind: FindingKind
  readonly message: string
  readonly fix: string
}

/** One plugin's counts: the numbers the summary line and the cap use. */
interface PluginReport {
  readonly plugin: string
  readonly file: string
  readonly features: number
  readonly missing: number
  readonly broken: number
  readonly debt: number
  readonly uncovered: number
  readonly cap: number | undefined
}

interface OverCap {
  readonly plugin: string
  readonly missing: number
  readonly cap: number
}

/** A feature's citation of a VISION.md line: the id a finding names, and whether that feature still owes proof. */
interface Citation {
  readonly line: string
  readonly plugin: string
  readonly feature: string
  readonly missing: boolean
}

/**
 * The surfaces that owe evidence, counted once per feature and surface: `uncovered` has neither an evidence block nor
 * generated evidence, `generated` is filled by `proofs:generate`, and `cap` is the ratchet the uncovered count stays under.
 */
interface Surfaces {
  readonly uncovered: number
  readonly generated: number
  readonly cap: number | undefined
}

interface Report {
  /** How many `features.json` files the catalog pages and the plugin folders led to. */
  readonly catalogs: number
  readonly surfaces: Surfaces
  readonly findings: ReadonlyArray<Finding>
  readonly plugins: ReadonlyArray<PluginReport>
  readonly overCaps: ReadonlyArray<OverCap>
  readonly citations: ReadonlyArray<Citation>
}

/** What `--write` seeds a missing caps file with, and what it lowers an existing one to: never a raise. */
type CapsInput = Record.ReadonlyRecord<string, number>

interface Catalog {
  readonly plugin: string
  readonly file: string
  readonly features: ReadonlyArray<Feature>
}

const featureMapPath = ['.agents', 'skills', 'verify-notrecode', 'references', 'feature-map.md']
const capsPath = ['verification', 'features', 'caps.json']
export const generatedPath = ['verification', 'features', 'generated.json'] as const
const surfacesCapPath = ['verification', 'features', 'surfaces-cap.json']
const visionPath = ['VISION.md']

/** The surfaces that carry evidence (`SurfaceEvidenceRules.gaps` only knows these three). */
const evidenceSurfaceNames: ReadonlyArray<SurfaceName> = ['web', 'tui', 'cli']
/** Every surface a feature declares, so an `evidence` block for one without captures is caught too. */
const surfaceNames: ReadonlyArray<Surface> = ['web', 'tui', 'cli', 'agent', 'mcp', 'server']

const isEvidenceSurface = (surface: Surface): surface is SurfaceName => evidenceSurfaceNames.some(each => each === surface)

/** `docs/catalog/<id>.md` front matter: `readme:` is the package whose folder holds a `features.json`. */
const readmeOf = (text: string): string | undefined => {
  const front = /^---\n([\s\S]*?)\n---\n/u.exec(text)
  if (front === null) return undefined
  for (const line of (front[1] ?? '').split('\n')) {
    const separator = line.indexOf(':')
    if (separator === -1 || line.slice(0, separator).trim() !== 'readme') continue
    const value = line.slice(separator + 1).trim()
    return value === '' ? undefined : value
  }
  return undefined
}

/**
 * Every `features.json`, once: a catalog page points at its package folder (several pages can share one), and a plugin
 * folder without a catalog page (an internal one, or the host side of a protocol) still carries its own list.
 */
const catalogs = Effect.fn('features catalogs')(function* (repoRoot: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const found = new Set<string>()
  const directory = path.join(repoRoot, 'docs', 'catalog')
  if (yield* fs.exists(directory)) {
    const names = (yield* fs.readDirectory(directory)).filter(name => name.endsWith('.md') && name !== 'README.md').sort()
    for (const name of names) {
      const readme = readmeOf(yield* fs.readFileString(path.join(directory, name)))
      if (readme === undefined) continue
      const file = path.join(repoRoot, path.dirname(readme), 'features.json')
      if (yield* fs.exists(file)) found.add(file)
    }
  }
  const plugins = path.join(repoRoot, 'plugins')
  if (yield* fs.exists(plugins))
    for (const name of yield* fs.readDirectory(plugins)) {
      const file = path.join(plugins, name, 'features.json')
      if (yield* fs.exists(file)) found.add(file)
    }

  return [...found].sort()
})

/**
 * The plugin each operation of the map belongs to: the one whose source defines its contract (`id: '<op>'`). A row
 * names one namespace, and several plugins can define into it (members defines `threads.share`), so a row with more
 * than one package in its Defined in cell is resolved by reading those packages' sources; any other operation, or one
 * no source defines, stays with its row's plugin.
 */
const definingPlugins = Effect.fn('features defining plugins')(function* (options: {
  readonly repoRoot: string
  readonly rows: ReadonlyArray<{ readonly feature: string; readonly definedIn: ReadonlyArray<string>; readonly operations: ReadonlyArray<string> }>
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const owners = new Map<string, string>()
  for (const row of options.rows) {
    const sources = new Array<{ readonly plugin: string; readonly text: string }>()
    if (row.definedIn.length > 1)
      for (const folder of row.definedIn) {
        const plugin = /^plugins\/([^/]+)\/?$/.exec(folder)?.[1]
        const src = path.join(options.repoRoot, folder, 'src')
        if (plugin === undefined || !(yield* fs.exists(src))) continue
        for (const file of yield* fs.readDirectory(src, { recursive: true }))
          if (file.endsWith('.ts')) sources.push({ plugin, text: yield* fs.readFileString(path.join(src, file)) })
      }
    for (const operation of row.operations)
      owners.set(
        operation,
        sources.find(source => source.text.includes(`id: '${operation}'`) || source.text.includes(`id: "${operation}"`))?.plugin ?? row.feature,
      )
  }

  return owners
})

/** VISION.md's numbered lines: `section.number` → its status glyph and text, so a feature can cite one. */
const visionLines = (text: string) => {
  const lines = new Map<string, { readonly status: string; readonly text: string }>()
  let section = ''
  for (const line of text.split('\n')) {
    const heading = /^## (\d+)\./u.exec(line)
    if (heading !== null) {
      section = heading[1] ?? ''
      continue
    }
    const numbered = /^(\d+)\. (?:([✓◐○✗])\s)?(.*)$/u.exec(line)
    if (section === '' || numbered === null) continue
    lines.set(`${section}.${numbered[1] ?? ''}`, { status: numbered[2] ?? '', text: numbered[3] ?? '' })
  }
  return lines
}

/** A web surface needs the screenshot pair and a code proof; a cli surface needs a recording. Debt turns missing into debt. */
const missingProofs = (feature: Feature) => {
  const code = feature.proof.some(proof => proof.kind === 'scene' || proof.kind === 'unit' || proof.kind === 'system')
  // A half pair proves nothing: the desktop and the phone halves are one proof.
  const pair = feature.proof.some(proof => proof.kind === 'screenshot' && proof.phone !== undefined)
  const recording = feature.proof.some(proof => proof.kind === 'cli')
  const reasons: Array<string> = []
  if (!code) reasons.push('no scene, unit or system proof')
  if (feature.surfaces.includes('web') && !pair) reasons.push('a web surface needs a desktop and phone screenshot pair')
  if (feature.surfaces.includes('cli') && !recording) reasons.push('a cli surface needs a recording (apps/cli/artifacts/<name>.txt)')
  return reasons
}

/** The caps ratchet (`verification/features/caps.json`); a file that does not decode counts as no caps at all. */
const readCaps = Effect.fn('features caps')(function* (repoRoot: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(repoRoot, ...capsPath)
  if (!(yield* fs.exists(file))) return {} satisfies Caps
  const decoded = yield* Effect.result(decodeCaps(yield* fs.readFileString(file)))

  if (decoded._tag === 'Success') return decoded.success
  return {} satisfies Caps
})

/** The uncovered-surfaces ratchet; absent or undecodable means no cap. */
const readSurfacesCap = Effect.fn('features surfaces cap')(function* (repoRoot: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(repoRoot, ...surfacesCapPath)
  if (!(yield* fs.exists(file))) return undefined
  const decoded = yield* Effect.result(GeneratedEvidence.decodeCap(yield* fs.readFileString(file)))

  return decoded._tag === 'Success' ? decoded.success.uncovered : undefined
})

/** `--write` on the surfaces ratchet: seeded at the current count, then only lowered. */
const writeSurfacesCap = Effect.fn('features surfaces cap write')(function* (options: { readonly repoRoot: string; readonly surfaces: Surfaces }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(options.repoRoot, ...surfacesCapPath)
  const uncovered = Math.min(options.surfaces.cap ?? options.surfaces.uncovered, options.surfaces.uncovered)
  yield* fs.writeFileString(file, `${JSON.stringify({ uncovered }, null, 2)}\n`)
})

/** The caps file after a `--write`: an absent file seeds every plugin at its current count, an existing one only lowers. */
const lowered = (options: { readonly caps: Caps; readonly plugins: ReadonlyArray<PluginReport>; readonly exists: boolean }): CapsInput => {
  if (!options.exists) return Object.fromEntries(options.plugins.map(plugin => [plugin.plugin, plugin.missing]))
  return Record.map(options.caps, (cap, plugin) => {
    const report = options.plugins.find(each => each.plugin === plugin)
    return report === undefined ? cap : Math.min(cap, report.missing)
  })
}

/**
 * `features:check --write`'s only write: the caps file, seeded or lowered. It never raises a cap, so a plugin's missing
 * count can only go down.
 */
const writeCaps = Effect.fn('features caps write')(function* (options: { readonly repoRoot: string; readonly caps: CapsInput }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(options.repoRoot, ...capsPath)
  const sortedKeys = Object.keys(options.caps).toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  yield* fs.makeDirectory(path.dirname(file), { recursive: true })
  yield* fs.writeFileString(file, `${JSON.stringify(options.caps, sortedKeys, 2)}\n`)
})

/** The first 30 bytes cover PNG's IHDR and all three WebP dimension headers. */
const captureSize = (header: Uint8Array, webp: boolean) => {
  if (webp) {
    if (header.length < 30 || new TextDecoder().decode(header.subarray(0, 4)) !== 'RIFF') return undefined
    if (new TextDecoder().decode(header.subarray(12, 16)) === 'VP8L' && header[20] !== 0x2f) return undefined
    return imageSizeOf(header)
  }
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]
  return header.length >= 29 && png.every((byte, index) => header[index] === byte) ? imageSizeOf(header) : undefined
}

/** A capture the check accepts: the file's real path, so two names for one file collapse into one target. */
interface Capture {
  readonly ok: true
  readonly real: string
}

/** A capture the check refuses, with the edit that resolves it. */
interface Refused {
  readonly ok: false
  readonly message: string
  readonly fix: string
}

const refused = (message: string, fix: string): Refused => ({ ok: false, message, fix })

/**
 * One screenshot a `features.json` names, as a capture: a repository-relative regular PNG or WebP whose resolved path (symlinks
 * followed) stays in the checkout, whose matching header declares a positive width and height.
 * The header says the file is a capture, never that it shows the feature: pixels belong to the reviewer and the browser.
 */
const capture = Effect.fn('features capture')(function* (options: {
  readonly repoRoot: string
  readonly repoRootReal: string
  readonly file: string
  readonly missing: string
  readonly missingFix: string
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const resolved = path.resolve(options.repoRoot, options.file)
  const relative = path.relative(options.repoRoot, resolved)
  const inside = !path.isAbsolute(options.file) && relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`)
  if (!inside) return refused(options.missing, options.missingFix)
  const info = yield* Effect.result(fs.stat(resolved))
  if (info._tag === 'Failure' || info.success.type !== 'File') return refused(options.missing, options.missingFix)
  const real = yield* Effect.result(fs.realPath(resolved))
  if (real._tag === 'Failure') return refused(options.missing, options.missingFix)
  const fromRoot = path.relative(options.repoRootReal, real.success)
  const stillInside = fromRoot !== '' && fromRoot !== '..' && !fromRoot.startsWith(`..${path.sep}`) && !path.isAbsolute(fromRoot)
  if (!stillInside)
    return refused(
      `${options.file} resolves outside the repository`,
      'Commit the capture in the checkout and name that path, never a symlink to a file outside the repository.',
    )
  const webp = options.file.endsWith('.webp')
  if (!webp && !options.file.endsWith('.png'))
    return refused(
      `${options.file} is not a .png or .webp file`,
      'Re-capture it as WebP (`shot --feature`, or a system test with NOTRECODE_SCREENSHOTS=1) and name the file it writes.',
    )
  const header = yield* Effect.scoped(
    Effect.gen(function* () {
      const open = yield* Effect.result(fs.open(resolved))
      if (open._tag === 'Failure') return undefined
      const read = yield* Effect.result(open.success.readAlloc(30))

      return read._tag === 'Success' ? read.success : undefined
    }),
  )

  const size = header === undefined || header._tag === 'None' ? undefined : captureSize(header.value, webp)
  if (size === undefined || size.width <= 0 || size.height <= 0)
    return refused(
      `${options.file} is not a ${webp ? 'WebP' : 'PNG'} image`,
      'Re-capture it as WebP (`shot --feature`, or a system test with NOTRECODE_SCREENSHOTS=1) and name the file it writes.',
    )
  return { ok: true, real: real.success } satisfies Capture
})

/**
 * Every screenshot one feature names, each one a capture, and no two of them the same file: the legacy pair and the web
 * evidence's two captures are the desktop and the phone, two pictures, so one file named twice proves one of them.
 */
const captures = Effect.fn('features captures')(function* (options: {
  readonly repoRoot: string
  readonly repoRootReal: string
  readonly files: ReadonlyArray<string>
  readonly missing: (file: string) => string
  readonly missingFix: string
  readonly at: (message: string, fix: string) => void
}) {
  const seen = new Array<{ readonly file: string; readonly real: string }>()
  for (const file of options.files) {
    const checked = yield* capture({
      repoRoot: options.repoRoot,
      repoRootReal: options.repoRootReal,
      file,
      missing: options.missing(file),
      missingFix: options.missingFix,
    })
    if (!checked.ok) {
      options.at(checked.message, checked.fix)
      continue
    }
    const earlier = seen.find(each => each.real === checked.real)
    if (earlier !== undefined) {
      options.at(
        `${file} and ${earlier.file} are the same file`,
        'Capture two distinct screenshots: the desktop and the phone are two pictures, never one file named twice.',
      )
      continue
    }
    seen.push({ file, real: checked.real })
  }
})

/**
 * Decode every `features.json`, then check it: a proof's file and test name, a recording, both screenshots, an
 * operation the feature map lists, a VISION.md line, a duplicate id. Counts `missing` per plugin for the cap.
 */
const run = Effect.fn('features check')(function* (options: { readonly repoRoot: string; readonly plugin?: string | undefined }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const findings = new Array<Finding>()
  const decoded = new Array<Catalog>()
  const paths = yield* catalogs(options.repoRoot)
  // A capture's resolved path is compared against this one, so a checkout reached through a symlink (`/var` → `/private/var`
  // on macOS) does not read as every file being outside it.
  const repoRootReal = yield* fs.realPath(options.repoRoot).pipe(Effect.orElseSucceed(() => options.repoRoot))
  const broken = (plugin: string, feature: string, message: string, fix: string) => findings.push({ plugin, feature, kind: 'broken', message, fix })

  const mapText = yield* Effect.result(fs.readFileString(path.join(options.repoRoot, ...featureMapPath)))
  if (mapText._tag === 'Failure')
    broken('*', '', `no feature map at ${featureMapPath.join('/')}, so no operation can be checked`, 'Restore it from the verify-notrecode skill.')
  const map = FeatureMap.parse(mapText._tag === 'Success' ? mapText.success : '')
  // A map the check cannot read would let every operation through, so its own format findings are broken here too.
  if (mapText._tag === 'Success') for (const finding of map.findings) broken('*', '', `the feature map ${finding.kind}: ${finding.message}`, finding.fix)
  const knownOperations = new Set(map.rows.flatMap(row => row.operations))

  const visionText = yield* Effect.result(fs.readFileString(path.join(options.repoRoot, ...visionPath)))
  if (visionText._tag === 'Failure') broken('*', '', 'VISION.md is missing', 'Restore VISION.md at the repository root.')
  const vision = visionLines(visionText._tag === 'Success' ? visionText.success : '')
  for (const [line, entry] of vision)
    if (entry.status === '')
      broken('*', '', `VISION.md line ${line} has no status glyph`, 'Start the line with ✓, ◐, ○ or ✗, and give a ◐ or ○ line its missing: clause.')

  const contents = new Map<string, string | undefined>()

  // The generator's index: absent before the first `proofs:generate`, broken when it does not decode.
  const generatedText = yield* Effect.result(fs.readFileString(path.join(options.repoRoot, ...generatedPath)))
  const generatedDecoded = generatedText._tag === 'Success' ? yield* Effect.result(GeneratedEvidence.decodeIndex(generatedText.success)) : undefined
  if (generatedDecoded?._tag === 'Failure')
    broken(
      '*',
      '',
      `${generatedPath.join('/')} does not match the generated evidence schema: ${generatedDecoded.failure.message}`,
      'Regenerate it: `node --run proofs:generate`.',
    )
  const generated: GeneratedIndex['features'] = generatedDecoded?._tag === 'Success' ? generatedDecoded.success.features : {}
  const checkedGenerated = new Set<string>()
  const absentGenerated = new Set<string>()
  const surfaceCounts = { uncovered: 0, generated: 0 }

  const seenIds = new Map<string, string>()
  // The scene declarations (chunk A) are the source of every scene id a feature names; a missing index fails below only
  // when a migrated plugin actually references one, so a plugin with no scenes yet migrates on its unit and file proofs.
  const sceneIndexFile = path.join(options.repoRoot, ...sceneIndexPath)
  const sceneIndexText = yield* Effect.result(fs.readFileString(sceneIndexFile))
  const sceneIndex =
    sceneIndexText._tag === 'Success' ? yield* Effect.result(Schema.decodeUnknownEffect(Schema.fromJsonString(SceneIndex))(sceneIndexText.success)) : undefined
  if (sceneIndex?._tag === 'Failure')
    broken(
      '*',
      '',
      `${sceneIndexPath.join('/')} does not match the scene index schema: ${sceneIndex.failure.message}`,
      'Regenerate it from the declarations: `node packages/ui-scenes/src/main.ts --print > packages/ui-scenes/index.json`.',
    )
  const indexed = sceneIndex?._tag === 'Success' ? SurfaceEvidenceRules.scenes(sceneIndex.success) : []
  const sceneMissing = sceneIndex === undefined
  const sceneMissingFinding = (): Finding => ({
    plugin: '*',
    feature: '',
    kind: 'broken',
    message: `no scene index at ${sceneIndexPath.join('/')}, so no scene reference can be checked`,
    fix: 'Generate it: `node packages/ui-scenes/src/main.ts --print > packages/ui-scenes/index.json`.',
  })

  for (const file of paths) {
    const relative = path.relative(options.repoRoot, file).split(path.sep).join('/')
    const result = yield* Effect.result(decodeFile(yield* fs.readFileString(file)))
    if (result._tag === 'Failure') {
      broken(
        path.basename(path.dirname(file)),
        '',
        `${relative} does not match the features schema: ${result.failure.message}`,
        'Fix the file: `plugin` and `features` of `id title summary surfaces operations proof`.',
      )
      continue
    }
    const featuresFile: FeaturesFile = result.success
    if (options.plugin !== undefined && featuresFile.plugin !== options.plugin) continue
    decoded.push({ plugin: featuresFile.plugin, file: relative, features: featuresFile.features })

    const ids = new Map<string, number>()
    for (const feature of featuresFile.features) {
      ids.set(feature.id, (ids.get(feature.id) ?? 0) + 1)
      const globalId = `${featuresFile.plugin}/${feature.id}`
      const earlier = seenIds.get(globalId)
      if (earlier !== undefined && earlier !== relative)
        broken(
          featuresFile.plugin,
          feature.id,
          `${globalId} appears in both ${earlier} and ${relative}`,
          'Keep one feature with that id, or rename one of them.',
        )
      seenIds.set(globalId, relative)
      const at = (message: string, fix: string) => broken(featuresFile.plugin, feature.id, message, fix)

      for (const surface of surfaceNames) {
        const evidence = isEvidenceSurface(surface) ? feature.evidence?.[surface] : undefined
        if (evidence !== undefined && !feature.surfaces.includes(surface))
          at(`${surface} surface evidence has no matching surface`, `Declare ${surface} in the feature's \`surfaces\`, or remove evidence.${surface}.`)
        // A feature owes only the surfaces it declares; the gap is an error for a migrated file and an advisory for one
        // still to migrate, never a silent skip.
        if (isEvidenceSurface(surface) && feature.surfaces.includes(surface)) {
          const gaps = SurfaceEvidenceRules.gaps({ surface, evidence })
          const derived = generated[globalId]?.[surface]
          for (const file of derived?.files ?? []) {
            if (checkedGenerated.has(file)) continue
            checkedGenerated.add(file)
            if (yield* fs.exists(path.join(options.repoRoot, file))) continue
            absentGenerated.add(file)
            broken(featuresFile.plugin, feature.id, `generated evidence ${file} does not exist`, 'Regenerate it: `node --run proofs:generate`.')
          }
          // Only the files on disk count: an index naming a capture that is gone covers nothing with it.
          const present = derived === undefined ? undefined : { ...derived, files: derived.files.filter(file => !absentGenerated.has(file)) }
          const filled = feature.evidenceVersion !== 1 && gaps.length > 0 && SurfaceEvidenceRules.generatedCovers({ surface, generated: present })
          if (filled) surfaceCounts.generated += 1
          else if (gaps.length > 0 && feature.evidenceVersion !== 1) surfaceCounts.uncovered += 1
          if (!filled)
            for (const gap of gaps)
              findings.push({
                plugin: featuresFile.plugin,
                feature: feature.id,
                kind: feature.evidenceVersion === 1 ? 'broken' : 'uncovered',
                message: gap.message,
                fix: `${gap.fix} Or derive it: \`node --run proofs:generate\`.`,
              })
        }
        if (evidence === undefined) continue
        for (const id of evidence.scenes) {
          const scene = indexed.find(each => each.id === id)
          if (scene === undefined) {
            broken(
              featuresFile.plugin,
              feature.id,
              `${surface} scene ${id} is in no declaration of ${sceneIndexPath.join('/')}`,
              `Name a declared scene (\`node packages/ui-scenes/src/main.ts\` lists them), or drop it from evidence.${surface}.scenes.`,
            )
            continue
          }
          // A scene belongs to the plugin folder whose `ui/scenes.ts` declares it: that folder's `features.json` names it,
          // never a feature file standing in for another plugin's UI.
          if (scene.folder !== featuresFile.plugin)
            broken(
              featuresFile.plugin,
              feature.id,
              `${surface} scene ${id} is declared by plugins/${scene.folder}, not plugins/${featuresFile.plugin}`,
              `Name a scene plugins/${featuresFile.plugin}/ui/scenes.ts declares, or move the feature to the plugin that owns the UI.`,
            )
          // A web feature may name the phone scene: a phone is a viewport, never a second copy of the desktop fixture. The
          // other surfaces never share one (`cli` paints none), so a scene of another surface is not evidence for it.
          if (surface !== 'tui' && surface !== 'web' && scene.viewport !== 'desktop')
            broken(
              featuresFile.plugin,
              feature.id,
              `${surface} scene ${id} is a ${scene.viewport} scene`,
              `Name a scene that paints ${surface} for evidence.${surface}.scenes.`,
            )
        }
        for (const evidenceFile of surface === 'web' ? evidence.recordings : [...evidence.screenshots, ...evidence.recordings]) {
          const resolved = path.resolve(options.repoRoot, evidenceFile)
          const relative = path.relative(options.repoRoot, resolved)
          const inside = !path.isAbsolute(evidenceFile) && relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`)
          const exists = inside && (yield* fs.exists(resolved))
          const isFile = exists && (yield* fs.stat(resolved)).type === 'File'
          if (!isFile)
            broken(
              featuresFile.plugin,
              feature.id,
              `${evidenceFile} does not exist in the repository`,
              'Capture the evidence and use its repository-relative file path, never a folder or a path outside the repository.',
            )
        }
        // A Web capture is a real PNG or WebP inside the checkout, and the desktop and the phone are two of them. The TUI's
        // snapshots and the CLI's recordings stay text: the capture rule is the web surface's alone.
        if (surface === 'web')
          yield* captures({
            repoRoot: options.repoRoot,
            repoRootReal,
            files: evidence.screenshots,
            missing: file => `${file} does not exist in the repository`,
            missingFix: 'Capture the evidence and use its repository-relative file path, never a folder or a path outside the repository.',
            at,
          })
      }
      if (sceneMissing && feature.evidence !== undefined) findings.push(sceneMissingFinding())

      for (const proof of feature.proof) {
        if (proof.kind === 'cli') {
          if (!(yield* fs.exists(path.join(options.repoRoot, proof.recording))))
            at(`${proof.recording} does not exist`, 'Record the session into apps/cli/artifacts/, or point the proof at an existing recording.')
          continue
        }
        if (proof.kind === 'screenshot') {
          yield* captures({
            repoRoot: options.repoRoot,
            repoRootReal,
            files: [proof.desktop, ...(proof.phone === undefined ? [] : [proof.phone])],
            missing: shot => `${shot} does not exist`,
            missingFix: 'Capture the pair (`shot --feature`, or a system test with NOTRECODE_SCREENSHOTS=1) and commit it.',
            at,
          })
          continue
        }
        if (proof.kind === 'debt' || proof.kind === 'periodic') continue
        if (!contents.has(proof.file)) {
          const text = yield* Effect.result(fs.readFileString(path.join(options.repoRoot, proof.file)))
          contents.set(proof.file, text._tag === 'Success' ? text.success : undefined)
        }
        const source = contents.get(proof.file)
        if (source === undefined) at(`${proof.file} does not exist`, 'Point the proof at the test file that exists, or move the file back.')
        else if (!source.includes(proof.test))
          at(`${proof.test} is not in ${proof.file}`, `Copy the test name verbatim from ${proof.file} (quotes and arrows included), or add the test.`)
      }

      for (const operation of feature.operations)
        if (!knownOperations.has(operation))
          at(
            `operation ${operation} is in no feature-map row`,
            `Add "${operation}" to a row of ${featureMapPath.join('/')}, or fix the id (\`notre ops --json\` lists them).`,
          )

      for (const line of feature.vision ?? [])
        if (!vision.has(line))
          at(`VISION.md line ${line} does not exist`, 'Cite an existing numbered VISION.md line (section.number), or add the line to VISION.md.')

      const reasons = missingProofs(feature)
      if (reasons.length === 0) continue
      const debt = feature.proof.find(proof => proof.kind === 'debt')
      if (debt !== undefined) {
        findings.push({
          plugin: featuresFile.plugin,
          feature: feature.id,
          kind: 'debt',
          message: `${reasons.join('; ')} (debt ${debt.id})`,
          fix: 'Close the plans/17-verification-debt.md row when the proof lands, then replace the debt proof with the real one.',
        })
        continue
      }
      findings.push({
        plugin: featuresFile.plugin,
        feature: feature.id,
        kind: 'missing',
        message: reasons.join('; '),
        fix: 'Add a scene, unit or system test (a web surface also needs the desktop + phone pair), or a `debt` proof naming its plans/17 row.',
      })
    }

    for (const [id, count] of ids)
      if (count > 1)
        broken(featuresFile.plugin, id, `${id} appears ${count} times in ${relative}`, 'Feature ids are unique per file: merge the two features or rename one.')
  }

  const owners = yield* definingPlugins({ repoRoot: options.repoRoot, rows: map.rows })
  for (const catalog of decoded) {
    const named = new Set(catalog.features.flatMap(feature => feature.operations))
    const uncovered = [...owners].filter(([operation, plugin]) => plugin === catalog.plugin && !named.has(operation)).map(([operation]) => operation)
    if (uncovered.length > 0)
      findings.push({
        plugin: catalog.plugin,
        feature: '',
        kind: 'uncovered',
        message: `${uncovered.length} operation(s) ${catalog.plugin} defines belong to no feature: ${uncovered.join(' ')}`,
        fix: "Name them in a feature's `operations`, or leave them to the row that owns them.",
      })
  }

  const owed = new Set(findings.filter(finding => finding.kind === 'missing' || finding.kind === 'debt').map(finding => `${finding.plugin}/${finding.feature}`))
  const citations = decoded.flatMap(catalog =>
    catalog.features.flatMap(feature =>
      (feature.vision ?? []).map((line): Citation => ({
        line,
        plugin: catalog.plugin,
        feature: feature.id,
        missing: owed.has(`${catalog.plugin}/${feature.id}`),
      })),
    ),
  )
  const caps = yield* readCaps(options.repoRoot)
  const plugins = decoded.map((catalog): PluginReport => {
    const own = findings.filter(finding => finding.plugin === catalog.plugin)
    const count = (kind: FindingKind) => own.filter(finding => finding.kind === kind).length
    return {
      plugin: catalog.plugin,
      file: catalog.file,
      features: catalog.features.length,
      missing: count('missing'),
      broken: count('broken'),
      debt: count('debt'),
      uncovered: count('uncovered'),
      cap: caps[catalog.plugin],
    }
  })
  const overCaps = plugins.flatMap(plugin =>
    plugin.cap !== undefined && plugin.missing > plugin.cap ? [{ plugin: plugin.plugin, missing: plugin.missing, cap: plugin.cap }] : [],
  )
  // The ratchet covers the whole repository: a run narrowed to one plugin reports its counts but never fails on it.
  const surfaces: Surfaces = { ...surfaceCounts, cap: options.plugin === undefined ? yield* readSurfacesCap(options.repoRoot) : undefined }

  return { catalogs: paths.length, surfaces, findings, plugins, overCaps, citations } satisfies Report
})

/** Exit 1 only for a broken reference or a plugin over its cap: missing proof is advisory until the plugin is capped. */
const exitWorthy = (report: Report) => report.overCaps.length > 0 || surfacesOverCap(report) || report.findings.some(finding => finding.kind === 'broken')

const surfacesOverCap = (report: Report) => report.surfaces.cap !== undefined && report.surfaces.uncovered > report.surfaces.cap

const plural = (count: number, noun: string) => `${count} ${count === 1 ? noun : `${noun}s`}`

const renderLine = (plugin: PluginReport) =>
  `${plugin.plugin}: ${plural(plugin.features, 'feature')}, ${plugin.missing} missing, ${plugin.broken} broken${plugin.cap === undefined ? '' : `, cap ${plugin.cap}`}`

const glyph = (kind: FindingKind) => (kind === 'broken' ? '✗' : kind === 'missing' ? '⚠' : kind === 'debt' ? '⋯' : '⚠')

/** One finding: what is wrong and the edit that resolves it. */
const renderFinding = (finding: Finding) => {
  const id = finding.feature === '' ? finding.plugin : `${finding.plugin}/${finding.feature}`
  return `${glyph(finding.kind)} ${finding.kind} ${id}: ${finding.message}\n  → ${finding.fix}`
}

/** The whole check as a human report: one line per plugin, each finding with its fix, then the cap overruns. */
const render = (report: Report) => {
  if (report.catalogs === 0) return '0 catalogs: no docs/catalog/<id>.md points at a features.json yet (add one next to a plugin to start its list).'
  const lines = [...report.plugins.map(renderLine), ...report.findings.map(renderFinding)]
  for (const overrun of report.overCaps)
    lines.push(`✗ cap ${overrun.plugin}: ${overrun.missing} missing > ${overrun.cap}\n  → Prove them, or record the debt with a \`debt\` proof.`)
  const { cap, generated, uncovered } = report.surfaces
  lines.push(`surfaces: ${uncovered} uncovered, ${generated} covered by generated evidence${cap === undefined ? '' : `, cap ${cap}`}`)
  if (surfacesOverCap(report))
    lines.push(
      `✗ cap surfaces: ${uncovered} uncovered > ${cap}\n  → Give the new surfaces evidence (\`node --run proofs:generate\`, or an evidence block); the cap in ${surfacesCapPath.join('/')} only goes down.`,
    )
  return lines.join('\n')
}

/** `report --vision`: every VISION.md line a feature cites, with the feature's status; a ✓ line owing proof is flagged. */
const renderVision = (options: { readonly report: Report; readonly vision: ReadonlyMap<string, { readonly status: string; readonly text: string }> }) => {
  if (options.report.citations.length === 0) return 'no feature cites a VISION.md line yet.'
  const lines = [...options.report.citations]
    .sort((left, right) => {
      const [leftSection = '0', leftLine = '0'] = left.line.split('.')
      const [rightSection = '0', rightLine = '0'] = right.line.split('.')
      return Number(leftSection) - Number(rightSection) || Number(leftLine) - Number(rightLine)
    })
    .map(citation => {
      const line = options.vision.get(citation.line)
      const status = line?.status === '✓' && citation.missing ? '✗ ✓ line owes proof' : line === undefined ? '✗ no such line' : `✓ ${line.status}`
      return `${citation.line} ${status} — ${citation.plugin}/${citation.feature}`
    })
  const disagreements = options.report.citations.filter(citation => {
    const line = options.vision.get(citation.line)
    return line === undefined || (line.status === '✓' && citation.missing)
  }).length
  return [...lines, '', `${options.report.citations.length} cited line(s), ${disagreements} disagree(s) with VISION.md.`].join('\n')
}

export class Features {
  static readonly run = run
  static readonly catalogs = catalogs
  static readonly readCaps = readCaps
  static readonly lowered = lowered
  static readonly writeCaps = writeCaps
  static readonly writeSurfacesCap = writeSurfacesCap
  static readonly exitWorthy = exitWorthy
  static readonly render = render
  static readonly renderFinding = renderFinding
  static readonly renderVision = renderVision
  static readonly readmeOf = readmeOf
  static readonly visionLines = visionLines
  static readonly missingProofs = missingProofs
}
