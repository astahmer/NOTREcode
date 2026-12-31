# approved-command

A small Linux root helper that restarts one of a short list of systemd units
after you approve the exact command on your own device. It saves typing the
root password over SSH and shows the exact command, unit and arguments before
anything runs. It checks every file the unit names before starting it and
refuses anything it cannot verify.

Only list units whose restart you are happy to approve.

## Files and modes

Everything lives under `/etc/notrecode-approved-command` (0700, root), the
socket at `/run/notrecode-approved-command.sock` (0600, owned by the asking
user from `SocketUser=`), and the program at
`/usr/local/libexec/notrecode-approved-command`.

The folder holds:

- `config.json`: `{"machine":"...","uid":1234,"units":["a.service"]}`
- `approver.pub`: the approver P-256 public key, PKIX DER base64
- `helper.key`: the 32-byte Ed25519 seed, mode 0600

`init --machine <name> --uid <n> --approver <file> --unit <x.service>...`
creates the folder when it does not exist yet (it refuses to overwrite),
creates the helper key, and prints:

```
machine-key: abcd ef01 ... (16 groups of four hex characters)
approver-key: 1234 5678 ... (16 groups of four hex characters)
machine-public-key: <standard base64 of the raw 32-byte Ed25519 public key>
```

Add the machine in the approval window using `machine-public-key`. The two
codes are the SHA-256 fingerprints to compare there: the helper fingerprint is
SHA-256 of the raw 32-byte Ed25519 public key; the approver fingerprint is
SHA-256 of the PKIX DER bytes. `--uid 0` is refused, and a config with uid 0
or null is refused when loaded.

`serve` must run as root, socket activated by systemd with `LISTEN_FDS=1` on
fd 3 as a Unix stream socket and `LISTEN_PID` set to its own pid. It refuses
to start unless the folder, every parent and every file are real (no
symlinks), owned by root and not writable by group or others, the folder is
0700 and the key is 0600.

`connect` is the ordinary-user client the approval panel uses: it never needs
root, takes no arguments, reads no file or environment variable, connects to
`/run/notrecode-approved-command.sock`, and copies stdin to the socket and
the socket to stdout unchanged. When stdin ends it closes only its writing
side and keeps reading; when the socket ends it exits 0 at once, also while
stdin is still open. If it cannot connect, it exits 1 with one line on stderr
saying the helper is not installed or not running on this machine, and gives
the next step: `systemctl status notrecode-approved-command.socket`.

`services` also needs no root and only reads. It prints one JSON line,
`{"v":1,"services":[{"unit":"a.service","ok":true},{"unit":"b.service","ok":false,"code":"...","message":"..."}]}`,
with every running service whose unit file is loaded, and whether the checks below accept it now. It
leaves out its own service and names `config.json` could not hold. An ordinary
user sees less than root, so a service whose files sit in a closed folder is
reported as `unit-unreadable` here although the helper could read them.

## The talk

One JSON line per message, at most 64 KiB, one request per connection.
Unknown fields or malformed JSON are refused.

1. asker: `{"v":1,"op":"request","kind":"systemctl-restart","unit":"a.service","reason":"..."}`.
   The peer uid from `SO_PEERCRED` must match `config.json`'s `uid`. `unit`
   must match `^[A-Za-z0-9][A-Za-z0-9@._-]{0,120}\.service$` and be listed
   in `config.json`. `reason` is at most 300 characters; it is shown to the
   asker and is never part of the signed bytes.
2. helper: `{"op":"pending","request":"<base64 of the exact signed bytes>",
   "helperSignature":"<base64 Ed25519 over \"notrecode-approved-command helper 1\\n\" + bytes>",
   "reason":"..."}`.
3. asker: `{"op":"approve","signature":"<base64 ASN.1 DER ECDSA P-256 over SHA-256(bytes)>"}`
   or `{"op":"refuse"}`.
4. helper: `{"op":"started"}`, then `{"op":"output","text":"..."}` messages,
   then `{"op":"exit","code":n}`; at any point it can send
   `{"op":"refused","code":"<short-kebab>","message":"<plain next step>"}`.

The pending request lives only in memory on that connection. One pending
request is allowed for the whole helper; another gets `busy`. After a refusal,
an expiry, a wrong signature or a dropped pending connection, requests within
30 seconds get `wait`. One signature try is allowed per request.

## Signed bytes

ASCII lines in this fixed order, each `name: value` ending in a newline:

```
notrecode-approved-command 1
machine: <machine>
machine-key: <hex SHA-256 of the helper Ed25519 public key>
run-as: root
folder: /
argument: /usr/bin/systemctl
argument: --no-ask-password
argument: --no-pager
argument: restart
argument: --
argument: <unit>
asked-by-uid: <uid>
number: <32 random bytes in hex>
seconds: 120
```

Time is Linux `CLOCK_BOOTTIME`, so a suspend counts toward expiry. A request
expires 120 seconds after it is made; expiry is checked after the signature
and again immediately before the start.

## Checks before starting

