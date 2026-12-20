import { Effect, Path, Random } from 'effect'
import { build } from 'rolldown'
import { type Check, CheckFailure, Checks } from '../check.ts'
import { Commands } from '../command.ts'

/**
 * `plans/17-verification-debt.md` CP1: compute-microvm's docker engine against a real daemon (Docker or OrbStack). The
 * unit and system tests drive a fake docker CLI; this runs `plugins/compute-microvm/test/docker-real.system.test.ts` for
 * real: a container worker joins through host.docker.internal, runs a command, and is removed on release.
 */
export const dockerReal: Check = {
  id: 'compute/docker-real',
  title: 'compute-microvm’s docker engine provisions a real container worker, runs a command in it and removes it',
  cost: 'machine',
  ledger: 'CP1',
  requires: { binaries: ['docker', 'pnpm'], note: 'a running docker daemon and the image (default node:24-trixie, NOTRECODE_DOCKER_IMAGE)' },
  run: context =>
    Effect.gen(function* () {
      const result = yield* Commands.run({
        command: 'pnpm',
        args: ['exec', 'vitest', 'run', 'plugins/compute-microvm/test/docker-real.system.test.ts', '--project', 'system'],
        cwd: context.repoRoot,
        env: { NOTRECODE_VERIFY_DOCKER: '1' },
        timeoutMs: 300_000,
      })
      yield* Checks.requireThat(result.exitCode === 0, `the docker compute run exited ${result.exitCode}`, Checks.tail(result.stdout, result.stderr))
      yield* Checks.requireThat(/\b1 passed\b/u.test(result.stdout), 'the run did not report the container test passing', Checks.quote(result.stdout, 12))

      return Checks.passed('a real container worker joined, ran a command (uname: Linux) and was removed', Checks.quote(result.stdout, 6))
    }),
}

const sshOptions = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8']

