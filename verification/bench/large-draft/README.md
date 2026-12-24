# One key press in a very large shared draft

What one key press costs, on the server (`drafts.update` until a watcher has the edit) and in the page (the composer's
binding alone, against a server that answers at once).

```sh
node verification/bench/large-draft/large-draft.ts [characters…]
```

Milliseconds, median / p95 / max of 80 presses, on the owner's Mac (M4), 2026-12-24. "Before" kept the whole text in
every event and compared it on every press; its server refused a draft past its limit.

| Characters | Page before        | Page after         | Server before      | Server after        | Event before | Event after |
| ---------- | ------------------ | ------------------ | ------------------ | ------------------- | ------------ | ----------- |
| 2 000      | 0.11 / 0.33 / 1.33 | 0.07 / 0.31 / 0.97 | 1.12 / 1.73 / 3.48 | 0.84 / 2.15 / 3.12  | 2 307 B      | 205 B       |
| 200 000    | 1.31 / 1.95 / 3.64 | 0.03 / 0.12 / 0.14 | 1.16 / 2.26 / 6.36 | 1.06 / 2.01 / 6.46  | 202 338 B    | 207 B       |
| 1 900 000  | 12.2 / 17.5 / 23.3 | 0.26 / 0.36 / 0.41 | 1.64 / 6.76 / 45.4 | 0.82 / 1.53 / 51.2  | 1 929 507 B  | 208 B       |
| 5 000 000  | 18.7 / 25.1 / 28.9 | 0.39 / 0.75 / 0.82 | refused            | 0.65 / 1.30 / 115.1 | refused      | 208 B       |

The server's maximum is the edit that folds the log into one stored state (one in 64, `drafts.maxLogUpdates`): it
writes the whole draft, so it grows with the size. The person typing does not wait for it.

What the browser itself takes to draw a text field of that size is measured in [web-frame](../web-frame/README.md)
(`--draft`).
