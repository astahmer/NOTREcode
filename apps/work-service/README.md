# @notrecode/work-service — a shared list of open work on one Cloudflare Durable Object

Several people take work from one list without building the same thing twice
([plan](../../plans/work/workstream-backends.md)). This is the Worker, its rules, a test in local workerd with invented
items, and the deploy stack. It is written to be hosted by anyone: the host name, the workspace name and the setup code
come from the deployer's own configuration, and nothing here names them.

## Layout

```
src/worker.ts        /workspaces/<name>/command and /list?since=<tag> → the workspace's object, behind a per-address throttle
src/object.ts        WorkServiceObject: protocol, token, role, size and rate checks, then one transaction per command
src/store.ts         the rules over SQLite: list, claims, people, invitations
src/settings.ts      what a deployer sets, and which values the deploy refuses
src/domain-check.ts  whether the host name may be attached
src/secret.ts        random tokens and invitations; only their hashes are stored
alchemy.run.ts       the deploy: Worker, object, throttle, the configured host name, and the DNS check in front of it
wrangler.jsonc       the local workerd config (no secrets, no host name)
```

Requests, answers and the HTTP client are in `packages/work-service-contract`, which the Worker shares with its clients.

## Export and restore

A maintainer saves the whole workspace to a file, and brings it back into an empty one. `WORK_TOKEN` is that
maintainer's token, from your secret store:

```sh
node --run backup -- export <file>    # reads only; a new file, outside every repository, and it says where
node --run backup -- restore <file>   # refused unless the workspace holds nothing but the maintainer who asks
```

To restore, deploy an empty workspace, join it with a new setup code, and restore with the token that join gave.

1. **What is in it.** Items, finished ids, claims, and people by name and role. No token, no hash of one, no invitation
   and no setup code. It names people, so it is private: only its owner may read the file.
2. **A restore gives nobody access.** Only the maintainer who restores has a working token. The command names everybody
   else, and each needs a new invitation (`Invite`). Their claims end, so every item is free to take; the pull requests
   they handed in stay with the items.
3. **A new epoch.** A write that names a claim from before the restore is refused.
4. **What it refuses.** A workspace that holds something, a backup of another workspace, a damaged file and one from a
   newer version. A refused restore writes nothing. What changed after the export is not in it.

## Rules

1. **Only public text.** A title and a text per item, sent by a maintainer. A contributor sends ids and numbers, never a
   sentence: a hand-in is the number of a pull request.
2. **One holder.** `Take` refuses every live claim. The same `operation` again answers the same claim. A claim lasts 7
   days and `Extend` renews it; a hand-in waits 14 days for the maintainer, who can extend it. An item keeps its newest
   five claims, so a late write and a repeated operation keep their answers and the rows do not grow past that.
3. **A late write is refused.** Every write of a holder names the epoch and the claim number `Take` gave.
4. **A list replaces a known version.** `Publish` and `PublishDone` name the version they were built on; when it moved,
   read the list and build it again. Only rows that differ are written.
5. **People.** An invitation brings one new person in, once, for 7 days; a name somebody holds is refused. A further
   computer is that person's own to add (`AddComputer`), every computer has its own token, and `EndOtherComputers` keeps
   the one that asks and ends the rest. `People` shows a maintainer everybody with role, number of computers and who
   invited them. `Remove` ends tokens, claims and open invitations in one transaction. `SETUP_CODE`, 32 characters or
   more, gives the first maintainer's token and nothing after that. A workspace holds a hundred people and a hundred open
   invitations, and says what to do when it is full; a person keeps five computers, and a sixth takes the oldest's place.
6. **Fair shares.** A contributor holds five items at once (`LIVE_CLAIMS` changes it), handed-in ones included. Work that
   is done, given back or run out does not count, and a maintainer has no such limit.
7. **A flood is cheap.** The Worker answers a caller over about 60 requests a minute with one 429 and does not reach the
   object: counted by the caller's address, or by its /64 when it has a whole IPv6 block to rotate through. Cloudflare
   counts this in each of its locations apart and only approximately, so it is a brake and not an exact ceiling; people
   behind one address share it. The object itself counts 120 a minute per token. A request without a token or a live
   invitation answers 401 and writes nothing at all — `Join` included, and the list's version does not move.
8. **A token travels encrypted.** The client takes an `https` address only; plain `http` works for a service on the same
   computer (localhost).

Not built: a maintainer's release of someone's claim, more people on one item.

`node --run test:remote -- run system apps/work-service/test/worker.system.test.ts` runs it and prints what a list of 321
and of 2,000 items costs.

## Deploy

`alchemy.run.ts` declares the Worker, the `WorkServiceObject` namespace (SQLite; Alchemy ships the `new_sqlite_classes`
migration), the throttle binding, and the one custom domain. The values below come from the environment at deploy time, so
no host name and no secret is ever in a source file:

| Value                 | Where it comes from                                                                    |
| --------------------- | -------------------------------------------------------------------------------------- |
| `WORK_SERVICE_DOMAIN` | `tasks.example.com`, or any name in your zone that the deploying credentials may write |
| `WORKSPACE`           | the workspace name the address carries (`/workspaces/<name>/…`), lowercase and dashes  |
| `SETUP_CODE`          | the first maintainer's one-time code, kept in the deploy environment and never printed |
| `LIVE_CLAIMS`         | optional: how many items one contributor may hold at once, 5 when it is not set        |

