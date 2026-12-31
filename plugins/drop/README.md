# drop

Send one thing — a text, a file, or a sealed secret — to one recipient: the owner's paired device, a person in a
thread, or another installation. Every target kind is authorized by an existing policy, and the same code serves a phone
over the relay, a laptop on a LAN address, a federation other installation and a browser on the served UI.

Chunks D1 and D3–D6 of the retired share-drop plan: the core, runtime wiring and exposure groups (D3), the CLI (D4), the
outbox and the for other installations hand-over (D5) and the Drops panel (D6). The plugin ships **off by default** until the
two-installation proof with a phone (D8) passes.

## From the CLI

```sh
notre drop send box-b --text "ABCD-EFGH"      # a text, the words in one argument
notre drop send box-b ./notes.txt             # a file
git log -1 | notre drop send box-b -          # stdin is the text
notre drop send box-b --secret                # typed at a hidden prompt, sealed here
notre drop list                               # what arrived; `notre drop open <id>` shows it
```

`--text` takes no file: a file named with `--text` is refused, so a mistyped file name is never sent as text.

## What a send does

1. Resolve the target and authorize it (`targets.ts`): a `device` comes from `devices.list` (the owner's own devices, or
   a device whose exposure carries `drop.send`); a `participant` is `threads.access` checked twice, as the caller
   (`queue`) and as the recipient (`read`); a `peer` is another installation named by its did, queued for the outbox.
2. Check the payload: text is at most 64 KiB of UTF-8, a file at most `maxBytes`, and a client-chosen `id`/`expiresAt`
   is honoured so a locally sealed secret's header covers the row it lands in.
