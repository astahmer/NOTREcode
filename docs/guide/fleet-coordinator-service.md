# The fleet coordinator as a user service

A fleet is two kinds of machine, and each runs one long-lived process:

| Host                             | Process                                | Keeps                                                         |
| -------------------------------- | -------------------------------------- | ------------------------------------------------------------- |
| the coordinator (cachyos)        | `notre serve` on the installation home | the queue, the runs, the rejoin tokens it handed out          |
| every worker (cachyos, m1-perso) | `notre worker join <url> --id <id>`    | its blob cache, its snapshots, the credential it rejoins with |

Both outlive the terminal that started them, so both belong to the service manager, as **two separate units with two
separate homes** — never one unit that starts both, and never one home shared by two units.

`notre serve` only hosts a coordinator when the installation asks for it (in its `config.json`; `notre config set
fleet.listen …` writes the same place):

```json
{ "plugins": { "builtin": { "fleet": { "enabled": true, "config": { "listen": { "host": "127.0.0.1", "port": 7341 } } } } } }
```

Pin `fleet.listen.port`. An ephemeral coordinator port moves on every restart while the worker keeps dialling the address
it was given, so the worker silently stays out of the fleet; the port is part of the contract between the two units.

## What must survive a restart

Two files are why a restart costs nothing:

- `<coordinator home>/data/fleet/rejoin-tokens.json` — the hashes of the rejoin tokens the coordinator handed out, so a
  worker that comes back with its credential is admitted by the coordinator that replaced the previous one.
- `<worker home>/workers/<id>/join-credential.json` — the credential itself, mode 0600, bound to that coordinator's
  origin and that worker id (owner-only: a record another account can read is refused).

So the home a unit names is the machine's memory of the fleet. A unit whose home is a temporary directory, or a fresh
home per start, loses the join on every restart and needs `notre fleet enroll` again — that is the failure the test at the
end of this page reproduces on purpose.

A **drain** is the exception, and the reason a supervisor must not restart everything:
`notre fleet drain <id> --confirm` waits for what the worker holds, disconnects it, revokes its token and drops the
credential. The worker then exits **0** with the command that brings it back (`notre fleet enroll`, then `notre worker join`).
Restarting on a clean exit would undo a decision a person made, so both units below restart on **failure only**:
`Restart=on-failure` on systemd, `KeepAlive`/`SuccessfulExit` false on launchd.

## Name the units yourself

`notre serve install` writes one fixed name, `notrecode-serve.service` on Linux, because it installs _the_
server of _this_ home. A fleet host names its units for the machine and the role instead, so two installations cannot
fight over one name and a worker is never confused with a coordinator:

| Role        | Unit                               | launchd label                    |
| ----------- | ---------------------------------- | -------------------------------- |
| coordinator | `notrecode-serve-cachyos.service`  | `com.notrecode.serve.m1persona`  |
| worker      | `notrecode-worker-cachyos.service` | `com.notrecode.worker.m1persona` |

On Linux, get the content from the generator rather than by hand, then keep the name you chose. On a Mac the command
installs a guard, not a service, so write the agent below yourself:

```bash
notre serve install --dir ~/fleet/units --project /srv/notrecode/project
# writes ~/fleet/units/notrecode-serve.service; rename and edit it into place
mv ~/fleet/units/notrecode-serve.service ~/.config/systemd/user/notrecode-serve-cachyos.service
```

`--dir` writes the file and never touches `systemctl`; `--now` is what enables and starts it. Never install a
second default `notrecode-serve` unit: the first one wins the name, and the second home's unit is silently not what runs.

## cachyos: Nix-managed user units

