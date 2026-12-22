# @notrecode/doctor

`installation.doctor` (`notre doctor`): one health check per part of the installation (home, database, config,
plugins, trust, last known good build, AI accounts, background failures, database size, queries, developer tools,
network, CLI aliases), each warning with the step that fixes it. Its `tools` check reads the `@notrecode/toolchain`
library directly, so the doctor still reports when the separate `toolchain` built-in is off.
