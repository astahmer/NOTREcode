/**
 * How this `notre` was installed, from where its code runs. Each kind upgrades differently: a binary cannot replace itself
 * on every install (nix, npm), so `notre update` names the command for the kind instead of guessing (plans/13-cli.md open
 * question 6; t3code's `invokeInstallation` was the reference).
 */
type InstallKind = 'source' | 'bun-binary' | 'npm' | 'nix' | 'unknown'

export interface InstallFacts {
  /** `argv[1]`: absent for a compiled binary. */
  readonly script: string | undefined
  readonly execPath: string
  /** This module's URL: `/$bunfs/…` inside a Bun-compiled binary. */
  readonly moduleUrl: string
  /** The NOTREcode checkout above the running code, when there is one. */
  readonly checkout: string | undefined
  /**
   * `NOTRE_UPDATE_COMMAND`: the update a launcher that runs a checkout declares (nixfiles devClis exports `notre-update`,
   * which fetches its dedicated checkout, refuses local edits, installs and rebuilds the bundle).
   */
  readonly updateCommand?: string | undefined
}

export interface Installation {
  readonly kind: InstallKind
  /** What the kind was recognized from. */
  readonly evidence: string
  /** What updates the code; `notre update` then gates and promotes the result. Empty when there is nothing to fetch. */
  readonly update: ReadonlyArray<string>
  /** Whether `notre update` can build and promote the new code itself (a checkout), or only prints the command. */
  readonly builds: boolean
  /** The one command `notre update --run --yes` executes (argv); `null` when the update needs a person (a checkout's VCS, a flake). */
  readonly run: ReadonlyArray<string> | null
}

/** Builds the binaries in the checkout and copies the bytecode binary over the running one. */
const binaryRun = (options: { readonly checkout: string; readonly execPath: string }) => [
  '/bin/sh',
  '-c',
  'cd "$1" && node apps/cli/build.ts && cp apps/cli/dist/notre-bun-bytecode "$2"',
  'notre-upgrade',
  options.checkout,
  options.execPath,
]

const inNixStore = (value: string | undefined) => value?.startsWith('/nix/store/') === true

/** A bare command name resolved on PATH: an env value is never a path, an argument list or a shell string. */
const bareCommand = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u

export const detectInstallation = (facts: InstallFacts): Installation => {
  // A node interpreter from the nix store runs any install: only a compiled binary, which has no script, is its own execPath.
  const executable = facts.script === undefined ? facts.execPath : undefined
  const nix = [facts.script, executable, facts.moduleUrl.replace(/^file:\/\//u, '')].find(inNixStore)
  if (nix !== undefined)
    return {
      kind: 'nix',
      evidence: nix,
      update: [
        'nix flake update notrecode   # in the flake that pins notrecode, then re-apply it (nixapply, home-manager switch, …)',
        "nix profile upgrade --regex '.*notrecode.*'   # for a profile install",
      ],
      builds: false,
      run: ['nix', 'profile', 'upgrade', '--regex', '.*notrecode.*'],
    }
  if (facts.moduleUrl.includes('/$bunfs/') || (facts.script === undefined && facts.checkout === undefined))
    return {
      kind: 'bun-binary',
      evidence: facts.execPath,
      update: [
        'node apps/cli/build.ts   # in a NOTREcode checkout; then notre update --from <checkout>/apps/cli/dist',
        `cp <checkout>/apps/cli/dist/notre-bun-bytecode ${facts.execPath}`,
      ],
      builds: false,
      run: facts.checkout === undefined ? null : binaryRun({ checkout: facts.checkout, execPath: facts.execPath }),
    }
  const script = facts.script ?? ''
  if (script.includes('/node_modules/') && (facts.checkout === undefined || !script.startsWith(facts.checkout))) {
    const run = script.includes('/pnpm/') ? ['pnpm', 'add', '--global', '@notrecode/cli@latest'] : ['npm', 'install', '--global', '@notrecode/cli@latest']
    return { kind: 'npm', evidence: script, update: [run.join(' ')], builds: false, run }
  }
  if (facts.checkout !== undefined && facts.updateCommand !== undefined && bareCommand.test(facts.updateCommand))
    return {
      kind: 'source',
      // The evidence stays the bare checkout: `notre update` builds from that path after the update ran.
      evidence: facts.checkout,
      update: [`${facts.updateCommand}   # NOTRE_UPDATE_COMMAND: the launcher's own update of the checkout it is configured with`],
      builds: true,
      run: [facts.updateCommand],
    }
  if (facts.checkout !== undefined)
    return {
      kind: 'source',
      evidence: facts.checkout,
      update: ['jj git fetch && jj rebase -d "trunk()"   # or: git pull --ff-only', 'pnpm install'],
      builds: true,
      // Fetching a checkout rewrites the user's history: that stays with the user.
      run: null,
    }
  return { kind: 'unknown', evidence: script || facts.execPath, update: [], builds: false, run: null }
}

/** `-1`, `0` or `1`: numeric `major.minor.patch` order; a pre-release or build suffix is ignored. */
export const compareVersions = (left: string, right: string) => {
  const parts = (value: string) => (value.split(/[-+]/u)[0] ?? '').split('.').map(part => Number.parseInt(part, 10) || 0)
  const [a, b] = [parts(left), parts(right)]
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) return Math.sign(difference)
  }
  return 0
}
