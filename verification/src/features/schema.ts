import { Schema } from 'effect'

/**
 * `<package dir>/features.json`: one feature list per plugin, written in the user's terms (like VISION.md) and linked
 * to the tests, screenshots and recordings that prove each line. `node --run features:check` decodes it once, then
 * checks every reference against the files on disk, the feature map's operations and VISION.md.
 */

const featureId = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/u, { message: 'a feature id is lower-case letters, digits or "-", starting with a letter or digit' }),
)

const visionLine = Schema.String.check(Schema.isPattern(/^\d+\.\d+$/u, { message: 'a VISION.md line number, like "1.12"' }))

const file = Schema.String.check(Schema.isPattern(/^\S+$/u, { message: 'a repository path with no space' }))

/**
 * A scene id, as `packages/ui-scenes` declares it: `<plugin>-<state>`. The check resolves it against the scene index, so
 * the id never names a file path; the capture runner derives that path from the same declaration.
 */
const sceneId = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z\d]*(?:-[a-z\d]+)*$/u, { message: 'a scene id is kebab-case, like "health-populated" or "processes-logs"' }),
)

/** What proves a feature. A web feature needs the desktop + phone pair: the pair is the rule, so a half pair is a finding. */
const Proof = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('scene'), file, test: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('unit'), file, test: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('system'), file, test: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('cli'), recording: file }),
  Schema.Struct({ kind: Schema.Literal('screenshot'), desktop: file, phone: Schema.optionalKey(file) }),
  Schema.Struct({ kind: Schema.Literal('periodic'), check: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('debt'), id: Schema.String }),
])

/** How the scratch instance reaches the feature: `shot --feature <plugin>/<id>` walks it (chunk D). */
const Reach = Schema.Struct({
  at: Schema.String,
  expect: Schema.optionalKey(Schema.String),
  phoneTap: Schema.optionalKey(Schema.String),
})

/** The surfaces that carry an `evidence` block: each one owes its scenes, its captures and its sessions. */
export const SurfaceName = Schema.Literals(['web', 'tui', 'cli'])
export type SurfaceName = typeof SurfaceName.Type

/** Every surface a feature can declare, captures or not: `agent`, `mcp` and `server` are proven by tests, never a picture. */
export const Surface = Schema.Literals(['web', 'cli', 'agent', 'mcp', 'tui', 'server'])
export type Surface = typeof Surface.Type

/**
 * What a surface's scenes, captures and sessions are (plans/sandbox.md chunk D): `scenes` names declarations in the
 * scene index, `screenshots` a desktop and a phone capture for Web (both snapshot sizes for TUI) and `recordings` the
 * recorded CLI sessions. Every one is a repository path checked against the files on disk.
 */
const SurfaceEvidence = Schema.Struct({
  scenes: Schema.Array(sceneId),
  screenshots: Schema.Array(file),
  recordings: Schema.Array(file),
})
type SurfaceEvidence = typeof SurfaceEvidence.Type

const Evidence = Schema.Struct({
  web: Schema.optionalKey(SurfaceEvidence),
  tui: Schema.optionalKey(SurfaceEvidence),
  cli: Schema.optionalKey(SurfaceEvidence),
})

/** The index path, relative to the repository root: `SceneIndex` writes it with `node packages/ui-scenes/src/main.ts --print`. */
export const sceneIndexPath = ['packages', 'ui-scenes', 'index.json'] as const

/** One scene as the index declares it, with the plugin folder whose `ui/scenes.ts` declares it. */
export interface IndexedScene {
  readonly folder: string
  readonly id: string
  readonly viewport: 'desktop' | 'phone'
}

/** What a surface's evidence falls short of: what is wrong, and the edit that resolves it. */
export interface EvidenceGap {
  readonly message: string
  readonly fix: string
}

