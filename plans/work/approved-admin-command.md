---
work: plan
id: aac7pgna
workstream: rcjhw814
short: Approvedadmin
audience: internal
---

# One administrator command, approved by fingerprint (2026-12-28)

The owner (2026-12-28, ask z9ga7n7p): "would love to have somth like this so i dont have to type the pw to remote stuff", then
"Build it now." An agent asks for one administrator command on a named machine, the owner sees the machine and the exact
command and confirms with a fingerprint, and it runs once. It saves typing the password and shows exactly what will run.

## Decisions

| #   | Decision                                                                                                                                                                                                                        | Status                             |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| A1  | A small root helper on each machine and an approval window on the Mac. `sudo`, PAM and the password stay as they are and keep working.                                                                                          | DECIDED (owner, 2026-12-28)        |
| A2  | The helper writes the request itself: machine, every argument, a one-use number, 120 s. The signature covers exactly those bytes, and the helper compares them with its own copy.                                               | DECIDED (owner, 2026-12-28)        |
| A3  | Only listed kinds of command. The first is `systemctl restart <listed service>`. No list of refused programs.                                                                                                                   | DECIDED (council, 2026-12-28)      |
| A4  | A service whose unit or program somebody other than root can change is refused, checked when asked and again just before it runs.                                                                                               | DECIDED (council, 2026-12-28)      |
| A5  | The helper is written in Go with its standard library alone: P-256 checks, Unix sockets and one static program for Linux and macOS, with no other dependency in a program that runs as root.                                    | DECIDED (orchestrator, 2026-12-28) |
| A6  | Off by default. One installer the owner runs per machine; removal leaves nothing behind.                                                                                                                                        | DECIDED (owner, 2026-12-28)        |
| A7  | A phone may see and refuse a request, not approve it.                                                                                                                                                                          | DECIDED (owner, 2026-12-28)        |

## From the Fleet page (2026-12-28)

The owner: "that is a lot of steps. cant you just do it for me? should we be able to do that through the UI? fleet panel or
somth. if i rly need to do these commands then prepare it fully for me no placeholder pls".

An opened Linux machine in Fleet gets one section, "Restart services with Touch ID":

1. The person presses "Set up". The server builds what is missing, copies the helper to a private folder on the machine and lists
   the services that qualify. The others stay folded away, each with its reason.
2. The person ticks services and copies one command for a terminal, the only step that asks for the administrator password.
3. While the section is open the page looks for the installation. It then compares both codes, pins the machine and says "Ready".
4. "Test with one restart" restarts a harmless service, and the Mac asks for the fingerprint.
5. "Remove" and "Change services" stay in the same section, each with its one ready command. The page sees when it has run.

| #   | Decision                                                                                                                                                                                                             | Status   |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| A8  | The section is a slot item of this plugin in a new Fleet slot on an opened machine. Fleet knows nothing about it and works without it.                                                                               | DECIDED  |
| A9  | The plugin is loaded by default so its button can show; the feature stays off until a person sets up a machine. Until then agents are not offered the restart.                                                       | DECIDED  |
| A10 | The helper program itself lists the services that qualify, run as the ordinary user, so the list and the refusal are one set of rules.                                                                              | DECIDED  |
| A11 | The installer also writes the public codes and the service list to one file that root owns and everyone can read. The page reads it over ssh, as the terminal showed it before; removal deletes it.                  | DECIDED  |
| A12 | The page finishes only a setup a person started there in the last 30 minutes, and never replaces a pinned key by itself. A code that differs stops with the removal command.                                         | DECIDED  |
| A13 | A start command named without its folder (`udevadm`) is looked up in systemd's fixed program folders. Every folder and every match must belong to root, and the result is checked again before the restart.         | DECIDED  |
| A14 | The Mac and helper sources ship beside the bundle, with a test on the built bundle.                                                                                                                                  | DECIDED  |

Decided by the orchestrator on 2026-12-28; the owner may veto. With it:

- Both codes stay readable in a fold of the section, and a difference stops with a plain message.
- Loaded by default means nothing happens before "Set up": no key, no ssh connection, no window built, no measurable start cost,
  no restart offered to agents. One test for each.
- `plasmalogin` is listed unticked with the warning "closes the open desktop session". Services whose restart helps nobody
  (`dbus-broker`, `systemd-logind` and the like) are left out.