/** One POSIX shell word: single-quoted, with embedded quotes closed and escaped (a path is never split by the host shell). */
const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`

/** One rolldown bundle of the fleet worker entry: a single file a host with only Node can run (~0.3 MB). */
const bundleWorker = Effect.fn('bundle worker')(function* (repoRoot: string, outFile: string) {
  const path = yield* Path.Path
  const input = path.join(repoRoot, 'plugins', 'fleet', 'src', 'worker-main.ts')
  yield* Effect.tryPromise({
    try: () => build({ input, platform: 'node', output: { file: outFile, format: 'esm', minify: true }, write: true, logLevel: 'warn' }),
    catch: error =>
      new CheckFailure({
        message: `bundling the fleet worker failed: ${error instanceof Error ? error.message : String(error)}`,
        hint: 'Run `pnpm exec vitest run plugins/fleet` to see whether the worker itself is broken.',
      }),
  })
})

/**
 * `plans/17-verification-debt.md` CP2: compute-ssh against a real host. The target is `NOTRECODE_VERIFY_SSH_TARGET`, else
 * `MULTI_HOST_SSH_TARGET` (the variable dshfiles' multi-host integration test reads for the same Raspberry Pi). The
 * host needs Node 22+ (found on PATH or under fnm) and must reach this machine back on the address it sees in
 * `$SSH_CLIENT`. The check bundles the worker into a root only this attempt uses (`~/.notrecode-verify/attempt-<id>`,
 * removed on the way out even when an assertion fails, never the shared `worker.mjs`), then runs
 * `plugins/compute-ssh/test/ssh.system.test.ts`: `fleet.run` demand → on-demand provisioning on the host → the run reaches
 * the cloned workspace → the idle release → the host itself reports the machine directory gone. That absence is part of
 * the success marker: without it the run leaves a machine behind and CP2 stays unproved.
 */
export const sshReal: Check = {
  id: 'compute/ssh-real',
  title: 'compute-ssh provisions a worker on demand on a real host over ssh, runs a command there and removes its directory',
  cost: 'machine',
  ledger: 'CP2',
  requires: {
    binaries: ['ssh', 'scp', 'pnpm'],
    note: 'NOTRECODE_VERIFY_SSH_TARGET or MULTI_HOST_SSH_TARGET (user@host, key in the ssh agent), Node 22+ on the host, and the host able to dial this machine',
  },
  run: context =>
    Effect.gen(function* () {
      const target = context.env['NOTRECODE_VERIFY_SSH_TARGET'] ?? context.env['MULTI_HOST_SSH_TARGET'] ?? ''
      if (target === '') return Checks.skipped('no host: set NOTRECODE_VERIFY_SSH_TARGET (or MULTI_HOST_SSH_TARGET) to user@host')
      const ssh = context.env['NOTRECODE_SSH_PATH'] ?? '/usr/bin/ssh'
      const probe = yield* Commands.run({
        command: ssh,
        // IPv4: the coordinator listens on 0.0.0.0, so the address the host dials back must be an IPv4 one.
        args: [
          '-4',
          ...sshOptions,
          target,
          'printf "client=%s\\nhome=%s\\n" "$SSH_CLIENT" "$HOME"; for node in "$HOME"/.local/share/fnm/node-versions/v2[2-9]*/installation/bin/node "$(command -v node)"; do [ -x "$node" ] && printf "node=%s\\n" "$node"; done; uname -m',
        ],
        timeoutMs: 30_000,
      })
      if (probe.exitCode !== 0)
        return Checks.skipped(`${target} is not reachable without a prompt (exit ${probe.exitCode}): ${Checks.tail('', probe.stderr, 2)}`)
      const client = context.env['NOTRECODE_VERIFY_SSH_CALLBACK_HOST'] ?? /^client=(\S+)/mu.exec(probe.stdout)?.[1]
      const node = context.env['NOTRECODE_VERIFY_SSH_NODE'] ?? /^node=(\S+)/mu.exec(probe.stdout)?.[1]
      if (client === undefined) return Checks.skipped(`${target} did not report $SSH_CLIENT, so the address it can dial back is unknown`)
      const home = /^home=(\S+)/mu.exec(probe.stdout)?.[1]
      if (home === undefined) return Checks.skipped(`${target} did not report $HOME`)
      if (node === undefined) return Checks.skipped(`${target} has no Node 22+ (PATH or fnm); install one or set NOTRECODE_VERIFY_SSH_NODE`)

      const scp = context.env['NOTRECODE_SCP_PATH'] ?? '/usr/bin/scp'
      const path = yield* Path.Path
      const dir = yield* Commands.tempDirectory('notrecode-ssh-real-')
      const bundle = path.join(dir, 'worker.mjs')
      yield* bundleWorker(context.repoRoot, bundle)
      // One root per attempt: the uploaded worker and every machine directory nest inside it, so the finalizer removes
      // exactly what this run created. The shared ~/.notrecode-verify/worker.mjs belongs to no run and is left alone.
      const attempt = (yield* Random.nextIntBetween(0, 0xff_ff_ff)).toString(16).padStart(6, '0')
      const relative = `.notrecode-verify/attempt-${attempt}`
      const root = `${home}/${relative}`
      const cleanup = Commands.run({ command: ssh, args: [...sshOptions, target, `/bin/rm -rf ${quote(root)}`], timeoutMs: 60_000 }).pipe(Effect.ignore)
      return yield* Effect.gen(function* () {
        const prepare = yield* Commands.run({ command: ssh, args: [...sshOptions, target, `/bin/mkdir -p ${quote(relative)}`], timeoutMs: 30_000 })
        yield* Checks.requireThat(prepare.exitCode === 0, `could not create ~/${relative} on ${target}`, Checks.tail(prepare.stdout, prepare.stderr))
        const copy = yield* Commands.run({
          command: scp,
          args: [...sshOptions, '-q', bundle, `${target}:${relative}/worker.mjs`],
          timeoutMs: 60_000,
        })
        yield* Checks.requireThat(copy.exitCode === 0, `could not copy the worker bundle to ${target}`, Checks.tail(copy.stdout, copy.stderr))

        const result = yield* Commands.run({
          command: 'pnpm',
          args: ['exec', 'vitest', 'run', 'plugins/compute-ssh/test/ssh.system.test.ts', '--project', 'system'],
          cwd: context.repoRoot,
          env: {
            NOTRECODE_VERIFY_SSH: '1',
            NOTRECODE_VERIFY_SSH_TARGET: target,
            NOTRECODE_VERIFY_SSH_CALLBACK_HOST: client,
            NOTRECODE_VERIFY_SSH_NODE: node,
            // Absolute, and inside this attempt's root: the worker starts in the machine directory nested below it.
            NOTRECODE_VERIFY_SSH_WORKER: `${root}/worker.mjs`,
            NOTRECODE_VERIFY_SSH_ROOT: root,
            // The markers below are read from the raw output, so no escape codes between a word and its number.
            NO_COLOR: '1',
          },
          timeoutMs: 240_000,
        })
        if (result.exitCode !== 0)
          return yield* new CheckFailure({
            message: `the ssh compute run on ${target} exited ${result.exitCode}`,
            hint: `If the worker never joined, ${target} could not dial ${client}: set NOTRECODE_VERIFY_SSH_CALLBACK_HOST to an address it reaches (a LAN IP), or allow the port in the firewall or tailnet policy.`,
            evidence: Checks.tail(result.stdout, result.stderr),
          })
        const output = `${result.stdout}\n${result.stderr}`
        yield* Checks.requireThat(/\b1 passed\b/u.test(result.stdout), 'the run did not report the ssh test passing', Checks.quote(result.stdout, 12))
        const ranOn = /ssh-real ran on ([\w-]+)/u.exec(output)?.[1]
        yield* Checks.requireThat(ranOn !== undefined, 'the run did not name the provisioned worker it ran on', Checks.quote(result.stdout, 12))
        // The success marker needs the host's own word: the machine directory is gone. A run that leaves one behind
        // proves provisioning but not cleanup, so it does not close CP2.
        const gone = /ssh-real cleaned up (\S+) \(absent=(\S+)\)/u.exec(output)
        yield* Checks.requireThat(
          gone !== null && gone[2] === gone[1],
          `the run did not report the machine directory gone on ${target}; CP2 needs the host-side absence of a directory under ${root}`,
          Checks.quote(result.stdout, 20),
        )

        return Checks.passed(
          `a worker provisioned on demand over ssh on ${target} (${probe.stdout.trim().split('\n').at(-1) ?? ''}, ${node.split('/').find(part => part.startsWith('v')) ?? 'node'}) joined, ran \`fleet.run\` on the cloned workspace (${ranOn ?? '?'}), the idle release removed it and ${target} confirmed ${gone?.[1] ?? '?'} is gone; the attempt root ${relative} was removed`,
          Checks.quote(result.stdout, 6),
        )
      }).pipe(Effect.ensuring(Effect.ignore(cleanup)))
    }),
}

