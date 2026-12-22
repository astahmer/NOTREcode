# @notrecode/toolchain

The developer tools a host is held to (node, pnpm, git, jj), and how to raise one that is missing or too old.

| Operation                | What it answers                                                                                                            |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `toolchain.requirements` | the floors this host is held to, after the ones the project's `package.json` raises (`engines.node`, `packageManager`)     |
| `toolchain.plan`         | each tool's version here, the package managers this host has, and the argv each would run for a tool that is old or absent |
| `toolchain.upgrade`      | one tool raised through one manager: a preview without `--apply`, a person only, never a shell or sudo                     |

`Toolchain.requirements` (`src/toolchain.ts`) is the one manifest: `notre doctor`'s `tools` check reads it, and
`tooling/toolchain-pin` holds CI's jj pin to its floor. `src/fix.ts` holds the recipes per manager.

## Which manager raises a tool

An upgrade goes through the manager that installed the tool `PATH` runs, because another manager's install adds a
second copy that may stand behind the old one. `src/installer.ts` reads it from the executable's real path (a nix
store or nix profile link, Homebrew's `Cellar`, an fnm or volta install, a corepack shim, `~/.cargo/bin`), then, for a
file in the system tree, from the owner query of the system manager the host has (`dpkg -S`, `pacman -Qo`,
`rpm -qf`). Only when nothing claims it does the fixed order decide (nix, brew, corepack, fnm, volta, cargo, apt-get,
dnf, pacman, winget; the first that needs no root). Every plan names the chosen manager and why, and
`toolchain.upgrade` says the same next to the step it would run; `--manager` overrides it.

The `toolchain` built-in owns these operations; it hands the plugin the project directory and the
`toolchain.toolchainUpgrade` setting (off by default: `toolchain.upgrade` only previews until a person turns it on).
The `doctor` built-in's `tools` check reads `Toolchain` from this package without loading it.
