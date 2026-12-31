# @notrecode/tweet-context

Three agent tools for visual references: `tweets.context` reads a public X post (text, photos, quoted post, same-author thread, content-aware video stills), `animations.save` saves the video a public page holds as an artifact, and `animations.frames` reads the timing and key frames of a local video, GIF or saved video so an agent can rebuild the animation from the whole thing instead of a few stills. Every image is stored with `artifacts.put` and listed in the result's `images`, so the artifacts plugin attaches it to the next model request for vision models.

A built-in, **off by default**: its three tools would sit in every agent's tool list, and `tweets.context` sends post ids to a third party. Turn it on with `notre plugins enable tweet-context`.

## Operations

| Operation           | Kind  | Exposed                     | Notes                                                                                                                                                                                                                                                                        |
| ------------------- | ----- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tweets.context`    | query | tool, MCP, `notre`, palette | `url` (an x.com or twitter.com `/status/<id>` link), `maxFrames` 0–24 (default 12), `startSeconds`/`endSeconds` (0–600) → `{ post, quote?, quoteUnavailable?, threadPosts, threadWarning?, images, untrusted: true }`; fails with `TweetContextFailed`                       |
| `animations.save`   | query | tool, MCP, `notre`, palette | `url` (a public page or the video's own address), `pick` (one candidate `url` when the page names several) → `{ source, candidates, saved?, warnings, untrusted: true }`; fails with `AnimationsSaveFailed`                                                                  |
| `animations.frames` | query | tool, MCP, `notre`, palette | `path` (a file, or the `artifact:` URI `animations.save` answered), `maxFrames` 0–24 (default 12), `startSeconds`/`endSeconds` (at most 60 s apart) → `{ source, window, timeline, motions, frames, images, warnings, untrusted: true }`; fails with `AnimationFramesFailed` |

`notre tweets context <url>`, `notre animations save <url>` and `notre animations frames <path>` are generated from the exposures (text renders declared in `src/plugin.ts`). Posts and frames reference images by `uri`; `images` holds each `{ uri, mediaType, name, size }` once, at the top level, because the artifacts plugin looks for images at most three levels deep in a tool result.

### tweets.context

1. The numeric post id goes to FxEmbed's public API (`https://api.fxtwitter.com/2/thread/<id>`, 15 s, at most 4 MB, no redirects); no X credentials are used. FxEmbed is a third party, not affiliated with X.
2. Photos come from `pbs.twimg.com` (10 MB each), videos from `video.twimg.com` (the highest-bitrate MP4 variant under 25 MB, at most 10 minutes long). A media URL or a redirect that leaves its host is refused before any request.
3. At most 8 media items across the post, its quote and its follow-ups, within a shared 100 s budget; at most 12 same-author follow-ups (other authors are left out). A media failure becomes a warning on its post; the text always comes back.
4. Video: the MP4 is downloaded into a scoped temporary folder, scanned at about 2 FPS at 64×36 (at most 120 candidates), then distinct, sharp stills spread over the window are re-extracted at up to 960 px and stored as JPEG artifacts. The raw video is deleted when the call ends.

### animations.save

1. The page's own HTML only: a direct video file, `<video src>`, `<source src>`, `og:video` or a JSON-LD `VideoObject.contentUrl`. Nothing runs a script and no browser is opened, so a player that builds its video in JavaScript names nothing here.
2. One video is saved; several are answered as a list and `pick: <url>` names one. A page that names none, needs a sign-in, plays a stream in pieces (HLS/DASH) or is protected by DRM fails with what was found and the one next step: no cookie, no browser session, no paywall, DRM or block work-around, and no video-site extractor.
3. The address guard checks the page and every redirect hop (`@notrecode/web-tools/address-guard`): loopback, private, link-local and reserved addresses are refused. The body streams into a temporary file, never into memory, and the bytes are counted while streaming: a download past `maxBytes` (announced first, then counted), past `timeoutSeconds`, or cut short leaves no artifact. The media type comes from the bytes (`@notrecode/artifacts/sniff`), never from the header alone.
4. `artifacts.put` stores it; the answer carries the `artifact:` URI, its media type, its size, its duration when ffmpeg can read it, and where on the page the address was found. `animations.frames` takes that URI as its `path`, writing the bytes into the thread's workspace through `artifacts.materialize` first.

