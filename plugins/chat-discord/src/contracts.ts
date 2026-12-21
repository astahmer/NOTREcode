/**
 * What another chat platform's package reuses to route across several NOTREcode servers (multiplayer M66): the router,
 * the relay protocol, the relay client a peer pulls with and the relay route a hub serves. Slack's one Request URL
 * reaches one server, which routes the way Discord's Gateway holder does (M60), so both share these instead of copies.
 */
export { type RoutedKind, Router, type RouterSql } from './router.ts'
export { decodeRelayEvent, encodeRelayEvent, handedOver, placeOfEvent, type RelayEvent, type RelayRequest, type WatchedPlace } from './relay-wire.ts'
export { RelayClient, RelayDropped, type RelayOutgoing, type RoutedIdentity } from './relay.ts'
export { type HubOptions, type HubSql, HubStoreFailed, hubStore, onlineAt, pullPresenceMs, serveRelay } from './relay-serve.ts'
