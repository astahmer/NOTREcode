# Vendored fonts

| File                                 | Family     | Source                                  | Licence                                                |
| ------------------------------------ | ---------- | --------------------------------------- | ------------------------------------------------------ |
| `geist-latin-wght-normal.woff2`      | Geist      | `@fontsource-variable/geist@5.3.0`      | SIL OFL 1.1 ([OFL-Geist.txt](OFL-Geist.txt))           |
| `geist-mono-latin-wght-normal.woff2` | Geist Mono | `@fontsource-variable/geist-mono@5.3.0` | SIL OFL 1.1 ([OFL-Geist-Mono.txt](OFL-Geist-Mono.txt)) |
| `inter-latin-wght-normal.woff2`      | Inter      | `@fontsource-variable/inter@5.3.0`      | SIL OFL 1.1 ([OFL-Inter.txt](OFL-Inter.txt))           |

Upstream: [vercel/geist-font](https://github.com/vercel/geist-font), packaged by [Fontsource](https://fontsource.org).
Copied unmodified from dshfiles (`plugins/@dshfiles/ui-styles/src/fonts/`), which took them from `files/` in the npm
tarballs on 2026-11-09, so notrecode and DSH draw the same pair (council 2026-12-06):

```text
sha256 19f9c92546aa300c312235e3125af1b81394d8db9a4bc4a425cd5b641d2d54e1  geist-latin-wght-normal.woff2
sha256 684ad5b531f81d43c1e8c7038262d5db7cdc1f68006e04d6c7769efa8d33c8cc  geist-mono-latin-wght-normal.woff2
```

Only the latin variable (normal) faces ship: 29 400 + 23 128 bytes, already compressed (gzip does not shrink them).
Other scripts fall back to the system stack after `Geist` in `packages/design/src/preset.ts`; italics are synthesised.
`base.css` declares them with `font-display: optional` and `index.html` preloads Geist (the council's two of three: mono
is not on most first frames, so it does not compete with the UI face), so a face is either there for the first frame or
kept out for that visit: the text never reflows. The service worker keeps both hashed files for the next visit.

Inter ([rsms/inter](https://github.com/rsms/inter)) is the face t3code bundles; the NOTREt3 themes name it in their
shape. It was taken unmodified from `files/` in the npm tarball on 2026-12-31 (48 256 bytes), is declared `optional`
like the pair and is never preloaded, so only a page whose theme names it downloads it:

```text
sha256 3100e775e8616cd2611beecfa23a4263d7037586789b43f035236a2e6fbd4c62  inter-latin-wght-normal.woff2
```
