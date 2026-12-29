# Pages an agent writes should keep what people set in them; shared cursors and canvases can wait (2026-12-27)

The decision this settles: what NOTREcode takes from Pi Roam's shared plugin surfaces, and in which order. The plan it
feeds is [pages-that-remember](../plans/work/pages-that-remember.md).

**Answer.** Copy the smallest shared part, saved values that a page can set and an agent can read. Pi Roam, Webxdc and
Claude's artifacts each have it, and it helps one person alone: a tick survives a reload and shows on the phone. Let the
server order the changes, the last one winning per key. Let a page offer a message and never send one. Put who is here
after that, and leave cursors out.

**Changed the same evening by the owner** (gmcz6735, n0evg2bb): cursors, following a view and prepared messages are wanted, on
one shared part that any panel uses. The plan holds that order; the references below still stand.

## References

Every row was read at its source on 2026-12-27 unless marked _(recall)_.

| Reference | What it does | Copy | Skip |
| --- | --- | --- | --- |
| [Pi Roam](https://github.com/earendil-works/pi/tree/main/apps/roam), revision `295ba95`, MIT | An HTML widget has `pi.state` (one JSON object up to 1 MiB, kept across versions, shown at once, last change wins per key), `pi.presence` (up to 4 KB, never saved) and `pi.send` (a message to the agent as that person). Its docs say to key collections by id, never by place in an array. Boards have live cursors and strokes | Values kept across versions, one key per item, page errors that reach the agent | `pi.send` without a press the host can check; places and things |
| [Webxdc](https://webxdc.org/docs/spec/sendUpdate.html), mini apps in a chat | A page with no network sends updates that every device replays, its own included, from a serial number. An update can carry a short summary shown beside the message. [`sendToChat`](https://webxdc.org/docs/spec/sendToChat.html) only prepares a draft the person sends or drops, and the page is not told which. [Realtime](https://webxdc.org/docs/spec/joinRealtimeChannel.html) is separate, experimental and never saved | The small API, replay from a number, a draft instead of a sent message | Merging inside each app, which its [own guide](https://webxdc.org/docs/shared_state/practical.html) hands to Yjs |
| [Liveblocks](https://liveblocks.io/docs/guides/how-conflict-resolution-works-in-liveblocks-sync) | The server's order decides; a change shows at once, then is confirmed. A plain JSON value is replaced whole; presence has no conflict handling | Order on the server, shown at once, whole value per key | Its nested live types |
| [MCP Apps](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx), version 2026-01-26 | Two ways from a page to the agent: `ui/message` (the host may ask the person first) and `ui/update-model-context` (used in a later turn, only the last one counts) | The split: values the agent reads later, and a message a person agrees to | Leaving consent to each host |
| [Excalidraw `reconcile.ts`](https://github.com/excalidraw/excalidraw/blob/master/packages/excalidraw/data/reconcile.ts) | Keeps the higher `version` per shape, then the lower `versionNonce`, and never drops the shape being edited here | For the whiteboard only: join per shape instead of refusing the drawing | A room server |
| [tldraw sync](https://tldraw.dev/docs/sync) | One server room per document, its records saved | Confirms one record per shape | Its licence key, already a reason we use Excalidraw |
| [Claude artifacts](https://support.claude.com/en/articles/9487310-what-are-artifacts-and-how-do-i-use-them) | Storage that is personal or shared, chosen by whoever builds the page, with a notice when shared | The need is common enough for a large product | Two kinds of storage. How it joins changes was not found |

## The doubt

The [post the owner sent](https://taoofmac.com/space/blog/2026/12/26/1905) says of shared canvases that shared work
"relies on simultaneous interaction, and other than meetings, there is actually very little opportunity", and that Pi
Roam has too many new concepts. Both are taken as limits here: the first slice has to help one person on two devices,
and the person must not learn a word for it.

## What the outside views said

Two agents on two providers got the need described without our name or design. Both put saved values the agent can read
first, last write wins per key with one key per item, writing for whoever may already add work, a page that offers and
never sends, values that outlive a new version, and presence and drawing last. They differed on one point: Claude Opus
preferred an order kept by the server, DeepSeek Flash one CRDT document per page. We follow the first, because
[multiplayer](../plans/work/multiplayer.md) already keeps CRDTs for long text and because a value here is replaced whole.

The review of our design against the code changed it: see [How it was decided](../plans/work/pages-that-remember.md#how-it-was-decided).