On an Arch-derived host whose user services come from Nix (home-manager's `systemd.user.services`), declare one unit per
role with the settings `notre serve install` would write, and keep the generated file as the reference for their values.

Coordinator, `notrecode-serve-cachyos`:

```ini
[Unit]
Description=notrecode coordinator (notre serve on 127.0.0.1:7340)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/srv/notrecode/project
Environment=NO_COLOR=1
Environment=NOTRECODE_HOME=/srv/notrecode/home
Environment=NOTRECODE_PROJECT=/srv/notrecode/project
ExecStart=/opt/notrecode/1.4.0/bin/notre serve --host 127.0.0.1 --port 7340 --profile fleet
Restart=on-failure
RestartSec=5
StartLimitIntervalSec=300
StartLimitBurst=5
# A restart must not kill the detached process supervisor, or the dev servers it runs: they live in this unit's cgroup,
# and the default KillMode=control-group signals every one of them.
KillMode=process

[Install]
WantedBy=default.target
```

Worker, `notrecode-worker-cachyos`:

```ini
[Unit]
Description=notrecode worker (cachyos)
After=network-online.target
# The coordinator restarts more often than the worker; do not race it on boot.
After=notrecode-serve-cachyos.service

[Service]
Type=simple
WorkingDirectory=/srv/notrecode/project
Environment=NO_COLOR=1
Environment=NOTRECODE_HOME=/srv/notrecode-worker/home
Environment=NOTRECODE_PROJECT=/srv/notrecode/project
ExecStart=/opt/notrecode/1.4.0/bin/notre worker join ws://100.64.0.2:7341 --id cachyos --slots 1
Restart=on-failure
RestartSec=10
StartLimitIntervalSec=600
StartLimitBurst=5

[Install]
WantedBy=default.target
```

- **Linger**, or the unit stops at logout and never starts at boot: `sudo loginctl enable-linger $USER`, then
  `loginctl show-user $USER -p Linger` answers `Linger=yes`. `notre serve install` prints this command for you.
- **Start limit**: without one, a coordinator that cannot start (a bad profile, a taken port) restarts forever and hides
  the error. `StartLimitBurst`/`StartLimitIntervalSec` above leave it failed and named, and
  `systemctl --user status <unit>` says why.
- **Ports before a second coordinator**: separate homes do **not** isolate TCP ports, so before starting another
  coordinator on the same machine, check that both of its `host:port` pairs are unused — the HTTP listener and the
  worker listener, not just the one in `ExecStart`. On Linux: `ss -ltn`. If either pair is already in use, stop the setup
  there and leave the running service alone: the second home would collide on the socket, not start a second fleet.
- **The worker's first join needs an enrollment token** a person mints on the coordinator: `notre fleet enroll
  --worker-id cachyos` prints the url and a token valid for ten minutes (`fleet.enroll`'s `ttlMs` changes it). Put it in
  an environment file the unit reads (`EnvironmentFile=%h/.config/notrecode/worker.env`, mode 0600,
  `NOTRECODE_ENROLLMENT_TOKEN=…`), never on the command line (`ps` shows it) and never by copying a CLI token file
  around. After the first join the credential in the worker home is the only thing it needs, so the enrollment token can
  be removed from the file — a persisted join is the point of the persistent home.
- **Output** goes to the journal: `journalctl --user -u notrecode-serve-cachyos.service -n 50 --no-pager`. The coordinator
  prints the address it bound as its second line; that line is what the enrollment URL must match.

## m1-perso: a launchd user agent at login

macOS has no linger. A user agent starts when the user logs in and stops when they log out, so the account that owns the
fleet has to stay logged in (a session kept by a graphical or SSH login), and the agent is bootstrapped once:

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.notrecode.serve.m1persona.plist
launchctl print gui/$(id -u)/com.notrecode.serve.m1persona
```

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.notrecode.serve.m1persona</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/notrecode/1.4.0/bin/notre</string>
    <string>serve</string>
    <string>--host</string>
    <string>127.0.0.1</string>
    <string>--port</string>
    <string>7340</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>NO_COLOR</key>
    <string>1</string>
    <key>NOTRECODE_HOME</key>
    <string>/Users/fleet/notrecode</string>
    <key>NOTRECODE_PROJECT</key>
    <string>/Users/fleet/projects/notrecode</string>
  </dict>
  <key>WorkingDirectory</key>
  <string>/Users/fleet/projects/notrecode</string>
  <key>RunAtLoad</key>
  <true/>
  <!-- Unsuccessful exits restart; a clean exit is a drain, and stays stopped. -->
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>/Users/fleet/notrecode/logs/serve.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/fleet/notrecode/logs/serve.log</string>
  <key>ThrottleInterval</key>
  <integer>10</integer>
</dict>
</plist>
```

`ThrottleInterval` is launchd's restart delay, the `RestartSec` of the pair. launchd cannot take over a server's successor,
so stop and start this agent to update it. Do not restart a cleanly drained worker — `KeepAlive`/`SuccessfulExit` false is exactly that
rule, and a `launchctl kickstart -k` on a drained agent fights the person who drained it.

## Secrets stay references

- Server tokens and provider credentials are `secret:ALIAS` in the configuration; they resolve server-side from the
  installation's secret store. A unit file therefore holds no token, only the home and the project.
- The one credential a unit may carry is the worker's **enrollment** token, in an `EnvironmentFile` (systemd) or the
  plist's `EnvironmentVariables` with the file mode 0600 (launchd), and only until the first join.
- Never source a CLI's own token file from a unit, and never copy `auth.json` between machines: a worker holds its own
  grant.

## Profile, project and address

- `--profile fleet` in the coordinator's `ExecStart` names the profile that turns on what the fleet needs (`fleet.enabled`,
  the integration queue, the agent accounts). A profile nothing declares fails the boot, which is why the generator
  refuses an unknown `--profile` instead of writing it.
- `--project` is the directory the server treats as its project. Pass it in the unit: the default is the installation
  home, and a home directory is a poor project (it reads every `~/.notrecode` below it).
- `--host` is the address the coordinator binds. `127.0.0.1` keeps it on the machine; a tailnet address is what a worker
  on another host dials. A bind that is neither loopback nor a tailnet refuses to mint the owner token, and then nothing
  else can reach it either.

## Pinning, promotion and rollback

Both units exec an **exact released binary path** — `/opt/notrecode/1.4.0/bin/notre` in the units above, spelled as the
path your release actually lands at — never `latest`, never a checkout that
moves underfoot. The coordinator and its workers run the **same pin**: a worker speaks the coordinator's wire version, and
a mixed pair is the one combination nobody has tested.

- Promote: install the new release beside the old one (`/opt/notrecode/<version>/`), point both units' `ExecStart` at it,
  `systemctl --user daemon-reload`, then restart the coordinator, then the workers. Draining a worker before you restart
  it keeps its held work `0 still running`, and a worker that was drained needs `notre fleet enroll` + `notre worker join`
  again — so prefer a plain restart (`systemctl --user restart`) and keep draining for taking a machine out.
- Roll back: point `ExecStart` back at the previous version and restart the same way. The home, the queue and the rejoin
  tokens are untouched by either direction, which is what makes the rollback one edit and one restart.
- Record the pin next to the units (the version directory plus the commit the release was cut from), so a machine read
  months later says which pair it runs.

## What proves it

`apps/cli/test/fleet-coordinator-restart.system.test.ts` runs the lane on disposable homes and ports with supervised,
scoped child processes — never an existing unit:

1. a queue row submitted through `notre integrations enqueue` is one row with **one attempt**; the coordinator is stopped
   (SIGTERM, exit 0) and started again on the same home and the same two ports, and the row is that same row with that
   same attempt, while the worker reclaims its lease from the credential it kept (no new enrollment);
2. a worker killed by a signal comes back with that credential, and a worker **drained** exits 0, spends the credential
   and stays out: a relaunch finds nothing to join with and is refused with the command that mints a new token.

Before promoting a live host, prove the same two claims through the real service manager on a spare user account
(`systemctl --user restart` / `launchctl kickstart`), so the units themselves — not just the processes — are covered.