/**
 * The per-surface evidence rules (plans/sandbox.md chunk D): what a non-CLI surface owes once its feature is migrated (a
 * scene in the index and at least two captures: desktop + phone for Web, the two snapshot sizes for TUI), what the CLI
 * surface owes (one recorded session), and how an `evidence.*.scenes` id resolves against the scene index.
 */
export class SurfaceEvidenceRules {
  static readonly minimums = { scenes: 1, captures: 2, recordings: 1 } as const

  /**
   * Whether generated evidence fills an un-migrated surface: a recording for cli, two captures (desktop + phone, or the
   * two snapshot sizes) for web and tui. No scene: a migrated feature owes its hand evidence block, never this.
   */
  static generatedCovers(options: { readonly surface: SurfaceName; readonly generated: GeneratedSurface | undefined }): boolean {
    const files = options.generated?.files.length ?? 0
    return options.surface === 'cli' ? files >= SurfaceEvidenceRules.minimums.recordings : files >= SurfaceEvidenceRules.minimums.captures
  }

  /** What a surface's evidence falls short of; empty means the surface is covered. */
  static gaps(options: { readonly surface: SurfaceName; readonly evidence: SurfaceEvidence | undefined }): ReadonlyArray<EvidenceGap> {
    const gaps: Array<EvidenceGap> = []
    const { evidence, surface } = options
    if (evidence === undefined) {
      gaps.push({
        message: `${surface} surface evidence is missing`,
        fix: `Add an evidence.${surface} block: its scene${surface === 'cli' ? '' : 's and captures'}.`,
      })
      return gaps
    }
    if (surface === 'cli') {
      if (evidence.recordings.length < SurfaceEvidenceRules.minimums.recordings)
        gaps.push({
          message: 'cli surface evidence needs a recording',
          fix: 'Record a CLI session into apps/cli/artifacts/, then name it in evidence.cli.recordings.',
        })
      return gaps
    }
    if (evidence.scenes.length < SurfaceEvidenceRules.minimums.scenes)
      gaps.push({
        message: `${surface} surface evidence needs a scene`,
        fix: `Name a scene its plugin declares in evidence.${surface}.scenes (\`node packages/ui-scenes/src/main.ts\` lists them).`,
      })
    if (evidence.screenshots.length < SurfaceEvidenceRules.minimums.captures)
      gaps.push({
        message: `${surface} surface evidence needs two screenshots or snapshots`,
        fix:
          surface === 'tui'
            ? 'Capture the 80x24 and 120x40 snapshots and name both in evidence.tui.screenshots.'
            : 'Capture the desktop and the phone screenshot and name both in evidence.web.screenshots.',
      })
    return gaps
  }

  /** The index's scenes flattened, each with its owning plugin folder: the folder's `features.json` is the one that owes it. */
  static scenes(index: SceneIndex): ReadonlyArray<IndexedScene> {
    return index.flatMap(entry =>
      entry.scenes.map(scene => ({
        folder: /^plugins\/([^/]+)\/ui\/scenes\.ts$/u.exec(entry.file)?.[1] ?? entry.plugin,
        id: scene.id,
        viewport: scene.viewport,
      })),
    )
  }
}

export const Feature = Schema.Struct({
  id: featureId,
  title: Schema.String,
  summary: Schema.String,
  surfaces: Schema.Array(Surface),
  evidence: Schema.optionalKey(Evidence),
  operations: Schema.Array(Schema.String),
  settings: Schema.optionalKey(Schema.Array(Schema.String)),
  vision: Schema.optionalKey(Schema.Array(visionLine)),
  reach: Schema.optionalKey(Reach),
  /**
   * The per-surface migration marker (plans/sandbox.md §4.7). A feature that declares `evidenceVersion: 1` owes its
   * declared surfaces' evidence as an error; one without it gets the same gap as an advisory, so the rollout ratchets
   * one feature at a time — the pilot scene lands before its siblings grow one — instead of failing on day one.
   */
  evidenceVersion: Schema.optionalKey(Schema.Literal(1)),
  /** `shell`: the feature still runs through an app's host (its proofs may sit in an app's tests, guard G11). */
  tags: Schema.optionalKey(Schema.Array(Schema.Literal('shell'))),
  proof: Schema.Array(Proof),
})
export type Feature = typeof Feature.Type