### animations.frames

1. ffmpeg reads the clip's size, duration and frame rate, scans the window at 128 px (no faster than 30 FPS, the source rate and 300 frames), finds still and moving stretches, then extracts the resting frame before and after each motion plus frames through it (one cycle for a loop).
2. Per motion: start, end, duration, the changed region as fractions of the frame, progress samples 0–1, the nearest CSS timing function (`linear`, `ease`, `ease-in`, `ease-out`, `ease-in-out`) when one fits within 0.1 RMS, or `repeatsEverySeconds` for a loop. A clip that does not report its length is read up to 300 scan frames and a warning gives the `startSeconds` to continue from.
3. Paths: the person at this machine (a local process, or the owner over a transport) reads any file, relative paths from the workspace; agents and restricted remote callers read inside the workspace only (`workspace.root`). Files over 100 MB are refused with a trim command.

Every ffmpeg pass runs through `effect/process` with no stdin, one thread, the `file` protocol only, a 16-megapixel and 128 MB allocation budget, capped output and a 30 s deadline. Post text, metadata and frames are untrusted content: results carry `untrusted: true`.

## Configuration

`plugins.builtin.tweet-context.config`:

| Field    | Default      | Meaning                                                                                                                         |
| -------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `ffmpeg` | `["ffmpeg"]` | The command that runs ffmpeg, with leading arguments: an absolute path, or `["comma", "ffmpeg"]` to run it from nixpkgs on Nix. |

Without ffmpeg, `tweets.context` still returns the post with a warning, and `animations.frames` fails with `reason: 'ffmpeg-missing'`; both name `brew install ffmpeg`, `apt install ffmpeg` and `notre config set tweet-context.ffmpeg '["comma","ffmpeg"]'`. The config is decoded at plugin setup: a change applies on the next reload.

## Observability

Spans: `video save` (video and candidate counts), `video download` (the host only, its status code and the bytes read), `tweet context fetch` (posts and image counts), `tweet context fetch post` / `download photo` / `download video` (client spans naming the host, status and body size), `tweet context sample video`, `tweet context sample frames`, `tweet context store images`, `animation frames sample` (frame and motion counts), and `ffmpeg probe` / `ffmpeg scan` / `ffmpeg sample` per process with its exit code. No URLs, paths or payloads.

## Provenance

Ported from `@dshfiles/tweet-context` 0.1.0 (`~/dev/dshfiles/plugins/@dshfiles/tweet-context`, MIT, by the same author). The pure logic is carried over: URL parsing, media decoding, video variant choice and frame selection (`src/tweet-model.ts`), probe parsing, motion analysis, CSS timing fit and key-frame selection (`src/animation-model.ts`), the bounded ffmpeg runner and both pipelines, and their tests.

Deltas:

1. The two DSH tools (`tweet_context`, `animation_frames`) are the operations `tweets.context` and `animations.frames`, exposed on every channel; tool names derive from the ids.
2. The DSH attachment store becomes `artifacts.put` (tagged with the caller's thread, expiring with the artifacts retention); results list `images` instead of rendering DSH content blocks.
3. Errors on the wire are `TweetContextFailed` and `AnimationFramesFailed` with `reason`, `message` and `hint`; per-media failures stay warnings, as upstream.
4. Relative animation paths resolve from the workspace (`workspace.root`) instead of the DSH thread folder; agents are confined to it.
5. `animations.save` is new here (not a port): the page's video as an artifact, through the shared address guard, the artifact store and the plugin's own ffmpeg probe.
6. The ffmpeg command is configurable (`ffmpeg`), so Nix users can run it through `comma`.

Not ported: the Backlog import API (`backlog-api.ts`), which fed DSH Backlog items ([plans/31](../../plans/31-deferred.md#plugins)).

## Tests

`pnpm exec vitest run plugins/tweet-context/test`
