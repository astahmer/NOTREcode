import type { VersionRow } from './version-contract.ts'

/**
 * The harness surface a view reads: the inventory rows and their providers (`version-contract.ts`) beside the update
 * plan and its operations (`version-update-contract.ts`), and the maintenance consent, receipts and fleet operations
 * (`maintenance-contract.ts`). One entry, so Settings › Agent CLIs imports the operations it calls and no notification,
 * kernel service or registry code.
 *
 * It also holds the one table the plan and a view share: how a machine holds a CLI (its install kind), and the step
 * that kind's own installer runs. Pure data and pure functions, so both sides read the same words.
 */
export * from './version-contract.ts'
export * from './version-update-contract.ts'
export * from './maintenance-contract.ts'

/**
 * How a machine holds one harness CLI, from the evidence the inventory already earned. `brew-cellar` and `brew-cask`
 * are two different upgrades, and a Nix store path is a user profile only when a profile directory resolves to it:
 * anything else in the store belongs to a configuration notrecode does not rebuild.
 */
type HarnessInstallKind = 'npm' | 'brew-cellar' | 'brew-cask' | 'nix-profile' | 'nix-system' | 'binary' | 'manual'

/** The words after an installer's own command: one argv element each, so no shell sees a formula or a package name. */
interface DrivenInstall {
  readonly installer: 'brew' | 'nix'
  readonly args: ReadonlyArray<string>
  /** Where the update comes from, for the row a person reads. */
  readonly channel: string
  /** What running it changes on this machine. */
  readonly effects: string
  /** How to go back, or that this installer keeps no previous version. */
  readonly rollback: string
  /** The physical install the step changes: one lock per profile or formula, so two CLIs never upgrade it at once. */
  readonly lockKey: string | null
}

/** What an update does for one install kind: the step notrecode runs, or the step a person runs instead. */
interface InstallStep {
  readonly kind: HarnessInstallKind
  /** Present when this installation's own driver runs the step; absent when a person must. */
  readonly driven?: DrivenInstall | undefined
  /** One actionable sentence: the exact command, or why notrecode does not run it and what to do instead. */
  readonly hint: string
}

const posix = (path: string) => path.replaceAll('\\', '/')

/**
 * The Nix profiles a person's own `nix profile install` writes into: `~/.nix-profile`, the XDG profile and the
 * per-user profile. A store path reached any other way was put there by a configuration, which is not this machine's
 * to upgrade entry by entry.
 */
const nixProfile = /(?:^|\/)(?:\.nix-profile|\.local\/state\/nix\/profile|\/nix\/var\/nix\/profiles\/[^/]+\/profile)\/bin\//u

/** A Homebrew install's own root and formula, from the Cellar or Caskroom path the executable resolves through. */
const homebrewOf = (realPath: string | undefined) => {
  const found = /^(.*?\/(?:Cellar|Caskroom)\/([^/]+))\/[^/]+\//u.exec(posix(realPath ?? ''))
  const root = found?.[1]
  const formula = found?.[2]
  return root === undefined || formula === undefined ? undefined : { root, formula }
}

/**
 * The package a Nix store entry installs, from `<hash>-<name>-<version>`: Nix appends the version to the name, and
 * `nix profile upgrade` is given the name. `undefined` when the path is not a store entry at all.
 */
const nixStorePackage = (realPath: string | undefined) => {
  const name = /^\/nix\/store\/[a-z0-9]{32}-([^/]+)\//u.exec(posix(realPath ?? ''))?.[1]
  return name === undefined ? undefined : name.replace(/-[0-9][0-9A-Za-z.!+_-]*$/u, '')
}

/**
 * What installs a configuration-owned store package in the Nix flake that configures this machine: a pinned
 * `packages/<pname>/default.nix`, an input a module takes the package from (nixpkgs included), or nothing the files
 * name. Read by `nix-flake-owner.ts`; the hint below words it.
 */
export type NixFlakeOwner =
  | { readonly kind: 'pin'; readonly flake: string; readonly file: string; readonly version: string | null }
  | { readonly kind: 'input'; readonly flake: string; readonly input: string; readonly file: string }
  | { readonly kind: 'unproven'; readonly flake: string }

/** The rebuild a person runs after changing the configuration: the public commands, never one owner's own alias. */
const rebuild = '(`home-manager switch`, `nixos-rebuild switch` or `darwin-rebuild switch`)'

