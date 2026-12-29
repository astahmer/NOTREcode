# approved-command

An agent asks to restart one listed service on one of your machines. You see the machine, the exact command and the
agent's reason in a window on your Mac, touch the fingerprint sensor, and it runs once. It saves typing the administrator
password, and it shows you what will run before it runs.

The plugin only carries messages. It never decides, never signs, never holds a key, never asks for or mentions a
password, and never runs `sudo` itself. `sudo`, PAM and the password on that machine stay exactly as they are.

Off by default: nothing runs until you set a machine up.

## The parts

1. **The helper** (`native/`), a small Go program you install as root on the Linux machine. It holds the list of services
   that may be restarted, makes up the request, signs it with its own key and runs the command.
2. **The window** (`mac/`), a Swift program on your Mac that pins each machine's key, shows the request and asks for
   Touch ID. It holds the approver key, in the Secure Enclave, and it signs the approval after your touch.
3. **This plugin**, which carries the lines between them over `ssh` and shares nothing else. Its operations are the same
   on every channel: an agent tool, `notre approved-command …`, the MCP server and the palette.

`native/README.md` and `mac/README.md` describe each program on its own.

## The steps, in order

1. **Set the machine up from your Mac**: `notre approved-command prepare --machine box --ssh me@box --services nginx.service --services php.service`.
   It builds the window from its sources when they changed, makes the approver key when there is none, builds the Linux
   helper for that machine's processor, copies the helper, the two systemd files, the public key and the installer into a
   new private folder in your home there, and saves the machine in the settings. It answers one command and the approver
   code. If a copy fails, it removes the folder it made there and keeps the first error.
2. **Run that command on the machine as root.** It makes a new root-only folder, copies the files into it, checks each
   one against the SHA-256 sum written inside the command, and only then runs `install.sh` from that folder: the helper
   goes to `/usr/local/libexec/notrecode-approved-command` as `root:root` 0755, its `init` makes its own key and config
   from the service list, the two units go to `/etc/systemd/system/`, and the socket starts and is enabled. If
   `/usr/local/libexec` did not exist, it makes that folder and records it so removal and undo take it away again when it
   is empty. Any failure, including a signal, undoes everything it did. After a successful install the command removes
   the private folder from your home.
3. **Compare the two codes.** The installer prints `approver-key`; it must equal the code `prepare` printed (the window's
   key's fingerprint). The installer also prints `machine-key` and `machine-public-key`.
   The same three codes, the machine's name and its services stay readable for everyone in
   `/usr/local/libexec/notrecode-approved-command.public`, which holds no secret; removal deletes it.
4. **Add the machine to the window**: `notre approved-command add-machine --machine box --public-key <the
   machine-public-key line>`. The `code` it answers must equal the installer's `machine-key`. From now on the window
   checks every request claiming to be that machine against that key. To pin a new key under a name the window already
   has, remove the old pin first (`notre approved-command remove --machine box --yes` tells the window to forget it, and
   the window's own mode is `approve-command forget-machine box`).
5. **Ask**: an agent calls `approvedCommand.restart` (machine, service, reason) when its task needs the restart; the
   command is `notre approved-command restart --machine box --service nginx.service --reason "the deploy"`. You touch
   the fingerprint sensor, the command runs once, and the answer says what it printed and what it exited with.

`notre approved-command status` says which of those parts is still missing, and the one step that fixes it. It connects
to nothing unless you pass `--check`.

A phone may list a waiting request and refuse it (`approvedCommand.pending`, `approvedCommand.refuse`). Nothing can
approve but a fingerprint on the Mac.

## What it answers

`outcome` is `ran` (the command was asked to restart the service and ended), `refused` (nothing ran: you, the helper or a
dropped connection said no) or `unknown` (the connection went after the signature reached the helper, so the restart may
have run: look at the service before asking again). It never retries on its own. `output` keeps the last 64 KiB and says
when it dropped some.

## Removal

`notre approved-command remove --machine box` lists what it would take away and changes nothing; with `--yes` the
machine leaves the settings, the window forgets its pin (`approve-command forget-machine box`, when the window is
built), and the answer carries the one command that removes the helper there:

```sh
sudo /usr/local/libexec/notrecode-approved-command-remove
```

It stops and disables both units, then removes the unit files, `/etc/notrecode-approved-command`, the socket, the helper
and itself, and takes `/usr/local/libexec` away when the installer made it and it is empty. It works after a half-finished
install, counts a dangling link at any target as present, and a second run says there is nothing to remove.

`notre approved-command remove --everything --yes` also takes the window, its key and this plugin's folder off the Mac,
and forgets every machine. The key belongs to your home, so another installation on the same Mac sees it too: only the
installation that made it removes it, and any other one names that installation and changes nothing. `prepare` records
which one that is, in the file `installation` beside the key.

When the window program is missing but its known files (`key.blob`, `machines.json`, `lock`) are still there, it removes
those files and the folder if it is empty. When something could not be removed, the answer says `removed: false` with
the path. Neither script touches `sudo`, PAM, passwords, groups or any other file. The
installer refuses before writing when `/usr/local/libexec`, `/etc/systemd/system`, `/etc` or a parent is a link, not
owned by root, or writable by group or others, and names the folder to change.

## One request at a time

The helper takes one request at a time. Another one that arrives meanwhile gets `busy`, and after a refusal the helper
waits 30 seconds before it takes another. Any program of the same account can keep it busy that way; nothing runs
because of it.

## What the service check does not see

The helper checks the unit and the files its current `Exec*` lines name before running anything. A service whose
program, or a file named in its arguments, lies in a home folder is refused, because somebody other than root can
change it. The services that fit are those whose files belong to root.

It does not see files a service opens by itself, text inside `sh -c "..."`, or the programs of other units that restart
together with this one (`Requires=`, `PartOf=`, `Wants=`). Only list services whose restart you are happy to approve.

## Settings

1. `approved-command.machines`: the machines a request may name, each with the ssh name it is reached by (`me@box`, or a
   `Host` alias from `~/.ssh/config`). `prepare` saves one; `remove` takes it away.
2. The service list is not here: it lives in the helper on each machine, where it was installed.

Program paths are not settings. Nothing else is configurable.

## Thanks

The request rules (deny-by-default parsing, canonical bytes for approval) are adapted from
[remote-sudo-approve](https://github.com/KMayne/remote-sudo-approve) by Kian Mayne, and the review panel beside the
fingerprint prompt from [Vouch](https://github.com/hev/vouch) by the Oshioki contributors. remote-sudo-approve is MIT
licensed and Vouch is MIT or Apache-2.0, used here under MIT; their notices follow as the licenses ask.

```text
MIT License

Copyright (c) 2026 Kian Mayne

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

```text
MIT License

Copyright (c) 2026 Oshioki contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
