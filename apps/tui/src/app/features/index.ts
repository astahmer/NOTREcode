import type { ContributedFeature, TuiFeatureKind, TuiFeatureSpec } from '@notrecode/cli-plugin/tui'
import { Effect, Result, Schema } from 'effect'
import { contributedFeatures } from '../screens.gen.ts'

/** The modules a feature id already loaded, so a second lease, card or picker reuses the one it opened. */
const loaded = new Map<string, TuiFeatureSpec>()

/** A feature whose module did not load: the banner names what failed and the fix, never a bare stack. */
export class FeatureLoadFailed extends Schema.TaggedError<FeatureLoadFailed>()('FeatureLoadFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * The features plugins declare in their `notrecode.tui` manifest rows: the declaration (opaque id, shell kind,
 * operations) is data, and a module loads the first time its feature runs. The shell never names a plugin or a feature
 * id itself: it draws a kind and compares the opaque id with what the declaration carries.
 */
export class FeatureRegistry {
  static readonly byId = (feature: string): ContributedFeature | undefined => contributedFeatures.find(entry => entry.feature === feature)

  static readonly ofKind = (kind: TuiFeatureKind): ReadonlyArray<ContributedFeature> => contributedFeatures.filter(entry => entry.kind === kind)

  /**
   * What a named comment reads as, for the `markdown-comment` features the model says are loaded (`comments`); `null`
   * leaves the comment hidden. A frame calls it, so a module that throws on one comment gives that comment's source
   * instead of ending the terminal.
   */
  static readonly commentMarkdown =
    (comments: ReadonlyArray<string>) =>
    (name: string, text: string): string | null => {
      const comment = comments.includes(name) ? loaded.get(name)?.comment : undefined
      if (comment === undefined) return null
      return Result.getOrElse(
        Result.try(() => comment.markdown(text)),
        () => `\`\`\`\n${text.trim()}\n\`\`\``,
      )
    }

  /**
   * The module one feature declares, loaded once and kept: a plugin that declares no such feature, or a module that
   * throws, fails here with the sentence its banner shows.
   */
  static readonly load = (feature: string): Effect.Effect<TuiFeatureSpec, FeatureLoadFailed> =>
    Effect.suspend(() => {
      const known = loaded.get(feature)
      if (known !== undefined) return Effect.succeed(known)
      const entry = FeatureRegistry.byId(feature)
      if (entry === undefined)
        return Effect.fail(
          new FeatureLoadFailed({
            message: `no plugin declares the ${feature} feature`,
            hint: 'Run `notre plugins list` to see the loaded plugins, or enable the one that declares it.',
          }),
        )
      return Effect.tryPromise({
        try: () => entry.load(),
        catch: error =>
          new FeatureLoadFailed({
            message: `the ${feature} feature did not load: ${error instanceof Error ? error.message : String(error)}`,
            hint: `Run \`notre plugins update\`, or disable ${entry.plugin} (\`notre plugins disable ${entry.plugin}\`).`,
          }),
      }).pipe(Effect.tap(spec => Effect.sync(() => void loaded.set(feature, spec))))
    })
}
