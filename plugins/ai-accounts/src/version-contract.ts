import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

export const VersionProvider = Schema.Literals(['claude', 'codex', 'opencode', 'copilot', 'vibe', 'gemini', 'cursor'])
export const InstallOwner = Schema.Literals(['npm', 'brew', 'nix', 'binary', 'manual'])

/** How a CLI is named on a screen. A provider id alone reads as a package name; these are the products people install. */
export const providerLabels = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  copilot: 'GitHub Copilot CLI',
  vibe: 'Mistral Vibe',
  gemini: 'Gemini CLI',
  cursor: 'Cursor Agent',
} satisfies Record<typeof VersionProvider.Type, string>

export const VersionRow = Schema.Struct({
  provider: VersionProvider,
  executable: Schema.String,
  resolvedPath: Schema.optionalKey(Schema.String),
  realPath: Schema.optionalKey(Schema.String),
  shadowedPaths: Schema.Array(Schema.String),
  installedState: Schema.Literals(['installed', 'missing', 'unreadable', 'probe-failed', 'parse-failed', 'timeout']),
  version: Schema.optionalKey(Schema.String),
  rawVersion: Schema.optionalKey(Schema.String),
  versionKind: Schema.Literals(['semver', 'calendar', 'unknown']),
  installOwner: InstallOwner,
  ownerEvidence: Schema.String,
  latestState: Schema.Literals(['offline', 'unsupported', 'fresh', 'stale', 'unavailable', 'timeout']),
  latest: Schema.optionalKey(Schema.String),
  latestSource: Schema.optionalKey(Schema.String),
  latestTrust: Schema.optionalKey(Schema.Literal('untrusted')),
  latestCompatibility: Schema.optionalKey(Schema.Literals(['same-registry-package', 'reference-only'])),
  observedAt: Schema.Number,
  latestObservedAt: Schema.optionalKey(Schema.Number),
  latestExpiresAt: Schema.optionalKey(Schema.Number),
  /**
   * How the installed version stands against the versions its runtime's output was recorded on: `newer` or `older` than
   * all of them (then `testedAgainst` is the nearest one), or `within`. Absent when the runtime recorded none.
   */
  tested: Schema.optionalKey(Schema.Literals(['within', 'newer', 'older'])),
  testedAgainst: Schema.optionalKey(Schema.String),
  hint: Schema.String,
})
export type VersionRow = typeof VersionRow.Type

export class HarnessInventoryUnavailable extends Schema.TaggedError<HarnessInventoryUnavailable>()('HarnessInventoryUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const harnessVersions = defineOperation({
  id: 'harness.versions',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Inventory local agent CLI versions and path-based install ownership without reading provider profiles. Use refresh to allow public registry lookups; registry versions are untrusted and no updates are installed.',
  input: Schema.Struct({
    refresh: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Allow public registry lookups on a cache miss or expiry. By default, only cached metadata is shown.',
    }),
    recordedOnly: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Only the CLIs whose agent CLI recorded the versions its output was read on (what `notre doctor` compares); the others are not spawned.',
    }),
  }),
  output: Schema.Array(VersionRow),
  error: HarnessInventoryUnavailable,
})
