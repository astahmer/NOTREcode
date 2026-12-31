import { type ProfileOptions, runtimeLayer } from './profiles.ts'

export { isBuiltinEnabled } from './builtin-enabled.ts'
export { requestedBuiltinIds } from './builtin-closure.ts'
export { peopleTables, resolveSharing, sharingFromConfig, sharingHolds, type SharingHold, type SharingReason, type SharingState } from './sharing.ts'
export { homeSharing } from './home-sharing.ts'
export {
  builtin,
  distributionBuiltins,
  enabledBuiltinIds,
  type BuiltinManifest,
  type BuiltinPlugin,
  type BuiltinServerStart,
  type RuntimeServices,
} from './builtins.ts'
export { LeftoverBuiltins, type BuiltinSource, type UnknownBuiltin } from './builtin-leftovers.ts'
export { forSurface, ServerStarts, SurfaceConfig, type SurfaceOverlay } from './surfaces.ts'
export {
  approvalIssuers,
  contributionArrangers,
  coreScopeModel,
  participantKinds,
  scopeLevels,
  type CoreParticipantKind,
  type CoreScopeLevel,
} from './vocabulary.ts'
export {
  OnboardingCheck,
  OnboardingPrompt,
  OnboardingStep,
  Permission,
  PluginAccess,
  pluginApiVersion,
  PluginManifest,
  PluginPlacement,
  requiredPlugins,
} from './manifest.ts'
export { OnboardingEvaluation } from './onboarding-evaluation.ts'
export { satisfiesRange } from './version-range.ts'
export {
  ApprovalMode,
  ApprovalModes,
  ConfiguredParticipant,
  distributionProfile,
  InstallationConfigFile,
  InvalidConfig,
  type InstallationDocument,
  loadConfig,
  ConfigLayers,
  type LoadedConfig,
  loadInstallation,
  NotrecodeConfig,
  mergeConfig,
  ServerBind,
  PluginSourceName,
  ActiveProfile,
  ProfileAccount,
  ProfileConfig,
  ProfileEnvelope,
  ProfileExtendsEntry,
  ProfileName,
  ProfileParts,
  type ProfilePart,
  ProfileSelectedBy,
  ProjectConfigFile,
  ThreadConfigFile,
  UserProfileFile,
  runtimePaths,
  ServerToken,
  TrustSettings,
} from './config.ts'
export { type ProfileDocument, type ResolvedProfile, UserProfileProblem, UserProfiles } from './user-profiles.ts'
export { joinBuiltins, profileSets, teamBuiltins } from './profile-sets.ts'
export {
  describeComposition,
  parseExtendsEntry,
  type ProfileContribution,
  ProfileCycle,
  ProfileMissing,
  ProfileOverlayIncomplete,
  type UserProfileFailure,
  ProfileVersionUnsupported,
} from './user-profiles.ts'
export { type DeclaredAccount, RuntimeProfile } from '@notrecode/runtime-contracts/profile'
export { adminExposure, exposureOf, guestExposure, toolsExposure, uiExposure } from '@notrecode/runtime-contracts/exposure-groups'
export { ConfigStores, type FileConfigStoreOptions } from './config-store.ts'
export { sqliteConfigStore } from './config-store-sqlite.ts'
export { ConfigResolveFailed, configResolve, ResolvedSetting, ResolvedSource, resolveSetting } from './config-resolve.ts'
export { LiveConfigRules } from './live-config.ts'
export { SettingApply } from '@notrecode/runtime-contracts/config-resolve'
export { type RuntimeSetting, runtimeSettings } from './settings.ts'
export type { ServerControl, ServerHandoff, ServerSocket } from './server.ts'
export { httpStreamsRoute } from './http-streams-mount.ts'
export { localInvocation, withLocalParticipant, type LocalParticipantOptions } from './participant.ts'
export {
  operationsContracts,
  operationsExplain,
  operationsList,
  PlanExplanationSchema,
  Profile,
  RuntimeInfo,
  runtimeInfo,
  runtimeOperations,
} from './runtime-plugin.ts'
export { makeProjectTrust, TrustGrantInput, trustGrant, trustRevoke, TrustRevokeInput, trustStatus, TrustStatusInput } from './trust.ts'
export { HomeSecrets, layerEnvSecrets, type LocatedSecret, SecretNotFound, Secrets, type SecretsShape } from './secrets.ts'
export { Runtime, runtimeLayer, type ProfileOptions, type RuntimeShape } from './profiles.ts'

/**
 * In-process: kernel, SQLite storage, the built-ins, the plugin host on the plugin directories, and boot recovery of
 * runs. Needs `FileSystem` and `Path` (provide `NodeServices.layer` at the entry point).
 */
export const local = (options: ProfileOptions = {}) => runtimeLayer('local', options)

/** `local` plus the transport on `server.host:server.port`, authenticated by `server.tokens`, serving `server.expose`. */
export const server = (options: ProfileOptions = {}) => runtimeLayer('server', options)

/**
 * The worker profile: the built-ins without hot plugins, boot recovery or a server. A worker daemon (`notre worker join`)
 * runs `@notrecode/fleet`'s outbound loop with no kernel or storage at all; this profile is where a future worker-side
 * plugin that needs the kernel loads, with plans pinned by its coordinator.
 */
export const worker = (options: ProfileOptions = {}) => runtimeLayer('worker', options)
export { bootRecovery, recoveryConcurrency } from './boot-recovery.ts'
export { OwnerTokens, type OwnerToken } from './owner-token.ts'
export { OwnerAuthorities, type OwnerAuthority } from '@notrecode/runtime-contracts/owner-authority'
export { notreCommandFor } from '@notrecode/runtime-contracts/notre-command'
export { type RestartAsk, RestartAsks } from './restart-asks.ts'
export { RestartFailures } from './restart-failure.ts'
export { LocalSignIn } from './local-sign-in.ts'
export { OwnerTokenFailure, serverOwnerToken } from './owner-token-operation.ts'
