# Shared work

Shares selected open Workstream tasks with a maintainer service, and takes tasks from its shared list. A separate
built-in (`shared-work`, on by default): disabling it leaves the Workstream board and every local task working, and
disabling Workstreams leaves the shared list, take and hand in working.

## How to join and use a shared task list

1. Ask the maintainer of the shared work service for an invite link.
2. Open the palette (⌘K), choose **Open Workstreams**, then **Shared →** in the header.
3. Paste the link in **Join with a new invite link** and join. The field is masked and only a person can submit it.
   Paste it there, not in a terminal command: a command stays in the shell history, and the link is private.
4. The page lists the open tasks with their holders. Press **Take** on one, and hand in your pull request number when
   it is done. `notre shared-work list` shows the same list in a terminal.
5. When the service does not answer, the page says so and offers **Retry**; **Join with a new invite link** replaces
   a connection that stopped working.

A maintainer who runs their own service connects with its address instead: `notre shared-work connect --address
https://<service address> --workspace <workspace> --alias secret:<ALIAS>`.

## Operations

| Operation               | Who             | What                                                                                   |
| ----------------------- | --------------- | -------------------------------------------------------------------------------------- |
| `sharedWork.connect`    | person only     | Verify and save a connection to a workspace of a service (HTTPS origin, or localhost). |
| `sharedWork.join`       | person only     | Join a workspace from an invite link; the token it gives is kept in the secret store.  |
| `sharedWork.list`       | person or agent | List the shared tasks, their holders and pull requests.                                |
| `sharedWork.disconnect` | person only     | Remove the connection.                                                                 |
| `sharedWork.preview`    | person or agent | The exact public title and text of the open tasks named by id, read from the board.    |
| `sharedWork.share`      | person only     | Publish the reviewed tasks. Review again if anything changed.                          |
| `sharedWork.take`       | person or agent | Take one task for a claim. Reuse the same operation id when retrying.                  |
| `sharedWork.handIn`     | person or agent | Hand in a pull request number for your current claim.                                  |

## Where the public text comes from

`sharedWork.preview` and `sharedWork.share` call `workstream.board` through the kernel for the project notrecode runs
in, with `changelog: false`, and work on its rows: `id`, `kind`, `state`, `text` and `body`. The board reads the working
copy of each work file, plus the captured asks file. It does not read the landed files alone, and it does not open work
files itself. An item is eligible when its row is an `item`, its `state` is `open` (unticked and not advanced on trunk),
its `body` carries one `Public title:` and one `Public text:` line, and neither its text nor its body holds an excluded
word (security, secrets, tokens, credentials, passwords, keys, accounts, usage, machines, sign-in, login, authentication,
servers, hosts, a URL, `secret:`, or "owner said"). An ask, a finished task, an excluded word, a duplicate or unknown id,
or a missing public line refuses the whole selection. A row that is unticked but already advanced on trunk is refused.

## Workstreams off

`sharedWork.preview` and `sharedWork.share` need the board. With Workstreams off they return a `SharedWorkFailure` whose
hint is `notre plugins enable workstream`, then review the tasks again. The other operations keep working.

## Tests

- `test/shared-preview.test.ts`: the explicit public fields, and each refusal.
- `test/shared-person.test.ts` checks the seven public tools and the actions reserved for a person.
- `test/shared-address.test.ts`: the origin is checked before the token is read.
- `test/switched-off.test.ts`: workstream alone, both on, and shared-work alone with a typed refusal that names Workstreams.
- `apps/work-service/test/worker.system.test.ts`: the take, hand-in and share paths against the Worker fixture.

## Settings and secrets

Connect uses an existing secret reference such as `secret:ALIAS`. Only the address, workspace and alias are saved
in `shared-work.json` in the installation's data folder.
