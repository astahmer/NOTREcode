# Shared work

Shares selected open Workstream tasks with a maintainer service, and takes tasks from its shared list. A separate
built-in (`shared-work`, on by default): switching it off leaves the Workstream board and every local task working, and
switching Workstreams off leaves the shared list, take and hand in working.

## Operations

| Operation               | Who             | What                                                                                   |
| ----------------------- | --------------- | -------------------------------------------------------------------------------------- |
| `sharedWork.connect`    | person only     | Verify and save a connection to a workspace of a service (HTTPS origin, or localhost). |
| `sharedWork.list`       | person or agent | List the shared tasks, their holders and pull requests.                                |
| `sharedWork.disconnect` | person only     | Forget the connection.                                                                 |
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
in `shared-work.json` in the installation's data directory.
