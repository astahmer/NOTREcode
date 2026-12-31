---
readme: plugins/toolchain/README.md
recordings: apps/cli/artifacts/toolchain-requirements.txt, apps/cli/artifacts/toolchain-plan.txt, apps/cli/artifacts/toolchain-upgrade.txt
---

Check the developer tools this machine is held to (node, pnpm, git, jj) against their floors, read the floors a project's `package.json` raises, and preview or run the package manager step that raises one. On by default.

## Use cases

1. **A tool is missing or too old**: `notre toolchain plan` names the tool, the version here and the argv each package manager on this machine would run to raise it.
2. **Raise a tool on this machine**: `notre toolchain upgrade git` previews the chosen step; `--apply` runs it once updates are turned on, never with sudo and never through a shell.
3. **Know what the build expects**: `notre toolchain requirements` lists every floor and the `engines.node` or `packageManager` field that raised it.

## Key settings

1. `toolchain.toolchainUpgrade`: let `notre toolchain upgrade <tool> --apply` run the package manager step it previews. Default `false`.
