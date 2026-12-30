import { Schema } from 'effect'

/**
 * The dev-only scene contract ([plans/sandbox.md] chunk A): a plugin's `ui/scenes.ts` declares the states its real UI
 * renders — empty, loading, error, populated, phone — as fixture data for a fake kernel, so one declaration feeds the
 * `.effect` tests, the browser showcase and the screenshot runner.
 *
 * Nothing here may reach the production bundle: the scene tooling declares itself a dev module, and
 * `apps/web/test/scenes-production.test.ts` proves no chunk holds it.
 */

/** Where a scene renders. `phone` is a viewport a desktop scene is also drawn at, never a second copy of its fixture. */
const SceneViewport = Schema.Literals(['desktop', 'phone'])
/** The entry states every interactive plugin UI has, plus named workflow checkpoints it adds. */
const SceneState = Schema.Literals(['empty', 'loading', 'error', 'populated', 'phone'])

type SceneViewport = typeof SceneViewport.Type
type SceneState = typeof SceneState.Type

/**
 * What a fake answer is: the operation's decoded output, or its error tag so the UI shows the failure path. The output
 * is JSON, like the answer a live kernel encodes before it sends it, so a scene stands in for the transport as it is.
 */
export const SceneReply = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    output: Schema.Json,
    /** What a stream sends after `output`, in order: a live view says how it stands, then shows its picture. */
    followedBy: Schema.optionalKey(Schema.Array(Schema.Json)),
  }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
])
export type SceneReply = typeof SceneReply.Type

/** One answer to one operation, keyed by the operation id the UI calls. */
export interface SceneFixtureEntry {
  readonly operation: string
  /** Answers only the call whose input equals this one; without it, every call to `operation`. The first match wins. */
  readonly input?: Schema.Json | undefined
  readonly reply: SceneReply
}

/** What a scene asserts once it rendered: its `id` is fixed, everything else is the feature it proves. */
interface SceneDeclaration {
  /** Stable, kebab-case, unique in the repository: the capture path and the feature reference both use it. */
  readonly id: string
  readonly label: string
  readonly state: SceneState
  readonly viewport: SceneViewport
  /**
   * The operations this scene answers, keyed by operation id. A call to any other operation fails the scene: a fixture
   * never falls through to a live service, a file or a process.
   */
  readonly fixtures: ReadonlyArray<SceneFixtureEntry>
  /**
   * Why this state leaves its place on the screen empty (a chip with nothing to say, a button a phone hides). A scene
   * without it has content on screen, and a capture of it fails while there is none.
   */
  readonly drawsNothing?: string | undefined
}

/** A plugin's whole declaration: its scenes, and the Web UI they stand in for. */
export interface SceneDeclarationInput {
  readonly plugin: string
  readonly scenes: ReadonlyArray<SceneDeclaration>
}

/** A validated declaration, with the plugin its scenes belong to stamped on each scene. `id` is globally unique. */
export interface PluginScenes {
  readonly plugin: string
  readonly scenes: ReadonlyArray<SceneDeclaration>
}

const SceneFixtureEntry = Schema.Struct({
  operation: Schema.NonEmptyString.check(Schema.isPattern(/^[a-z][\w-]*(?:\.[\w-]+)+$/u)),
  input: Schema.optional(Schema.Json),
  reply: SceneReply,
})

const Scene = Schema.Struct({
  id: Schema.NonEmptyString.check(Schema.isPattern(/^[a-z][a-z\d]*(?:-[a-z\d]+)*$/u)).annotate({
    description: 'Stable kebab-case id, unique across every plugin: `<plugin>-<state>` plus an optional checkpoint.',
  }),
  label: Schema.NonEmptyString,
  state: SceneState,
  viewport: SceneViewport,
  fixtures: Schema.Array(SceneFixtureEntry),
  drawsNothing: Schema.optional(Schema.NonEmptyString),
})

const Declaration = Schema.Struct({
  plugin: Schema.NonEmptyString.check(Schema.isPattern(/^[a-z][a-z\d]*(?:-[a-z\d]+)*$/u)),
  scenes: Schema.Array(Scene),
})

export class SceneDeclarationError extends Schema.TaggedError<SceneDeclarationError>()('SceneDeclarationError', {
  scene: Schema.String,
  reason: Schema.String,
  hint: Schema.String,
}) {
  /** The line every finding prints: what is wrong, and the fix, in the declaration's own words. */
  override get message(): string {
    return `scene ${this.scene}: ${this.reason} — ${this.hint}`
  }
}

/**
 * A scene is named for its plugin and its state (`<plugin>-<state>`), and a viewport is a property of the scene, never a
 * second id. A missing entry state is a missing proof, so the empty, loading, error and populated states are all
 * required; `phone` is optional because a phone viewport renders a desktop scene.
 */
const entryStates = ['empty', 'loading', 'error', 'populated'] as const

/**
 * Decodes one plugin's declaration and fails loudly on anything that would make its proof meaningless: a bad id, a
 * duplicate scene, a fixture answering an operation twice, or a missing entry state.
 */
export const defineScenes = (input: SceneDeclarationInput): PluginScenes => {
  const decoded = Schema.decodeUnknownSync(Declaration)(input)
  const seen = new Set<string>()
  for (const scene of decoded.scenes) {
    if (seen.has(scene.id))
      throw new SceneDeclarationError({
        scene: scene.id,
        reason: 'declared twice',
        hint: 'Give each scene its own id: one id is one deep link, one capture and one feature reference.',
      })
    seen.add(scene.id)
    if (!scene.id.startsWith(`${decoded.plugin}-`))
      throw new SceneDeclarationError({
        scene: scene.id,
        reason: `does not start with its plugin id ${decoded.plugin}`,
        hint: `Rename it ${decoded.plugin}-${scene.state}, so a scene names the plugin that owns it and a feature elsewhere can link it.`,
      })
    const calls = new Set<string>()
    for (const fixture of scene.fixtures) {
      const call = fixture.input === undefined ? fixture.operation : `${fixture.operation} ${JSON.stringify(fixture.input)}`
      if (calls.has(call))
        throw new SceneDeclarationError({
          scene: scene.id,
          reason: `${call} is answered twice`,
          hint: 'One scene is one set of answers, one per operation and input: drop the copy, or split the scene in two.',
        })
      calls.add(call)
    }
  }
  const missing = entryStates.filter(state => !decoded.scenes.some(scene => scene.state === state))
  if (missing.length > 0)
    throw new SceneDeclarationError({
      scene: decoded.scenes[0]?.id ?? decoded.plugin,
      reason: `no ${missing.join(', ')} scene`,
      hint: `Declare a scene for each state (${entryStates.join(', ')}): each is a state a person can meet, and a proof of its own.`,
    })
  return decoded
}
