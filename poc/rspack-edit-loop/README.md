# Rspack for the edit loop

Does a saved web view rebuild faster on Rspack than on Vite, once Rspack has YumCSS and its watch memo too?

**Verdict, 2026-12-23: keep Vite.** On a quiet machine Rspack saves 0.9 s per save, under the 1.0 s the bar asks for. The port works, with the same CSS rules.

The bar (`plans/work/verification-speed.md`): 20 alternating saves on a quiet machine, equal CSS, Rspack at least 1.0 s faster at p50 and no slower at p90.

## What it proves

1. The memo ports without a change to it or to YumCSS. `yumcss-rspack.mjs` drives the product's own plugin, wrapped in the product's own `TransformMemo`, from a loader and two compiler hooks.
2. The YumCSS rules are byte-identical on both bundlers after each of 20 saves in both runs, and equal to a fresh build's (398,397 bytes).
3. A constant read through a barrel reaches the stylesheet on both, with no stale rule left.

The whole stylesheets are **not** byte-identical: 415,756 bytes on Vite, 415,747 on Rspack at the first build. The difference is the hash in two font names, the quotes in `url()`, blank lines and Vite's end marker. With those evened out the files are equal after every save.

## Numbers

Two runs of 20 saves on cachyos (Ryzen 5 2600, 12 threads), main `3433e87e0f0b`, _measured_, each alone in the `fjbin` queue. The quiet run decides: load 3.9 to 7.1, 6 at the median, part of it this test's own. It was the first attempt a launcher made, accepted on its load alone.

| Quiet run                     | Vite p50 / p90 | Rspack p50 / p90 | Rspack faster, median pair | Smallest gap |
| ----------------------------- | -------------- | ---------------- | -------------------------- | ------------ |
| All 20                        | 2.16 / 2.38 s  | 1.23 / 1.37 s    | 0.91 s                     | 0.62 s       |
| View text (10)                | 2.00 / 2.43 s  | 1.29 / 1.42 s    | 0.73 s                     | 0.62 s       |
| Style (5)                     | 2.23 / 2.44 s  | 1.21 / 1.25 s    | 0.99 s                     | 0.96 s       |
| Constant through a barrel (5) | 2.07 / 2.31 s  | 1.16 / 1.18 s    | 0.91 s                     | 0.84 s       |

Rspack won all 20 pairs, 6 of them by 1.0 s or more. The p90 half of the bar passes, the p50 half misses by 0.09 s. First build: 8.0 s on Vite, 6.8 s on Rspack.

The busy run, with other agents' tests outside the queue (load 13.7 to 20.7): p50 4.4 s on Vite, 2.7 s on Rspack, 1.7 s in the median pair; p90 5.4 and 3.8 s. Load widens the gap in seconds; Rspack takes about 60 % of Vite's time in both.

Raw lines: `results/`. `python3 summary.py results/<file>.jsonl` prints these numbers.

## What a real switch still has to port

Rspack does less here, so part of the gap is not a gain. An earlier short run put Vite's page, manifest, preload and stylesheet-name hooks at 45 to 85 ms per save.

1. `index.html`, the view manifest, the preload list, the fixed-name plugin table and the hashed stylesheet name.
2. The narrowed Effect UI barrels, and the chunk layout hot swap relies on: Rspack writes 661 scripts, Vite 803.
3. A second bundler to keep: the production build and the tests stay on Vite.

## Not proven

1. That the page Rspack writes runs: no browser opened it.
2. Hot swap end to end: the clock stops when the files are written.
3. Why Rspack runs all 1,222 loader calls on every save. The memo answers them, so there may be time left to win.

## Run it

`alternate.mjs ROOT SAVES OUT.jsonl`, on Linux. `ROOT` holds two equal installed checkouts (`tree` for Vite, `tree-b` for Rspack), `tools/` with `@rspack/core` 2.3.7, and `composer-tray-component.original.ts`, a copy of the view it saves. It writes into both checkouts, so use throwaway ones. `HOOKS=1` times each Vite hook.