Make the setup code with `openssl rand -hex 32`, straight into your secret store. The deploy refuses one under 32
characters. Make a new one for every deploy that starts from an empty object: another `WORKSPACE`, or after a destroy. A
new code is live until it is used, and whoever holds it becomes the first maintainer: join with it at once after the
deploy. The deploy's record holds it, encrypted; the token of the state store below reads it.

Alchemy keeps the records of a deploy in a state store, and NOTREcode has one of its own, `notrecode-state`:
one Worker, with its token and its encryption key as two secrets named after it in the account's Secrets Store. The
account's default store, which other projects may share, is never read, updated or given a new key. Make the store once,
before the first plan, from this directory, with Alchemy's Cloudflare login (`pnpm exec alchemy profile` lists the
profiles):

```sh
node --run state -- bootstrap notrecode-state --profile <profile>
```

Use this command, not Alchemy's own: `alchemy state bootstrap --backend cloudflare` and `alchemy state teardown` act on
the default store when `--name` is missing. This one stops on a missing or misspelled name and on any other option.
A plan makes the store when it is missing, and `deploy -- --yes` updates it without asking.

To undo it, destroy the service first (`pnpm exec alchemy destroy --stage prod alchemy.run.ts`, which deletes the
published list with it), and every other stack that uses the store: it holds the records a destroy needs. Then
`node --run state -- teardown notrecode-state --profile <profile>` deletes that Worker and its two secrets, after one
question. Every other secret stays.

```sh
export WORK_SERVICE_DOMAIN="tasks.example.com"
export WORKSPACE="<the workspace name>"
export SETUP_CODE="<the code, from your secret store>"

node --run plan            # the stack and the record check; with the store made, nothing is written
node --run deploy -- --yes # the Worker, the object, the throttle and the one DNS record
```

What the deploy does to DNS, and what it refuses:

1. **The one name only.** A Worker custom domain creates the record of exactly that name and its certificate. The zone's
   wildcard, which answers every other name as it always did, and every other name are not touched: a custom domain
   never serves a wildcard and never claims one.
2. **It never replaces a record.** `alchemy.run.ts` asks Cloudflare which records the exact name has and which Worker it
   is attached to, and stops before anything is written when there is a record of its own, naming its type and value, or
   when another Worker holds the name. The one record it accepts is the one its own attachment made, so deploying again
   works. When the credentials may not read the records, the deploy goes on to Cloudflare's own refusal: attaching a
   custom domain over an existing record fails there. Nothing here uses `DNS.Record`.
3. **No second way in.** `workersDev: { enabled: false, previewsEnabled: false }`: no `workers.dev` address and no
   preview address beside the domain.

Check it once it is online:

```sh
curl -s "https://tasks.example.com/workspaces/<workspace>/list" -H 'work-protocol: 1'   # 401: no token yet
```

Then the first maintainer joins with `SETUP_CODE` from their own NOTREcode, and invites the others.

## Cost

On the paid plan a flood is billed: a 429 is a request like any other, so the throttle protects the object, the rows and
the object's own billing rather than the request bill. What a flood reaches is the part this code decides: the Worker
answers a caller over the per-address limit with one 429 before the object is touched, and a request without a valid
token writes nothing. One request, in the Worker or in the object, ends at 1,000 ms of CPU. In the system test the
largest publish took 63 ms and a request the Worker answers alone 5 ms.

| What                    | Included per month | Beyond it               |
| ----------------------- | ------------------ | ----------------------- |
| Worker requests         | 10 million         | $0.30 per million       |
| Worker CPU              | 30 million ms      | $0.02 per million ms    |
| Durable Object requests | 1 million          | $0.15 per million       |
| Durable Object duration | 400,000 GB-s       | $12.50 per million GB-s |
| SQLite storage          | 5 GB               | $0.20 per GB-month      |

Read from Cloudflare's pricing and limits pages on 2026-12-27. At a million requests a day for a month that is 30
million requests: 20 million beyond the included ten, about $6; at 10 ms of CPU each it adds about $5.

## The way back

**A bad deploy is repaired by deploying again, never by destroying.** `deploy` replaces the Worker's script and leaves
the object, its Durable Object class, its rows and the state behind them where they are, so the way back from a deploy
that went wrong is the last good revision of this directory, deployed the same way:

```sh
git checkout <the last good revision> -- apps/work-service   # or jj, for this repository's own history
node --run deploy -- --yes                                   # the same rows, the same people, the same claims
```

A list that went wrong is corrected the same way every list is: `Publish` the version you meant, or `PublishDone` the
ids that are done. Neither loses a claim, a person or a token, and neither needs the stack to come down.

`destroy` is only for taking the service offline for good. It removes the Worker, the Durable Object **and its stored
data** (items, claims, people, invitations, tokens) and the one DNS record with them; nothing of theirs is kept anywhere
else, and a second deploy after a destroy starts from an empty object with a new epoch, where the old names and tokens
mean nothing. So it is not a rollback, not a repair and not a way out of a bad deploy. When it is the point:

```sh
pnpm exec alchemy destroy --stage prod alchemy.run.ts   # take it offline, with everything it holds
```
