import { contribute, contributeEach, type EachContribution } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import { Effect, Option, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { makeTailscaleCli } from './cli.ts'
import { type Machine, TailscaleUnavailable, tailscaleMachines, tailscaleServeStart, tailscaleServeStatus, tailscaleServeStop } from './contracts.ts'
import { resolveTailscaleSettings, TailscaleOptions } from './options.ts'
import { holdStartedServes, makeServe } from './serve.ts'
import { decodeTailnetStatus, type Tailnet } from './status.ts'
import { fleetCandidatesFromTailnet } from './fleet-candidates.ts'
import { suggestMachines } from './suggest.ts'
import { taildropChannel } from './taildrop.ts'

/** One doctor finding, as much of it as this plugin reads and writes back (the runtime's own shape, by id). */
interface DoctorFindingView {
  readonly check: string
  readonly status: 'ok' | 'warn' | 'fail' | 'skipped'
  readonly summary: string
  readonly hint: string | null
}

/** The doctor report, as much of it as this plugin reads and writes back. */
interface DoctorReportView {
  readonly worst: 'ok' | 'warn' | 'fail'
  readonly findings: ReadonlyArray<DoctorFindingView>
}

/** web-auth's `web.origins` answer, as much of it as this plugin reads and writes back. */
interface OriginsView {
  readonly origins: ReadonlyArray<{ readonly reach: 'internet' | 'tailnet' | 'lan'; readonly origin: string }>
  readonly enable: ReadonlyArray<{ readonly reach: 'internet' | 'tailnet' | 'lan'; readonly operation: string }>
}

const worstOf = (findings: ReadonlyArray<DoctorFindingView>): 'ok' | 'warn' | 'fail' =>
  findings.some(finding => finding.status === 'fail') ? 'fail' : findings.some(finding => finding.status === 'warn') ? 'warn' : 'ok'

/**
 * Tailscale: this tailnet's machines for fleet and compute host picking, `notre serve` over HTTPS on a tailnet address, and
 * Taildrop as a drop channel (all three in this plugin's own operations and contributions; nothing else imports it).
 * Off by default (writing plugins, rule 1): it spawns `tailscale` and reads the owner's tailnet.
 *
 * The plugin only ever runs `status`, `serve` and `file cp`. It never runs `funnel`, `up`, `down`, `set` or an ACL call,
 * so enabling it never publishes a machine or changes a tailnet's policy.
 */
export const makeTailscalePlugin = (options: TailscaleOptions = {}) =>
  definePlugin({
    id: 'tailscale',
    version: '0.1.0',
    operations: [tailscaleMachines, tailscaleServeStatus, tailscaleServeStart, tailscaleServeStop],
    setup: Effect.gen(function* () {
      const settings = resolveTailscaleSettings(options)
      const cli = makeTailscaleCli({ binary: settings.binary })
      // The spawner is a kernel service, captured once in setup: the operation impls answer with `Kernel` only.
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const runCli = (call: Parameters<typeof cli.run>[0]) => cli.run(call).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))

      /** `tailscale status --json`, and the typed answer when the program, the daemon or the login is missing. */
      const tailnet: Effect.Effect<Tailnet, TailscaleUnavailable> = Effect.gen(function* () {
        const output = yield* runCli({ label: 'status', args: ['status', '--json'], timeoutSeconds: settings.timeoutSeconds })
        if (output.exitCode !== 0)
          return yield* Effect.fail(
            new TailscaleUnavailable({
              reason: 'not-connected',
              message: `tailscale status exited with ${output.exitCode}: ${output.stderr.trim() || output.stdout.trim() || 'no output'}`,
              hint: 'Run `tailscale status` by hand to see why, then `tailscale up` to connect this machine.',
            }),
          )
        return yield* decodeTailnetStatus(output.stdout)
      })

      const machines: Effect.Effect<
        { readonly tailnet: string | null; readonly self: Machine; readonly machines: ReadonlyArray<Machine> },
        TailscaleUnavailable
      > = Effect.map(tailnet, status => ({ tailnet: status.tailnet, self: status.self, machines: status.machines }))

      // The doctor is another plugin: `contributeEach` selects it by id, so this plugin loads without it (no cycle). Only
      // while this plugin is enabled does the finding appear, which is why the check is worth nothing when it is off.
      const doctorFinding: EachContribution = contributeEach({
        select: operation => operation.id === 'installation.doctor',
        build: () => ({
          phase: 'finalize',
          name: 'tailscale',
          map: (report: DoctorReportView) =>
            tailnet.pipe(
              Effect.match({
                onFailure: (error): DoctorFindingView => ({ check: 'tailscale', status: 'warn', summary: error.message, hint: error.hint }),
                onSuccess: (status): DoctorFindingView => ({
                  check: 'tailscale',
                  status: 'ok',
                  summary: `${status.machines.length} tailnet machine${status.machines.length === 1 ? '' : 's'} reachable${status.tailnet === null ? '' : ` on ${status.tailnet}`}`,
                  hint: null,
                }),
              }),
              Effect.map(finding => {
                const findings = [...report.findings, finding]
                return { worst: worstOf(findings), findings }
              }),
            ),
        }),
      })

      // The `notre serve` port, read per call: a restart on another port is seen without reloading the plugin.
      const serverPort = resolveSetting({ key: 'server.port', schema: Schema.Int }).pipe(Effect.map(Option.getOrUndefined))
      const started = yield* holdStartedServes
      const serve = makeServe({
        runCli,
        settings,
        serverPort,
        self: Effect.flatMap(tailnet, status => Effect.succeed(status.self)),
        started: started.targets,
      })
      yield* Effect.addFinalizer(() => started.release(serve.stopStarted))

      // web-auth's `web.origins`, by id: the serve URL joins the tailnet origins when another origin took the public slot,
      // and with no tailnet origin at all, a connected Tailscale offers `tailscale.serve.start` as the one click.
      const servedOrigins: EachContribution = contributeEach({
        select: operation => operation.id === 'web.origins',
        build: () => ({
          phase: 'finalize',
          name: 'tailscale-serve',
          map: (answer: OriginsView) =>
            serve.status().pipe(
              Effect.map((status): OriginsView => {
                const served = status.entries.find(entry => entry.mine)?.url
                if (served !== undefined && answer.origins.some(entry => entry.origin === served)) return answer
                if (served !== undefined) {
                  const before = answer.origins.filter(entry => entry.reach === 'internet')
                  const after = answer.origins.filter(entry => entry.reach !== 'internet')
                  return { ...answer, origins: [...before, { reach: 'tailnet', origin: served }, ...after] }
                }
                if (answer.origins.some(entry => entry.reach === 'tailnet')) return answer
                return { ...answer, enable: [...answer.enable, { reach: 'tailnet', operation: tailscaleServeStart.id }] }
              }),
              Effect.orElseSucceed(() => answer),
            ),
        }),
      })

      // web-auth's `web.publicOrigin`, selected by id so this plugin loads without it: while `tailscale serve` proxies this
      // installation, the tailnet reaches it at that https URL, so every copied page link (the pairing QR first) uses it.
      // An origin the owner or a running tunnel already named wins.
      const servedOrigin: EachContribution = contributeEach({
        select: operation => operation.id === 'web.publicOrigin',
        build: () => ({
          phase: 'finalize',
          name: 'tailscale-serve',
          map: (answer: { readonly origin: string | null }) =>
            answer.origin !== null
              ? Effect.succeed(answer)
              : serve.status().pipe(
                  Effect.map(status => ({ origin: status.entries.find(entry => entry.mine)?.url ?? null })),
                  Effect.orElseSucceed(() => answer),
                ),
        }),
      })

      return [
        contribute(tailscaleMachines).impl({ name: 'tailscale-cli', run: () => machines }),
        contribute(tailscaleServeStatus).impl({ name: 'tailscale-cli', run: () => serve.status() }),
        contribute(tailscaleServeStart).impl({ name: 'tailscale-cli', run: input => serve.start(input) }),
        contribute(tailscaleServeStop).impl({ name: 'tailscale-cli', run: input => serve.stop(input) }),
        doctorFinding,
        servedOrigin,
        servedOrigins,
        suggestMachines({ machines: Effect.map(tailnet, status => status.machines), notrePort: settings.notrePort }),
        fleetCandidatesFromTailnet(tailnet),
        ...taildropChannel({ runCli, timeoutSeconds: settings.timeoutSeconds }),
      ]
    }),
  })
