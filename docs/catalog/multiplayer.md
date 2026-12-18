---
readme: plugins/multiplayer/README.md
screenshots: plugins/multiplayer/artifacts/desktop-00-chip.png, plugins/multiplayer/artifacts/desktop-01-exposure.png, plugins/multiplayer/artifacts/desktop-02-revoked.png, plugins/multiplayer/artifacts/phone-00-chip.png, plugins/multiplayer/artifacts/phone-01-exposure.png, plugins/multiplayer/artifacts/phone-02-signed-out.png
recordings: plugins/multiplayer/artifacts/multiplayer-session.txt
---

One place that says who can reach what right now, and takes it back. Settings › Multiplayer gathers the sharing options of share-links, invites and members, each still written to the plugin that owns it, and lists under **Active exposure** every public page, invitation, guest, person share, project rule and public URL with its thread, who shared it, who it reaches, the role, and when it was created, expires and was last opened. **Revoke** sends one row to its owning plugin; **Revoke all** asks first, takes back what you shared (or, for the installation owner, everything) and says what it revoked. A chip before **Share** in every thread header says Private, Organization, the people and guests, or Reachable from the internet, and opens Share when pressed. Off until a team turns it on; nothing runs while nobody looks.

## Use cases

1. **Check before you leave**: open Settings › Multiplayer at the end of a pairing session and see the invitation and the guest still signed in, with when each was last opened.
2. **Take everything back at once**: a link went to the wrong chat; Revoke all lists what it will take back, and after you confirm the guest's page drops to the sign-in screen.
3. **Know a thread's reach at a glance**: the header chip tells a private thread from one a guest is reading, and from one a running public URL puts on the internet.
4. **Script an audit**: `notre multiplayer exposure` prints the same rows, and `notre multiplayer revoke-all` previews before `--yes` acts.
