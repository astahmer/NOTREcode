import { type ComputeAdapter, notConfigured, registerAdapter } from '@notrecode/compute/adapter'
import { ComputeFailure, ComputeNotConfigured, type ProviderInfo } from '@notrecode/compute/contracts'
import { Shell } from '@notrecode/compute/shell'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { Clock, Duration, Effect, type Layer, Option, type Redacted, Schedule } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'
import { machineLabel, makeHetznerApi } from './api.ts'
import { installNode, userData, userDataLimit } from './cloud-init.ts'
import type { HetznerComputeOptions } from './options.ts'

/** Resolves `secret:ALIAS` server-side; the runtime passes its Secrets service. */
type ResolveSecret = (ref: string) => Effect.Effect<Redacted.Redacted<string>, { readonly message: string }>

export interface HetznerPluginOptions extends HetznerComputeOptions {
  readonly resolveSecret?: ResolveSecret | undefined
  /** The HTTP client; default fetch. */
  readonly http?: Layer.Layer<HttpClient.HttpClient> | undefined
}

/** List price of cx23 in November 2026 (€0.0096/h excl. VAT), rounded up to micro-dollars. */
const defaultCostMicrosPerHour = 11_000

const configHint =
  'Enable compute-hetzner with { "token": "secret:HCLOUD_TOKEN" } as its config (notre plugins configure compute-hetzner) and export NOTRECODE_SECRET_HCLOUD_TOKEN on the server, then retry.'

const describeInfo = (options: HetznerComputeOptions, configured: boolean, hint: string | null): ProviderInfo => ({
  provider: 'hetzner',
  description: `A Hetzner Cloud server per machine (${options.serverType ?? 'cx23'} in ${options.location ?? 'fsn1'} by default), booted with cloud-init that starts the fleet worker; release deletes the server.`,
  configured,
  hint,
  costMicrosPerHour: options.costMicrosPerHour ?? defaultCostMicrosPerHour,
  supports: ['image', 'region', 'labels', 'idleTtlMs'],
})

/** A server name: the machine id plus the attempt time, so a restarted provisioning never collides with the old server. */
const serverName = (machineId: string, at: number) => `${machineId.slice(0, 50)}-${at.toString(36)}`

/**
 * Provider `hetzner`: a Hetzner Cloud server per machine. `create` checks the token and the project (no server yet, no
 * cost); `start` replaces any server of an earlier attempt, creates one whose cloud-init installs Node and starts the
 * fleet worker with the one-time token, and waits for `running`; `destroy` deletes every server labelled with the
 * machine id, so it is safe to repeat and also cleans up after a crash between the create call and its answer.
 */
export const hetznerComputePlugin = (options: HetznerPluginOptions = {}) =>
  definePlugin({
    id: 'compute-hetzner',
    version: '1.0.0',
    setup: Effect.gen(function* () {
      const tokenRef = options.token ?? 'secret:HCLOUD_TOKEN'
      const resolveSecret = options.resolveSecret
      if (resolveSecret === undefined)
        return registerAdapter(
          notConfigured(
            describeInfo(options, false, `no secret resolver: compute-hetzner runs inside \`notre serve\`, which resolves ${tokenRef}. ${configHint}`),
          ),
        )
      const http = yield* HttpClient.HttpClient.pipe(Effect.provide(options.http ?? FetchHttpClient.layer))
      const token = resolveSecret(tokenRef).pipe(
        Effect.mapError(
          error => new ComputeNotConfigured({ provider: 'hetzner', message: `${tokenRef} does not resolve: ${error.message}`, hint: configHint }),
        ),
      )
      const api = makeHetznerApi({ http, baseUrl: options.apiUrl ?? 'https://api.hetzner.cloud/v1', tokenRef, token })
      const pollInterval = Duration.millis(options.pollIntervalMs ?? 2_000)
      const bootTimeoutMs = options.bootTimeoutMs ?? 180_000

      const removeAll = (machineId: string) =>
        Effect.flatMap(api.findByMachine(machineId), servers => Effect.forEach(servers, server => api.remove(server.id), { discard: true }))

      const awaitRunning = (server: { readonly id: number; readonly name: string }) =>
        api.get(server.id).pipe(
          Effect.repeat({ schedule: Schedule.spaced(pollInterval), until: current => current.status === 'running' }),
          Effect.timeoutOrElse({
            duration: Duration.millis(bootTimeoutMs),
            orElse: () =>
              Effect.fail(
                new ComputeFailure({
                  message: `hetzner server ${server.name} did not reach running in ${bootTimeoutMs} ms`,
                  hint: 'Check the server in the Hetzner console (status, location capacity); raise bootTimeoutMs if boots are slow there, then provision again.',
                }),
              ),
          }),
        )

      const adapter: ComputeAdapter = {
        info: describeInfo(options, true, null),
        // Validates the token and the project before the durable run journals a machine; nothing is billed yet.
        create: input => Effect.as(api.findByMachine(input.machineId), input.machineId),
        start: input =>
          Effect.gen(function* () {
            yield* removeAll(input.machineId)
            const url = (options.coordinatorUrl ?? '{url}').replaceAll('{url}', input.coordinatorUrl)
            const script = userData({
              machineId: input.machineId,
              install: options.installCommand ?? installNode,
              command: Shell.withUrl(options.workerCommand ?? ['notre', 'worker', 'join', '{url}'], url),
              flags: Shell.workerFlags({
                machineId: input.machineId,
                home: '.',
                slots: input.spec.cpu ?? 1,
                tools: options.tools ?? ['node'],
                labels: input.spec.labels,
              }),
              token: input.token,
            })
            if (script.length > userDataLimit)
              return yield* new ComputeFailure({
                message: `hetzner user data is ${script.length} bytes, above Hetzner's ${userDataLimit}`,
                hint: 'Shorten installCommand: download a script from a URL instead of inlining it.',
              })
            const server = yield* api.create({
              name: serverName(input.machineId, yield* Clock.currentTimeMillis),
              serverType: options.serverType ?? 'cx23',
              location: input.spec.region ?? options.location ?? 'fsn1',
              image: input.spec.image ?? options.image ?? 'ubuntu-24.04',
              userData: script,
              labels: { [machineLabel]: input.machineId, notrecode: 'compute' },
              sshKeys: options.sshKeys ?? [],
            })
            yield* awaitRunning(server)
          }).pipe(Effect.withSpan('hetzner server start', { attributes: { machineId: input.machineId } })),
        destroy: input => removeAll(input.machineId).pipe(Effect.withSpan('hetzner server destroy', { attributes: { machineId: input.machineId } })),
      }
      return registerAdapter(adapter)
    }),
  })

/** The `compute-hetzner` built-in entry's plugin: the API token stays a `secret:ALIAS`, resolved per call by the runtime's `Secrets`. */
export const hetznerBuiltinPlugin = (options: HetznerComputeOptions) =>
  definePlugin({
    id: 'compute-hetzner',
    version: '1.0.0',
    setup: Effect.gen(function* () {
      const secrets = yield* Effect.serviceOption(Secrets)
      const resolveSecret = Option.getOrUndefined(Option.map(secrets, each => (ref: string) => each.resolve(ref)))
      return yield* hetznerComputePlugin({ ...options, resolveSecret }).setup
    }),
  })
