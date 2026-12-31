---
work: plan
id: vdsave01
workstream: rcjhw814
short: Video
audience: internal
---

# A page's video as an artifact, then its animation

Owner ask `ask00080` ("Let an agent download a video from a web page", backlog `b:e2f0`): an agent that rebuilds an
animation should look at the whole video, not at a few stills. `animations.frames` could read a local file only, so a
video an agent found on a page never reached it: `tweets.context` downloads a post's video but keeps only stills,
and `artifacts.put { url }` stores a file address but cannot read a page.

## 1. What this change builds

1. `animations.save` (`plugins/tweet-context`): a public http(s) page or file address in, the video it holds saved as an
   artifact out — artifact ref, media type, size, duration when ffmpeg can read it, and where on the page the address
   was found (`file`, `<video src>`, `<source src>`, `og:video`, `VideoObject.contentUrl`). It reaches the network and
   stores a file, so it is a `mutation` with the `queue` right (`plugins/members`), as `artifacts.put` is.
2. `animations.frames` takes that artifact ref as its `path`, so page → artifact → frames is one chain. It reads the
   bytes through `artifacts.get` into a folder scoped to the call — `artifacts.get` holds the answer to who may read that
   file — so nothing is written into the workspace and no path outside it is opened.
3. The page's HTML only: a sign-in wall, a stream in pieces (HLS/DASH) and DRM each refuse with what was found and the
   one next step. No cookies, no paywall, DRM or block work-around, no video-site extractor.
4. The answer lists at most 50 candidates and says how many it left out; `pick` still searches every address the page
   names, so a page that names thousands is one answer and one pick rather than a megabyte of JSON.

Reused, not copied: `checkUrl` (`@notrecode/web-tools/address-guard`) before every redirect hop,
`sniffMediaType` (`@notrecode/artifacts/sniff`) for the media type by the bytes, `artifacts.put` for the store,
`artifacts.get` for the frames read, the plugin's own ffmpeg probe for the duration. The HTML scan lives in
`@notrecode/web-tools/video-links` (parse5, already that plugin's dependency); those four subpaths are declared in the
two manifests' `notrecode.extends`, so importing them is the plugins' documented surface rather than a frozen allow line.

Limits are settings (`tweet-context.videos.*`): `maxBytes` (announced length and bytes counted while streaming, ceiling
the 200 MB the artifact store accepts by default), `maxPageBytes`, `timeoutSeconds`, `maxRedirects`, `types` (by the
bytes), `allowHosts`. A download that is cut or refused leaves no artifact.

## 2. Follow-ups

- [ ] (ask00080) Give the artifact store a file-backed put, so a video is not buffered once (and base64 twice) when it is stored:
      `artifacts.put` takes `path` (workspace only for agents), `url`, `base64`, parts or text, and content addressing
      needs the whole byte array. `artifacts.putPart` does not close this: it holds every part in the server's memory for
      the caller that sent them and its own description says "not for agents", so a file sent in parts is buffered twice
      (the parts, then the joined bytes) instead of once — the single put stays and `videos.maxBytes` is capped at what
      the store accepts until this seam exists. Starts with a `writeFile`/streaming-digest seam in `ArtifactStoreShape` and
      one test per store backend. ^vdsav001
- [ ] (ask00080) Read a stream in pieces (HLS/DASH) by fetching its segments with the same guard and size limits, and stitch them
      before `animations.frames`; `animations.save` refuses them today with a next step. ^vdsav002
- [ ] (ask00080) Record one CLI session of `notre animations save <url>` against a public page for `plugins/tweet-context/artifacts/`,
      the way `animations-frames.txt` is recorded, and name it in `features.json` — then add `cli` to the feature's
      `surfaces`, which owes that recording: the surfaces ratchet (`verification/features/surfaces-cap.json`) only goes
      down, and a declared `cli` surface without evidence raises it. ^vdsav003
- [x] (ask00080) Prove that a guest who may not read a stored video is refused by `animations.frames`, as `artifacts.get`
      refuses them. Done: `plugins/members/test/guest-video.test.ts` (members, threads, artifacts and tweet-context on one
      kernel, a video stored for a team thread, a guest invited to another). The refusal held, but its reason was lost:
      the guest read `the stored video could not be read: ` with nothing after it, because a guard's `OperationDenied`
      carries `reason` and `hint`, not `message`. `animations.frames` now passes both on; the test failed before that
      and passes after. ^vdgst001