const nixSystemHint = (pkg: string | undefined, owner: NixFlakeOwner | undefined) => {
  const subject = pkg === undefined ? 'the package that installs it' : `\`${pkg}\``
  switch (owner?.kind) {
    case 'pin':
      return `The flake that configures this machine pins ${subject} in ${owner.file}${owner.version === null ? '' : ` (version ${owner.version})`}: set the new version and its hashes there, rebuild this machine from ${owner.flake} ${rebuild}, then re-read.`
    case 'input':
      return `The ${owner.input} input of ${owner.flake} provides ${subject} (${owner.file}): run \`nix flake update ${owner.input} --flake ${owner.flake}\`${owner.input === 'nixpkgs' ? ', which moves every package that flake takes from nixpkgs,' : ''} then rebuild this machine from it ${rebuild}, then re-read.`
    case 'unproven':
      return `A Nix configuration owns this copy, but nothing in ${owner.flake} names ${pkg ?? 'its package'} (no packages/${pkg ?? '<name>'}/default.nix, no input package reference): find what installs it there, change it, rebuild ${rebuild}, then re-read.`
    default:
      // Never `nix profile`: this copy is not in a profile, so the profile command would rewrite nothing it owns.
      return `A Nix configuration owns this copy (\`/run/current-system\`, home-manager or nix-darwin), not a profile \`nix profile install\` wrote: change ${pkg === undefined ? 'the package that installs it' : `\`pkgs.${pkg}\``} in that configuration and rebuild it ${rebuild}, then re-read.`
  }
}

/** The profile directory a Nix install's launcher lives in: what `nix profile upgrade` rewrites a generation of. */
const nixProfileRoot = (resolvedPath: string | undefined) => {
  const found = /^(.*)\/bin\/[^/]+$/u.exec(posix(resolvedPath ?? ''))
  return found?.[1]
}

/** The install kind of one row: path evidence only, so a wrapper or a shim never becomes a driven upgrade. */
const installKindOf = (row: Pick<VersionRow, 'installOwner' | 'resolvedPath' | 'realPath'>): HarnessInstallKind => {
  switch (row.installOwner) {
    case 'brew':
      return /(?:^|\/)Caskroom\//u.test(posix(row.realPath ?? '')) ? 'brew-cask' : 'brew-cellar'
    case 'nix':
      return nixProfile.test(posix(row.resolvedPath ?? '')) ? 'nix-profile' : 'nix-system'
    case 'npm':
      return 'npm'
    case 'binary':
      return 'binary'
    case 'manual':
      return 'manual'
  }
}

/** The store package of a configuration-owned Nix copy: what the flake that configures this machine has to name. */
export const nixSystemPackageOf = (row: VersionRow) => (installKindOf(row) === 'nix-system' ? nixStorePackage(row.realPath) : undefined)

/**
 * The step one install kind's own installer runs, and the sentence a person reads about it. `undefined` for an npm
 * install: that step also needs the registry package a caller resolves, so it stays with the plan that has it.
 */
export const installStepOf = (
  row: VersionRow,
  options: { readonly releasePage?: string | undefined; readonly nixOwner?: NixFlakeOwner | undefined } = {},
): InstallStep | undefined => {
  const kind = installKindOf(row)
  switch (kind) {
    case 'brew-cellar':
    case 'brew-cask': {
      const cask = kind === 'brew-cask'
      const homebrew = homebrewOf(row.realPath)
      if (homebrew === undefined)
        return {
          kind,
          hint: `Homebrew owns this copy, but its path does not name the formula: run \`brew list --versions\` to name it, then \`brew upgrade${cask ? ' --cask' : ''} <formula>\`, then re-read.`,
        }
      const args = cask ? ['upgrade', '--cask', homebrew.formula] : ['upgrade', homebrew.formula]
      return {
        kind,
        driven: {
          installer: 'brew',
          args,
          channel: cask ? 'homebrew cask' : 'homebrew cellar',
          effects: `Runs Homebrew's own upgrade of the ${homebrew.formula} ${cask ? 'cask' : 'formula'}, which replaces every copy under ${homebrew.root} with what ${cask ? 'its cask' : 'the formula'} ships now.`,
          rollback: `Homebrew keeps no previous version: \`brew list --versions ${homebrew.formula}\` shows what is installed, and going back needs that version ${cask ? 'reinstalled from its cask' : 'pinned as a formula'}.`,
          lockKey: homebrew.root,
        },
        hint: `Runs \`brew ${args.join(' ')}\`, then re-reads ${row.executable} to prove the version changed.`,
      }
    }
    case 'nix-profile': {
      const pkg = nixStorePackage(row.realPath)
      const profile = nixProfileRoot(row.resolvedPath)
      if (pkg === undefined || profile === undefined)
        return {
          kind,
          hint: `A Nix profile owns this copy, but its store path does not name the package: run \`nix profile list\` to name the entry, then \`nix profile upgrade <name>\`, then re-read.`,
        }
      const args = ['profile', 'upgrade', pkg]
      return {
        kind,
        driven: {
          installer: 'nix',
          args,
          channel: 'nix profile',
          effects: `Runs Nix's own profile upgrade for the ${pkg} entry of ${profile}, which replaces it with what the flake or channel it was installed from pins now.`,
          rollback: `\`nix profile rollback\` returns the profile to its previous generation; \`nix profile list\` shows what is installed now.`,
          lockKey: profile,
        },
        hint: `Runs \`nix ${args.join(' ')}\`, then re-reads ${row.executable} to prove the version changed.`,
      }
    }
    case 'nix-system':
      return { kind, hint: nixSystemHint(nixStorePackage(row.realPath), options.nixOwner) }
    case 'binary':
      return {
        kind,
        hint: `This install lives in the CLI's standalone layout, which notrecode does not download: run that CLI's own installer again${options.releasePage === undefined ? ' (its step is in the `notre harness versions --json` owner evidence)' : `, whose release page is ${options.releasePage}`}, then re-read.`,
      }
    default:
      // npm and an install nobody proved: the plan owns the npm step, and an unproven install keeps its owner evidence.
      return undefined
  }
}
