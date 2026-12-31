# Windows

Windows is not a machine `notre` runs on: it is one it reaches through WSL, with the OpenSSH server so this machine can also
be driven from a Mac or another machine on the same network. One short line does that setup, in an elevated PowerShell:

<!-- doc-skip: needs Windows, WSL and an elevated PowerShell, run on the target machine -->

```powershell
irm https://pub-03b1bc87d4bf4953be2823797a4755e0.r2.dev/cli/windows.ps1 | iex
```

Nothing of that line has to be typed beyond pasting it once: no long command, no key to paste. The script is
`deploy/install/windows.ps1`; the release bucket serves it as `cli/windows.ps1` beside `cli/install.sh`, and a checkout
runs the same file without waiting for a release: `pwsh -File deploy/install/windows.ps1`.

## What it does, in order

1. Checks Windows 10 build 19041 or newer, the first build WSL 2 runs on, and asks for an elevated PowerShell: the
   Windows features, the OpenSSH capability, the port 22 rule and `%ProgramData%` are administrator-only.
2. Turns the two WSL features on (`Microsoft-Windows-Subsystem-Linux`, `VirtualMachinePlatform`) with `dism`, and stops
   there with one instruction: restart, then run the same line again. That is the one reboot.
3. Updates WSL, installs the `Ubuntu` distro without launching it, and sets version 2 as the default.
4. Installs the OpenSSH server capability, starts `sshd` at boot, and adds one inbound rule for TCP 22.
5. Writes the authorised key into `%ProgramData%\ssh\administrators_authorized_keys`, readable by Administrators and
   SYSTEM only — the permissions `sshd` insists on before it reads that file.
6. Inside WSL, runs the same `curl … | sh` installer a Mac or a Linux box uses, so `notre` lands in `~/.local/bin` there.

Re-running the line is the repair path: every step whose result is already there is skipped and says so.

## The key

`-Key` takes either form, and neither one is printed back:

1. The public key itself: `-Key 'ssh-ed25519 AAAA… you@laptop'`, the line `cat ~/.ssh/id_ed25519.pub` prints on the
   machine that will connect.
2. A short code, when the key was published for one: `-Key k7m2qd` resolves
   `https://pub-03b1bc87d4bf4953be2823797a4755e0.r2.dev/windows/keys/k7m2qd.pub`. Without a published key the step says
   so and the machine keeps password logins only, which is also what `-NoSshd` chooses outright.

A machine that only needs WSL, or only the SSH server, says so: `-NoSshd` or `-NoNotrecode`.

## Read the plan first

`-DryRun` prints all twelve steps with the exact command behind each one and changes nothing, on any machine:

<!-- doc-skip: prints the plan the script would follow; needs the script, not Windows -->

```powershell
$s = irm https://pub-03b1bc87d4bf4953be2823797a4755e0.r2.dev/cli/windows.ps1
& ([scriptblock]::Create($s)) -DryRun
```

```
step 1/12 windows-build: Windows 10 build 19041 or newer, because WSL 2 refuses to start on anything older
step 3/12 wsl-feature: dism /online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux /all /norestart
step 6/12 distro: wsl --install -d Ubuntu --no-launch --web-download, then wsl --set-default-version 2
step 11/12 notrecode: inside WSL: wsl -d Ubuntu -- sh -lc 'curl -fsSL …/cli/install.sh | NOTRE_NO_SETUP=1 sh', then …
```

## After the setup

1. `wsl -d Ubuntu -- ~/.local/bin/notre setup --web` opens the web UI's setup page, served from inside WSL; `notre` runs there, not on
   Windows.
2. From the other machine: `ssh <windows user>@<this machine>`, then `wsl` to reach the same Linux home.
3. `NOTRECODE_RELEASE_BASE_URL` points the script and the installer it runs at another release, for a mirror or a test
   bucket.