/** A plugin's list, in the user's terms: one entry per feature and its proofs. */
export const FeaturesFile = Schema.Struct({
  plugin: featureId,
  features: Schema.NonEmptyArray(Feature),
})
export type FeaturesFile = typeof FeaturesFile.Type

/**
 * The scene index's own shape, as `packages/ui-scenes/src/discovery.ts` writes it: one entry per in-repo declaration, data
 * only. A scene id is globally unique, so a feature names its scenes without restating a file path.
 */
export const SceneIndex = Schema.Array(
  Schema.Struct({
    plugin: featureId,
    file: Schema.String,
    scenes: Schema.Array(
      Schema.Struct({
        id: sceneId,
        label: Schema.String,
        state: Schema.Literals(['empty', 'loading', 'error', 'populated', 'phone']),
        viewport: Schema.Literals(['desktop', 'phone']),
        fixtures: Schema.Array(Schema.Unknown),
      }),
    ),
  }),
)

export type SceneIndex = typeof SceneIndex.Type

/**
 * One `features.json`, decoded with excess properties refused: a misspelt key (`proofs`, `surfaces:` with a colon)
 * fails here instead of silently dropping what the author meant.
 */
export const decodeFile = (text: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(FeaturesFile))(text, { onExcessProperty: 'error', errors: 'all' })

/**
 * What `node --run proofs:generate` derived for one surface of one feature: the files, and what each came from
 * (`op:<id>` a recorded operation, `panel:<kind>` / `settings:<section>` a capture of the real app on a scratch home,
 * `snapshot:<name>` a TUI snapshot the tests already keep).
 */
const GeneratedSurface = Schema.Struct({ files: Schema.Array(file), from: Schema.Array(Schema.String) })
export type GeneratedSurface = typeof GeneratedSurface.Type

const GeneratedFeature = Schema.Struct({
  cli: Schema.optionalKey(GeneratedSurface),
  web: Schema.optionalKey(GeneratedSurface),
  tui: Schema.optionalKey(GeneratedSurface),
})

/** A panel kind or Settings section the generator captured, as `ui.contributions` named it on the scratch instance. */
const UiTarget = Schema.Struct({
  kind: Schema.Literals(['panel', 'settings']),
  plugin: Schema.String,
  id: Schema.String,
  title: Schema.String,
  threadView: Schema.Boolean,
})
export type UiTarget = typeof UiTarget.Type

/**
 * `verification/features/generated.json`: the generator's index, keyed `<plugin>/<feature>`, and the UI targets it
 * captured, so `proofs:generate --check` recomputes the index without booting an instance.
 */
const GeneratedIndex = Schema.Struct({ targets: Schema.Array(UiTarget), features: Schema.Record(Schema.String, GeneratedFeature) })
export type GeneratedIndex = typeof GeneratedIndex.Type

/** `verification/features/surfaces-cap.json`: the most uncovered surfaces the repository may have; it only goes down. */
const SurfacesCap = Schema.Struct({ uncovered: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) })

/** The generator's two files, decoded once at the boundary: its index, and the uncovered-surfaces ratchet. */
export class GeneratedEvidence {
  static readonly decodeIndex = (text: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(GeneratedIndex))(text, { onExcessProperty: 'error' })
  static readonly decodeCap = (text: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(SurfacesCap))(text)
}

/** `verification/features/caps.json`: the most `missing` findings a plugin may have. Absent means advisory. */
export const Caps = Schema.Record(Schema.String, Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
export type Caps = typeof Caps.Type

export const decodeCaps = (text: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(Caps))(text)
