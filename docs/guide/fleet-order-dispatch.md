# Scheduling an owner-approved executor packet

One reviewed packet becomes work by being **configured**, not by being passed to a command. A person previews a batch of
executor orders, approves the packet's digest and base, and names a lane that holds those plus one execution binding per
order. After that a timer (or the person) asks the lane for one order at a time, and each tick either starts one attempt
through `backlog.start` or says exactly what held it.

## 1. Preview the packet

`plans.previewOrders` is read-only: it names every order's backlog item, the exact files it may write, its
instructions and its executor, and answers the canonical packet with one digest.

```sh
notre ops run plans.previewOrders - < /tmp/batch.json   # the request: { version, title, landing, base, orders }
```

Keep the request, its `digest` and its full `base` commit. They are what the lane is approved against: a packet edited
afterwards (another `base` included) digests differently and is refused, which is the point.

## 2. Name the lane

The lane lives in the backlog plugin's config (`plugins.builtin.backlog.config.dispatch`). It is off until one is
configured.

```json
{
  "dispatch": [
    {
      "lane": "m12",
      "request": { "version": 1, "title": "Batch M12", "landing": "gm12-17-reviewed-dispatch-tick", "base": "<40-hex>", "orders": [] },
      "digest": "<64-hex from plans.previewOrders>",
      "base": "<40-hex, the same base>",
      "project": "/home/you/dev/notrecode",
      "orders": [{ "key": "m17", "execution": { "workerId": "alita", "account": "codex-work", "model": "deepseek-v4.1-flash" } }],
      "tickMinutes": 15
    }
  ]
}
```

- `request`/`digest`/`base` are the review. Every tick calls `plans.previewOrders` again and refuses a packet whose
  digest or base moved.
- `project` is the absolute checkout every attempt is started in.
- `orders` binds each packet order's key to the exact worker, account and model allowed to run it. There is no place for
  arbitrary agent arguments, a second packet, or a base the owner did not approve — the operation's input is only
  `{ lane, orderKey? }`.
- `tickMinutes` is optional. When set, a timer invokes `backlog.dispatchOrder` for that lane; nothing polls on the side.
  Without it, the person calls the operation.

## 3. Dispatch

```sh
notre ops run backlog.dispatchOrder '{"lane":"m12"}'              # first ready order in packet order
notre ops run backlog.dispatchOrder '{"lane":"m12","orderKey":"m17"}'  # that order, same checks
```

One tick starts **at most one** order. The report says what happened:

| State             | Meaning                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------ |
| `started`         | this tick started the item (`starts: 1`); the fields name the thread and attempt run                   |
| `already-started` | the same lane/digest/order was already started, or a crash was reconciled from the item's attempt link |
| `held`            | a check refused it, and `reason` names the check; nothing was started                                  |
| `in-flight`       | another driver owns the intent run                                                                     |
| `idle`            | every packet order is already started, refused or not ready                                            |

Before a start, the tick checks the item's own readiness through `backlog.ready` (no bypass is offered), the bound
worker's live evidence through `fleet.workers` (connected, not draining, a free slot, and a free-disk reading of at least
8 GiB — a worker that reported no reading is held, because the floor cannot be proven), and the lane's digest and base.

## 4. What the journal guarantees

Each order's start is one durable run (`backlog.dispatchOrder`), keyed by lane, digest and order, so every tick and every
restart uses the same key:

1. `intent` is committed first.
2. `start` follows: `backlog.start` is invoked once, and its receipt (or its pre-launch refusal) is committed.

A crash between the two leaves an intent with no receipt. The next tick does not replay it: it looks for the item's own
attempt link (`backlog.get`, a thread link with relation `attempt` at or after the intent). A linked attempt is the
receipt; without one the intent is **held for a person** with the time it was journaled. Time passing is never evidence
that a start happened.

A completed refusal (a spent account, a claim conflict) is final for that packet: every later tick answers with the same
held report instead of starting a later order around it, and re-running the order under the same digest stays held. To
retry after fixing the cause, re-preview and re-approve a new packet — a new digest — rather than editing the lane's
request in place.

## 5. Who may dispatch

The installation owner at the keyboard (`local`), or the exact automation id `automation:backlog-dispatch:<lane>` that
the lane's own timer runs under. A peer, an agent, a paired device and any other trigger are held with nothing read and
nothing started. `fleet.workers`, `backlog.start` and the claim remain the backlog's own authority: the dispatch files
the intent and hands over the exact binding, and never claims around `backlog.start`.