Taken from others: the request rules of [remote-sudo-approve](https://github.com/KMayne/remote-sudo-approve) (MIT) and the
review panel beside the fingerprint prompt of [Vouch](https://github.com/hev/vouch) (MIT or Apache-2.0). Rejected: keeping the
password and typing it for the person, a PAM module (signs no command), a sudo plugin (needs a rule without a password).

## Slices

- [x] Measured on the owner's Mac (macOS 27.2.1, 2026-12-28): the fingerprint prompt showed all 431 characters it was given, and macOS keeps a locked keychain key only for apps with an Apple profile (error -34018), so the key is a file only that Mac's security chip can use ^aacprbe2
- [x] The Linux helper with its tests, proven in a throwaway container with a test key ^aachepr3 — proof: helper Go tests, install container proof `PROOF: every step held`, plugin unit `5 files, 62 tests` (`349f2087a049105c`) and typecheck (`8ba7cdb390e68fe7`)
- [x] The approval window on the Mac, with pictures ^aacwnd4w — proof: Swift tests on another Mac `passed: 109 failed: 0` and `main.swift` typecheck ok; plugin unit `5 files, 62 tests` (`349f2087a049105c`) and typecheck (`8ba7cdb390e68fe7`)
- [x] The operation that asks, off by default, on every channel, with the installer and the removal ^aacpgn5p — proof: plugin unit `5 files, 62 tests` (`349f2087a049105c`), typecheck (`8ba7cdb390e68fe7`), install container proof `PROOF: every step held`, CLI recordings `status.txt` and `remove.txt`
- [x] The installed app carries the Mac and helper sources (A14) ^aacbnd3s — proof: plugin unit `3 files, 54 tests` (`d1f18a5dbe37a703`), the built app resolves them on a scratch home (`8147042d6c4df9d5`, red before in `cb6ecfe67a9bf43a`)
- [x] The helper finds programs named without a folder and lists the services that qualify (A10, A11, A13) ^aachq5r7 — proof: helper Go tests with `-race`, helper container proof (`bare-name` restarted, services listed as an ordinary user), install container proof `PROOF: every step held`
- [ ] The section in Fleet with set up, test, change and remove, on desktop and phone (A8, A9, A12). The Fleet page redesign it waited for landed on 2026-12-28 (`e7cb630b0896`, an opened machine reads as one page), so nothing in the code holds it any more; it needs a Mac to build and prove, because Set up builds the approval window and makes the key there and Test asks for the fingerprint, and the drain hosts are Linux. Starts in a thread on the owner's Mac, or with the owner's first setup (^aacwnr6s), which this section is the easy way into ^aacfp8t2
- [x] The operations are named in camelCase like every other plugin's; proof: the conformance check of operation ids and this plugin's tests ^aacrn5m8
- [ ] `prepare` decides whether the approval window is out of date by a content sum of its sources kept beside the window, not by file times: an update during the build can leave a window of the older sources that counts as current; until then the setup script always has it built again. Waits for the owner's setup on the first machine (^aacwnr6s), because that script relies on the file times ^aacws7m4
- [x] Removing everything from a second installation on the same Mac never deletes the person's key: only the installation that made the key removes it, another one names that installation and changes nothing. Asked for by the lead after the key folder fix (2026-12-28); until it is live nobody runs `remove --everything` on that Mac. Proof: the tests "two installations, one home" and "a key nobody recorded stays" in `plugins/approved-command/test/approved-command.test.ts`, red before and green after ^aacrm8k2
- [ ] The owner's steps on the first machine: name the services, install, one touch, compare the code, one test restart ^aacwnr6s
- [ ] A unit test for a program started through `env` that reaches the code reading `env`'s arguments; today its stand-in always prints the path of `env` itself; waits for the first setup, starts with the next change to `native/unit.go` ^aacen7w4
- [ ] A test that holds how the start command's arguments are split when a file name matches a pattern in them: it needs a working directory of another user; waits for the first setup, starts with the next change to `native/unit.go` ^aacsp3k6
- [ ] The installer's undo goes on when the terminal is already gone, and a second signal does not end it, with a step in the container proof; waits for the first setup, starts with the next change to `install/install.sh` ^aacvn8d5
- [ ] Later: installing a file with its difference shown, package installs, the macOS helper, agents under their own system user ^aac2atr7
