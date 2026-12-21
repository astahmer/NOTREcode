/**
 * What another chat platform's package reuses to route across several NOTREcode servers (multiplayer M66): the router,
 * the relay protocol, the relay client a peer pulls with and the relay route a hub serves. Slack's one Request URL
 * reaches one server, which routes the way Discord's Gateway holder does (M60), so both share these instead of copies;
 * since M70 they share the hub itself and a peer's pull loop, so an installation bridging both runs one of each.
 */
export { type RoutedKind, Router, type RouterSql } from './router.ts'
export {
  decodeRelayEvent,
  encodeRelayEvent,
  handedOver,
  placeOfEvent,
  type RelayEvent,
  type RelayPlatform,
  type RelayRequest,
  type WatchedPlace,
} from './relay-wire.ts'
export { RelayClient, RelayDropped, type RelayHandlers, type RelayOutgoing, type RoutedIdentity } from './relay.ts'
export { type HubListener, type HubPlatform, makeRoutedHub, type RoutedHub } from './routed-hub.ts'
export { makeRelayPeer, type PeerPort, type RelayPeer } from './relay-peer.ts'
export { type HubOptions, type HubSql, HubStoreFailed, hubStore, onlineAt, pullPresenceMs, serveRelay } from './relay-serve.ts'
