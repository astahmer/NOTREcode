export type { WebAuthOptions } from './settings.ts'
export { type ResolvedWebAuthOptions, resolveWebAuthOptions, webAuthDefaults } from './settings.ts'
export {
  operations,
  type AccessRequest,
  type AccessRequestRole,
  AccessRequestRole as AccessRequestRoleSchema,
  type AccessRequestStatus,
  AccessRequesterName,
  GuestPrefix,
  WebFailure,
  type WebGuestSession,
  type WebParticipant,
  WebParticipant as WebParticipantSchema,
  WebRateLimited,
  type WebSession,
  webAccessRequests,
  webApproveAccess,
  webDenyAccess,
  webExtend,
  type GuestJoin,
  GuestWaiting,
  webGuestCode,
  webGuestDecide,
  webGuestLogin,
  webGuestRequests,
  webGuestRevoke,
  webGuestSessions,
  webLogin,
  webPublicOrigin,
  webRedeem,
  webRequestAccess,
  webRequestStatus,
  webRevoke,
  webSessions,
} from './contracts.ts'
export { type WebAuthPluginOptions, webAuthPlugin } from './plugin.ts'
export { type WebCredentialsOptions, webCredentials, type WebResolverOptions, WebSessions } from './resolver.ts'
export { webAuthRoute } from './route.ts'
