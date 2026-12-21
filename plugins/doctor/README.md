# @notrecode/doctor

`installation.doctor` (`notre doctor`): one health check per part of the installation (home, database, config,
plugins, trust, last known good build, AI accounts, background failures, database size, queries, developer tools,
network, CLI aliases), each warning with the step that fixes it. The entry also loads `@notrecode/toolchain`'s
`toolchain.*` operations behind the `tools` check; `toolchainUpgrade` lets `notre toolchain upgrade --apply` run the
step it previews.