/**
 * `plans/17-verification-debt.md` CP3: compute-hetzner against the real Hetzner Cloud API. It creates the cheapest
 * server (cx23 by default, about €0.01 for the run), so it runs only with `NOTRECODE_VERIFY_SPEND=1`; the token is
 * `NOTRECODE_SECRET_HCLOUD_TOKEN` (what `secret:HCLOUD_TOKEN` resolves to) and the server must reach this machine at
 * `NOTRECODE_VERIFY_PUBLIC_HOST`. `plugins/compute-hetzner/test/hetzner-real.system.test.ts` deletes every server it
 * labelled in a finalizer, also when an assertion fails.
 */
export const hetznerReal: Check = {
  id: 'compute/hetzner-real',
  title: 'compute-hetzner creates a real Hetzner server, enrolls its worker, runs a command on it and deletes it',
  cost: 'money',
  ledger: 'CP3',
  requires: {
    env: ['NOTRECODE_VERIFY_SPEND', 'NOTRECODE_SECRET_HCLOUD_TOKEN', 'NOTRECODE_VERIFY_PUBLIC_HOST'],
    binaries: ['pnpm'],
    note: 'spends money: NOTRECODE_VERIFY_SPEND=1 opts in; the server dials NOTRECODE_VERIFY_PUBLIC_HOST (an address with ports reachable from the internet)',
  },
  run: context =>
    Effect.gen(function* () {
      if (context.env['NOTRECODE_VERIFY_SPEND'] !== '1') return Checks.skipped('spends money: set NOTRECODE_VERIFY_SPEND=1 to run it')
      const result = yield* Commands.run({
        command: 'pnpm',
        args: ['exec', 'vitest', 'run', 'plugins/compute-hetzner/test/hetzner-real.system.test.ts', '--project', 'system'],
        cwd: context.repoRoot,
        env: { NOTRECODE_VERIFY_HETZNER: '1' },
        timeoutMs: 600_000,
      })
      yield* Checks.requireThat(result.exitCode === 0, `the hetzner run exited ${result.exitCode}`, Checks.tail(result.stdout, result.stderr))
      yield* Checks.requireThat(/\b1 passed\b/u.test(result.stdout), 'the run did not report the hetzner test passing', Checks.quote(result.stdout, 12))

      return Checks.passed('a real Hetzner server booted, its worker enrolled, ran a command and the server was deleted', Checks.quote(result.stdout, 6))
    }),
}
