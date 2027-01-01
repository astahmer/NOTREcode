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

A maintainer shares a task from the task itself: open it in Workstreams and its sheet ends with **Others will see**, the
exact public title and text, then **Share this task**. An installation without a joined list, or a task the review
refuses, leaves the sheet exactly as it was: no row and no button that would refuse.

## Inviting a contributor, for a maintainer

The maintainer's Shared page also holds **Invite a contributor**: type the person's username and press Invite. The link the
service answers appears once, in a masked field, with the time it has left; **Show** unmasks it to copy, and a refresh
forgets it. The operation stays off the CLI, the agent tools and the MCP server: a value a person reads once has nowhere
to go in a terminal history or a tool answer, and only a person sends this link.

## Choosing tasks, for a maintainer

A maintainer's Shared page ends with **Choose tasks**: this project's open tasks as checkboxes, the tasks already on the
list left out, and, as each one is picked, the exact text others will see. **Share** publishes that text and nothing else,
and the list reads again with the new tasks in it. A contributor's page never offers it: a share needs the maintainer's
token, so the verb belongs to whoever holds it.

## The entry in the Workstreams header

Beside Refresh, **Shared →** carries the number of free tasks once this installation joined (`Shared · 3 free`), and its
title alone before that: the entry is the page's own island, mounted with `place: 'entry'`, so the count is read by the
plugin that knows it and the header keeps one arrow.

## In the Workstreams list

The tasks a contributor holds join the Workstreams list itself (`workstream.sources`, source **Shared**): one row per
held task, the contributor as its owner and its claim's end as its date, so the work is where the rest of the person's
work is. A free task and another person's stay on the Shared page — they are nobody's to work on from the list, and
taking one is a press there, where the claim is confirmed. With nothing joined the source holds no rows and says nothing;
with shared work off it leaves the list with its plugin.

Who this installation is comes from the list: joining answers the person's name and role. A connection made with a
token (`connect`) keeps no name — the service names a person only when they join — so their own held tasks stay on the
Shared page until then. Its role is asked once, on the first read of that connection, of `People`, which the service
answers to a maintainer and refuses to everybody else: a maintainer sees the page's verbs, a contributor never does, and
a question that comes back with nothing to read leaves the page without them rather than failing a read that worked.

## Operations

| Operation               | Who                    | What                                                                                   |
| ----------------------- | ---------------------- | -------------------------------------------------------------------------------------- |
| `sharedWork.connect`    | person only            | Verify and save a connection to a workspace of a service (HTTPS origin, or localhost). |
| `sharedWork.join`       | person only            | Join a workspace from an invite link; the token it gives is kept in the secret store.  |
| `sharedWork.list`       | person or agent        | List the shared tasks, their holders and pull requests.                                |
| `sharedWork.disconnect` | person only            | Remove the connection.                                                                 |
| `sharedWork.openTasks`  | person or agent        | The open tasks of this project a maintainer may pick from, by id and title.            |
| `sharedWork.preview`    | person or agent        | The exact public title and text of the open tasks named by id, read from the board.    |
| `sharedWork.share`      | person only            | Publish the reviewed tasks. Review again if anything changed.                          |
| `sharedWork.invite`     | person only, page only | One contributor invitation; its link shows once in the page's masked field.            |
| `sharedWork.take`       | person or agent        | Take one task for a claim. Reuse the same operation id when retrying.                  |
| `sharedWork.handIn`     | person or agent        | Hand in a pull request number for your current claim.                                  |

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
- `test/switched-off.test.ts`: workstream alone, both on, shared-work alone with a typed refusal that names Workstreams,
  the item sheet with shared work off (no empty row, no dead button), and Workstreams naming none of these operations.
- `test/shared-source.test.ts`: the Shared source — this person's tasks only, free and other people's left out, gone
  with its plugin, and a connection that answers no name holding nothing.
- `test/shared-page.effect.test.ts` also holds the chooser: a maintainer is offered it, a contributor never is, the
  tasks already shared are left out, a refused pick says why, and Share sends exactly the reviewed text.
- `test/shared-page.effect.test.ts` holds the invitation too: a maintainer types a username, reads the link once in a
  masked field, unmasks it, and a contributor is never shown the section.
- `test/shared-item.effect.test.ts`: the sheet's item — the public text, Share sending exactly the review, a task already
  shared, a refused share, and nothing at all when there is nothing to say.
- `apps/work-service/test/worker.system.test.ts`: the take, hand-in and share paths against the Worker fixture.

## Settings and secrets

Connect uses an existing secret reference such as `secret:ALIAS`. Only the address, workspace and alias are saved
in `shared-work.json` in the installation's data folder.
