# @notrecode/doctor

`installation.doctor` (`notre doctor`): one health check per part of the installation (home, database, config,
plugins, trust, last known good build, AI accounts, background failures, database size, the server's priority, queries, developer tools,
network, CLI aliases), each warning with the step that fixes it. Its `tools` check reads the `@notrecode/toolchain`
library directly, so the doctor still reports when the separate `toolchain` built-in is off.

`installation.feedback` (`notre feedback`, `/feedback` in the TUI): writes a local JSON diagnostic bundle under
`<home>/feedback/` — the doctor report, runtime details and recent log tails (credential-shaped text redacted) — and
prints its path. It never uploads or sends anything by itself.
