import { processState } from '@notrecode/kernel/process-state'
import type { Authenticate } from '@notrecode/transport'
import type { HttpMount, HttpMountContext, MountedApp } from '@notrecode/transport/http-mount'
import { Effect, type Layer, Schema } from 'effect'
import { McpConfig } from './settings.ts'

/**
 * The apps already built, per server (its `authenticate` layer) and per path: a config apply that keeps the path keeps
 * the app, so open MCP sessions survive it.
 */
const built = processState({ key: '@notrecode/mcp/http-mount#built', make: () => new WeakMap<Layer.Layer<Authenticate>, Map<string, MountedApp>>() })

/**
 * The Streamable HTTP endpoint at `http.path` (default the manifest's `/mcp`), authenticated by the server's own tokens.
 * On unless `http.enabled` is `false`: a `notre mcp serve` an agent CLI spawns forwards its client here. The MCP server
 * module is loaded only when the route is mounted.
 */
export const httpMount: HttpMount = Effect.fn('mcp http mount')(function* (context: HttpMountContext) {
  if (context.entry?.enabled === false) return undefined
  const decoded = Schema.decodeUnknownOption(McpConfig)(context.entry?.config ?? {})
  if (decoded._tag === 'None' || decoded.value.http?.enabled === false) return undefined
  const configured = decoded.value.http?.path
  const path: `/${string}` = configured === undefined || !configured.startsWith('/') ? context.prefix : `/${configured.slice(1)}`
  const apps = built.get(context.authenticate) ?? new Map<string, MountedApp>()
  built.set(context.authenticate, apps)
  const existing = apps.get(path)
  if (existing !== undefined) return { prefix: path, app: existing }
  const { makeHttpApp } = yield* Effect.promise(() => import('./server.ts'))
  const app = yield* makeHttpApp({ kernel: context.kernel, onBehalfOf: context.participant, path }).pipe(Effect.provide(context.authenticate), Effect.orDie)
  apps.set(path, app)

  return { prefix: path, app }
})