3. Store the row and, for a file, the bytes through `artifacts.put` (holder `drop:<id>`, TTL = the drop's TTL).
4. Deliver it: a local recipient is already there, and another installation row is handed to the outbox (`outbox.ts`), which delivers
   it inline and answers what actually happened to the row.
5. Announce one notification through `notify.ts` — the single call site a future neutral `notifications.publish` replaces.
   The body is the sender's note (or an 80-character preview of a text drop when `preview` is on), never the payload and
   never a secret.

## Other installation delivery and the outbox (`outbox.ts`)

Another installation target names another installation by its did. Nothing about it needs a new transport: the row is stored `queued`
and then delivered over the federation seam, which is a signed, resource-free `peers.ask` call.

1. **Address.** The sender reads `capabilities.list`: a capability it holds names a resource that other installation owns and the machine
   that serves it, so a grant is also the address book. No capability for that did, no address — the row stays `queued`
   with the command that fixes it (`notre agents share … --with <did>`, or `notre peers discover <url> --accept`).
2. **Hand-over.** The payload rides inline (text, a file's bytes, or a sealed envelope, never a decrypted secret) to
   `drop.peer.deliver`, an operation the recipient serves to other installations only: it is one resource-free entry in
   `peers.operations`, added by a `finalize` contribution selected by id, so drop loads without the federation plugin.
3. **Acceptance.** The recipient stores the drop as `delivered` for the participant it names (or for its own
   installation did), audits the delivery, announces it on `drop.arrived` and publishes the same notification a local drop
   does. The sender is the authenticated other installation, never a field of the input, so another installation cannot post as somebody else. A
   replay of the same drop id answers the row that is already there.
4. **Policy (`receiveFrom`).** `off` refuses every other installation drop; `known` (default) accepts only an installation this one
   already works with, meaning a live, unrevoked share it granted that did (`shares.list`); `ask` accepts any other installation and
   leaves the decision to the recipient. A refusal is audited as `refused` and stores nothing.
5. **Retry.** `drop.outbox.drain` re-attempts what the caller still has queued, oldest first, and reports
   `{ delivered, expired, failed }`; a failed row stays `queued` with the reason and the recovery command. Delivery is
   driven, never timed: no background timer decides when the outbox moves.

Files are re-stored on the recipient through `artifacts.put` under `drop:<id>`, so the two installations keep their own
stores; a secret crosses as the envelope its sender sealed and is opened only where its key lives.

## Channel targets (`drop.channel.deliver`)

A `channel` target (`{ kind: 'channel', channel, address }`) is a transport another plugin delivers, such as Taildrop from
the tailscale plugin. Drop authorizes it (the owner only: agents are `agent-refused`, guests and paired grants
`forbidden`), refuses a secret, checks the text and `maxBytes` limits, sanitizes the file name, then calls the internal
`drop.channel.deliver`, keyed by `channel`. The row is stored `delivered` as `channel:<channel>:<address>` with its
metadata only, plus the `sent` and `delivered` audit events. With no plugin delivering that channel the send fails
`invalid` and stores nothing. A channel plugin lists its targets by wrapping `drop.targets`. Nothing here names a channel.

## Secrets

A secret is sealed with X25519 + HKDF-SHA-256 + AES-256-GCM (the relay channel's HPKE-shaped base mode, ported in
`seal.ts`), against the recipient's registered public key (`drop.keys.register`, bound to the caller's participant).
The AAD is the encoded header `{ v, dropId, recipient, kind, expiresAt }` and the HKDF `info` binds the drop, the
recipient and their key, so an envelope cannot be moved to another row, recipient or expiry. The server holds an
envelope it cannot read.

- `payload: { kind: 'secret', envelope }`: sealed on the sender's client. `drop.open` returns the envelope once
  (`viewOnce` defaults to true for secrets) and the page decrypts it locally.
- `payload: { kind: 'secret', ref: 'secret:ALIAS' }`: sealed here, through the runtime `Secrets`; the value stays
  `Redacted` and never reaches an output. The only path an agent can take, and only with `approveSecret: true`.
- `drop.accept { id, alias, confirm: true }`: the installation path — decrypt with `secret:DROP_KEY`, write through
  `secrets.set`, answer only `{ reference: 'secret:<ALIAS>', store, location }`, and clear the envelope. It fails closed
  with `no-secret-store` (nothing decrypted, nothing lost) when no secret store is loaded.

Only a person opens or accepts a secret: an `admit` guard refuses `drop.open` and `drop.accept` to every other caller
(`agent-refused`), unless `agentSecrets: true`; a text or file drop stays readable to them. The recipient always comes from `CurrentInvocation`,
never from input.

## Configuration (`drop` plugin options)

| Option         | Default | Meaning                                                                                               |
| -------------- | ------- | ----------------------------------------------------------------------------------------------------- |
| `maxBytes`     | 20 MiB  | Largest file; never above `artifacts.maxBytes`, which refuses first.                                  |
| `ttlSeconds`   | 86400   | Default lifetime, clamped to 60 s – 7 days.                                                           |
| `preview`      | `false` | Put an 80-character preview of a **text** drop in the notification body. Secrets never get one.       |
| `receiveFrom`  | `known` | `known` / `ask` / `off`; enforced on every inbound other installation drop by the outbox's hand-over. |
| `agentSecrets` | `false` | Let an agent open or accept a secret.                                                                 |

## Operations

`drop.targets` (query), `drop.send`, `drop.list`, `drop.watch` (subscription), `drop.open`, `drop.accept`,
`drop.decline`, `drop.revoke`, `drop.keys.register`, `drop.keys.get`, `drop.audit` (owner only), `drop.outbox.drain`.
`drop.peer.deliver` is the for other installations half: served to other installations only, never to people. `drop.channel.deliver`
is the internal seam a channel plugin implements. Each operation names,
in its description, who may call it and when; the refusals are `DropFailure` with a `reason` and the command that
recovers. Actor events (`sent`, `delivered`, `opened`, `accepted`, `declined`, `revoked`, `expired`, `refused`) land in
`drop_events`, newest 200 per read, and never carry a payload.

## Storage

Created by the first drop call, never at boot: `drops` (payload columns in the row, so a one-time open is one
`DELETE … RETURNING`), `drop_keys` (one public key per participant), `drop_events`. Expired rows are swept on every drop
call, at most 100 at a time; a file's bytes expire with the artifact's own TTL. A queued other installation row is one `SELECT` over
`(sender, status, target_kind)`, bounded by the drain's limit.

## Tests

`pnpm exec vitest run plugins/drop`

## The Drops panel (`src/ui/drop.ts`)

What arrived and what was sent, live from `drop.watch`; Open, Decline, Revoke, Reveal and Accept on a row. A picture is
first class, as AirDrop makes one: its row carries a thumbnail read from the stored file, the thumbnail and the opened
item both open it in the panel's own viewer, and an image on its way — dropped on the panel, picked with Send file, or
pasted with ⌘V — is offered with its own preview. A file dropped anywhere on the panel, or picked with Send file, is
read in the browser and offered to every place `drop.targets` lists (LocalSend's send sheet: the file, then one row per
receiver, online or not); a press sends it with `drop.send` and the panel shows it in Sent. One file per send; a folder
is refused by name. Scenes: `ui/scenes.ts`.

The page's own composer is the other web entry: a file dragged over a thread joins that thread's next message as an
attachment, which is not a drop.

## Not here yet

Installation key generation (the runtime expects `secret:DROP_KEY` to be set), the activity scan and audit rendering
(D7), two-installation proof with a phone (D8), saving a dropped file into a thread's workspace, a folder's contents,
several files in one send, and Workers delivery. `drop-taildrop` is D2 and is strictly optional: this plugin never
imports it.
