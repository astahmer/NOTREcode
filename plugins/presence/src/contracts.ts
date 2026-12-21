/**
 * Presence's operation contracts. Only re-exports: the heartbeat a client sends (`presence.watch`, `.list`, `.leave`)
 * lives apart from the views the web app reads, so the browser SDK (which needs the heartbeat only) bundles just that
 * module. With `"sideEffects": false`, a bundler drops a re-exported module nothing uses (the SDK budget, M65).
 */
export {
  AgentFace,
  PresenceDenied,
  PresenceInputInvalid,
  PresenceStorageFailure,
  PresenceView,
  presenceLeave,
  presenceList,
  presenceWatch,
  WatchAnswer,
  Watcher,
  WatcherKind,
  WatchVia,
} from './contracts/heartbeat.ts'
export * from './contracts/views.ts'
