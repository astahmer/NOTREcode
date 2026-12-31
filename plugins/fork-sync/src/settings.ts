import { Schema } from 'effect'

/** The upstream notrecode a fork follows when the person names none. */
export const canonicalUpstream = 'https://github.com/astahmer/notrecode.git'

/** The plugin configuration (`plugins.builtin.fork-sync.config`), schema-only so the runtime reads it without loading the plugin. */
export const ForkSyncOptions = Schema.Struct({
  checkout: Schema.optionalKey(Schema.String).annotate({
    description: 'The NOTREcode checkout to watch. Default: the checkout this notrecode runs from; none (a release or npm install) turns the plugin off.',
  }),
  upstreamRemote: Schema.optionalKey(Schema.String).annotate({
    description: 'The remote that names upstream notrecode in the checkout. Default `upstream`; a clone of upstream itself follows `origin`.',
  }),
  upstreamUrl: Schema.optionalKey(Schema.String).annotate({
    description: `Where upstream notrecode lives, added as the upstream remote by the first \`notre fork fetch\` when the checkout has none. Default \`${canonicalUpstream}\`.`,
  }),
  branch: Schema.optionalKey(Schema.String).annotate({ description: 'The upstream branch to follow. Default `main`.' }),
  suggestOnRelease: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Suggest a sync once upstream tags a release the fork does not have. Default on.',
  }),
  suggestOnSecurity: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Suggest a sync as soon as upstream lands a security fix (`fix(security)`, `security:` or a CVE in the subject). Default on.',
  }),
  suggestAfterChanges: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 500 }))).annotate({
    description: 'Suggest a sync once this many changes a person can see (`feat`, `fix`, `perf`) landed upstream; 0 never does. Default 10.',
  }),
})
export type ForkSyncOptions = typeof ForkSyncOptions.Type
