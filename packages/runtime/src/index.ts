import { type ProfileOptions, runtimeLayer } from './profiles.ts'

export { isBuiltinEnabled } from './builtin-enabled.ts'
export { builtin, builtinPlugins, type BuiltinManifest, type BuiltinPlugin, type RuntimeServices } from './builtins.ts'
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
export { type ActivePlugins, PluginApplyFailed, PluginControl, type PluginControlShape } from './plugin-control.ts'
export {
  ApprovalMode,
  ApprovalModes,
  ConfiguredParticipant,
  distributionProfile,
  FederationSettings,
  FleetSettings,
  InstallationConfigFile,
  InvalidConfig,
  type InstallationDocument,
  loadConfig,
  ConfigLayers,
  type LoadedConfig,
  loadInstallation,
  MaocodeConfig,
  maoCommandFor,
  mergeConfig,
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
  UserProfileFile,
  RuntimeConfig,
  runtimePaths,
  ServerToken,
  TrustSettings,
} from './config.ts'
export { type ProfileDocument, type ResolvedProfile, UserProfileProblem, UserProfiles } from './user-profiles.ts'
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
export { type DeclaredAccount, RuntimeProfile } from '@maocode/runtime-contracts/profile'
export {
  adminExposure,
  adminOperations,
  clientOperations,
  exposureOf,
  guestExposure,
  guestOperations,
  toolsExposure,
  uiExposure,
  uiOperations,
} from './exposure.ts'
export {
  ConfigStore,
  ConfigStoreFailure,
  type ConfigStoreShape,
  ConfigStores,
  type ConfigTarget,
  type FileConfigStoreOptions,
  type JsonObject,
} from './config-store.ts'
export { sqliteConfigStore } from './config-store-sqlite.ts'
export { ConfigResolveFailed, configResolve, ResolvedSetting, ResolvedSource, resolveSetting } from './config-resolve.ts'
export { type ConfigApplied, LiveConfig, LiveConfigRules, type LiveConfigShape, PendingRestart } from './live-config.ts'
export { type RuntimeSetting, runtimeSettings, SettingApply } from './settings.ts'
export type { MountedApp, MountedRoute, ServerControl, ServerHandoff } from './server.ts'
export { httpStreamsRoute } from './http-streams-mount.ts'
export { localInvocation, withLocalParticipant, type LocalParticipantOptions } from './participant.ts'
export { operationsContracts, operationsExplain, operationsList, PlanExplanationSchema, Profile, RuntimeInfo, runtimeInfo } from './runtime-plugin.ts'
export {
  makeProjectTrust,
  type TrustChange,
  TrustConfigFile,
  TrustError,
  TrustGrantInput,
  trustGrant,
  TrustInfo,
  TrustLevel,
  TrustLoadDirectory,
  TrustLoads,
  type TrustPolicy,
  TrustReport,
  trustRevoke,
  TrustRevokeInput,
  TrustSource,
  trustStatus,
  TrustStatusInput,
  TrustStore,
  type TrustStoreShape,
} from './trust.ts'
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
 * The worker profile: the built-ins without hot plugins, boot recovery or a server. A worker daemon (`mao worker join`)
 * runs `@maocode/fleet`'s outbound loop with no kernel or storage at all; this profile is where a future worker-side
 * plugin that needs the kernel loads, with plans pinned by its coordinator.
 */
export const worker = (options: ProfileOptions = {}) => runtimeLayer('worker', options)
export { TriggersRuntime } from './triggers-builtin.ts'
export { bootRecovery, recoveryConcurrency } from './boot-recovery.ts'
export { OwnerTokens, ownerAuthorityOf, type OwnerAuthority, type OwnerToken } from './owner-token.ts'
export { LocalSignIn } from './local-sign-in.ts'
export { OwnerTokenFailure, serverOwnerToken } from './owner-token-operation.ts'
export { DoctorFinding, DoctorReport, installationDoctor } from './doctor-contracts.ts'