`/usr/bin/systemctl show <unit>` is asked only for the properties the
parser reads (`--property=...`), with the fixed environment
`PATH=/usr/bin:/bin`, `LANG=C`, `SYSTEMD_COLORS=0`, `SYSTEMD_PAGER=`, and a
10 second limit. An answer with any other property, a timeout, or an error is
refused. A unit is refused unless `LoadState=loaded`,
`NeedDaemonReload=no`, `FragmentPath` is present, and every property line
parses. A unit that sets `RootDirectory`, `RootImage`, `BindPaths`,
`BindReadOnlyPaths`, `MountImages`, `ExtensionImages` or
`ExtensionDirectories` is refused, because the path checked would not be the
path that runs.

The helper collects `FragmentPath`, `SourcePath`, `DropInPaths`,
`EnvironmentFiles`, every `Exec*` program path, and arguments. Absolute
arguments are checked even when they do not exist yet: the helper walks as
far as the path exists, checks every folder on the way, and records the
missing part so its later appearance is a change. Relative arguments (not
starting with `-`) are joined to `WorkingDirectory` (default `/`, one leading
`!` or `-` removed) and inspected when they exist; `~` or any unparseable
`WorkingDirectory` is refused. An absolute value after the first `=` in an
argument (such as `--config=/path` or `KEY=/path`) is checked too, and a
relative value after the first `=` is joined to `WorkingDirectory` and checked
when it exists. systemd prints each command on one line with its arguments
joined by spaces and without quotes. The helper reads that line as a whole,
with every field systemd writes, and splits the arguments twice: at each space,
and as a unit file would quote them. Both readings must pass, and a quote left
open is refused. For each path, and for
`/usr/bin/systemctl` itself, the helper walks every path component and
symlink target: each must belong to root and not be writable by group or
others. A folder writable by its group is allowed only with the sticky
bit and a root-owned next entry (the `/nix/store` case). Symlink loops or
more than 40 links are refused. Folder records compare path, device, inode,
owner, group and mode; file and link records compare those plus size, mode,
mtime and ctime. The check runs when asked and again right before starting,
and the two results must be identical.

A program written without its folder (`ExecStartPre=udevadm settle`) is looked
up in the folders systemd searches: `/usr/local/sbin`, `/usr/local/bin`,
`/usr/sbin`, `/usr/bin`, `/sbin` and `/bin`. Every one of these folders and
every match in them must pass the same rule, not only the first, and at least
one match must be an executable file. Folders without a match are recorded, so
a program that appears there before the start is a change. A unit that names a
program this way and sets `ExecSearchPath` is refused.

The start command must show the program that runs. A program started through
`env` needs its full path (`/usr/bin/env A=1 /usr/bin/tool`), with nothing
before it but `-i` or `--ignore-environment`, then one `-` or `--`, then
assignments. A value with spaces belongs in `Environment=`. A command with
systemd's `|` prefix, which runs the login shell of the service's user, is
refused, and so is one that sets `sh` as its first argument with `@`.

This check sees the unit file and the files its current `Exec*` lines name.
It does not see files a service opens by itself, text inside
`sh -c "..."`, the value of a variable in an argument (`$NAME`), or the
programs of other units that restart together with this one (`Requires=`,
`PartOf=`, `Wants=`). systemd prints arguments without quotes, so an argument
with a space cannot be split for certain and a path with a space may be
missed.

The start uses `os/exec` with no shell, working folder `/`, stdin null,
and exactly the environment above. Output and errors are combined, escaped
with `\xNN` for control and non-ASCII bytes (decoded text only), at most
64 KiB is passed on, then a line says it was cut. At most 32 output messages
wait for a slow reader at once; further text is dropped, and one last
`output` line before `exit` says some output was left out. If the command is
still running after 10 minutes, the helper stops it, sends an `output` line
saying it was still running after 10 minutes and its result is not known,
logs a `start-timeout` event, and closes the connection without an `exit`
line. A dropped connection after the start does not stop the command. Stderr
of the helper gets one JSON log line per event (asked, refused with code,
started, start-timeout, exit code), never output or reason text.

## Build and test

Standard library only; Go 1.24+.

```sh
go vet ./...
go test -race ./...
go test -fuzz=FuzzParseRequestLine -fuzztime=10s
```

The tests use a temporary root, so run them as root in a throwaway container;
they never touch the real `/etc`.

`test/container-proof.sh` is for throwaway machines only. It builds a
throwaway image, runs systemd as PID 1 in a privileged container with no host
path mounted, installs the real socket and service units, and drives every
case through `connect` as the demo user. It proves a good approval restarts a
demo service, a `connect` whose stdin ends while the helper waits ends that
request as `dropped`, a wrong signature does not restart it, a unit whose
program is owned by an ordinary user, a unit running `/bin/bash /tmp/<script>`
and a unit with a relative script in a folder that user owns are all refused
as `untrusted-path` with the demo's pid unchanged, and removing the files
leaves nothing of the helper behind.

## Thanks

The request rules (deny-by-default parsing, canonical bytes for approval) are
adapted from remote-sudo-approve by KMayne (MIT), and the approval panel idea
from Vouch by hev (MIT or Apache-2.0).
