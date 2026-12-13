# Rename maocode → NOTREcode, phase 2 (the deep rename)

Status: `PREFERRED` plan, landed in code except slices 6 (the one-time `~/.maocode` move) and 10 (scope `@notrecode/*`,
command `notre`, `NOTRECODE_*`, default home `~/.notrecode`); the repository is `astahmer/notrecode`. Owner decision
2026-12-11: the product is NOTREcode (`notrecode` where lower case is needed); row "Product name: NOTREcode" in [09-decisions.md](../09-decisions.md), VISION 1.37.

Phase 1 (`l-z8-rename-brand`, 2026-12-11) changed only what a person reads: README, docs prose, web UI title, sign-in,
setup, about line, CLI help, REPL banner, `mao guide`, `mao installation version`.

## Why a separate phase

About 5 080 tracked files name maocode. Six helpers land lines in parallel, and the owner runs a live installation
(`~/.maocode`, `MAOCODE_HOME`, the `mao` binary, lander checkouts). A one-shot rename conflicts with every line in flight
and can strand live data. So: one slice per concern, each green and landable alone, run while the land queue is quiet
(no helper line open, `qadd` ledger empty), the live-data slices last and only after a backup.

## Inventory (counted 2026-12-11 on main `e00bf215`)

| Concern                    | Size                                                                  | Notes                                                           |
| -------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------- |
| `@maocode/*` package scope | 233 workspace packages, every import                                  | mechanical; lockfile and tsconfig paths regenerate              |
| `MAOCODE_*` env variables  | 289 distinct names                                                    | nixfiles, systemd units, CI and lead tools set some of them     |
| `~/.maocode`, `.maocode/`  | 414 files                                                             | installation home and the per-project config folder             |
| repository URL             | ~40 files (`astahmer/maocode`)                                        | triggers, plugin-manager, fork-sync, ai-accounts, cli, tui, CI… |
| file and directory names   | `tooling/antislop/maocode`, `maocode.json`                            | ACP registry entry, pack/profile `format: "maocode.*"` ids      |
| stored formats             | `maocode.pack`, `maocode.profile`, …                                  | `format` literals inside exported files                         |
| agent and skill ids        | default agent id `maocode`, skill `verify-maocode`                    | shown in the UI ("Queue for maocode")                           |
| plugin UI text             | Update maocode panel, host "maocode on this machine", op descriptions | regenerate `builtin-operations.gen.ts`                          |

## Ordered slices

Each slice: one revision line, focused checks plus `typecheck:all`, `regen --check`, `docs:check` on cachyos, queued
alone. Slices 1–4 touch no live data and can land any day the queue is quiet; 5–8 need the owner present.

1. **Visible plugin text and descriptions.** Operation descriptions, panel titles (Update NOTREcode), host-monitor scope
   label, process/terminal error strings, the default agent's display name (id stays). Regenerate gen files and features
   maps; retake the touched captures. No identifier changes.
2. **Stored format ids.** `maocode.pack` → `notrecode.pack`, `maocode.profile`, `maocode.threads.export`,
   `maocode.catalog.json`, ACP registry id. Pre-release rule: no alias; migrate every fixture and caller in the slice.
   Owner check: any exported file outside the repo the owner wants to keep importable? If yes, one reader for both.
3. **Package scope** `@maocode/*` → `@notrecode/*`. One codemod (imports, `package.json` names and deps, tsconfig paths,
   knip/lint caps keyed by package, `pnpm install` to rewrite the lockfile). Biggest diff, purely mechanical: run it only
   with zero lines in flight, land first in the window, then every helper rebases (`jj rebase`, conflicts are imports).
4. **File and directory names.** `tooling/antislop/maocode`, registry files, `verify-maocode` skill (and
   `tooling/agents-md` list), artifact dir names only where code reads them.
5. **Environment variables.** `MAOCODE_*` → `NOTRECODE_*`. The code reads only the new names. In the same window update
   every setter: nixfiles (`hosts/*`, `modules/*`), systemd units written by `mao serve install`, CI workflows and
   `.github/scripts`, lead tools (`lead-tools/*.ts|sh`), `deploy/`, docs. A grep for `MAOCODE_` across repo, nixfiles and
   lead-tools must come back empty before landing.
6. **Home directory and its one-time migration.** Default home `~/.notrecode`, project folder `.notrecode/`. Migration
   runs once at boot when the new home is missing and the old one exists:
   1. stop: refuse while a server, supervisor or lander holds the old home (its lock/pid files), naming the command to
      stop it;
   2. back up: `~/.maocode` → `~/.maocode.backup-<date>.tar.zst`, verify the archive lists, keep it (never deleted by
      the migration);
   3. move: same-filesystem `rename` of the directory (atomic, no copy), then write `~/.maocode` → `~/.notrecode`
      symlink only if the owner wants old tools to keep working one release;
   4. rewrite absolute paths stored inside (SQLite rows, `config.json`, plugin locks, worktree paths) in one transaction,
      dry-run first (destructive-call rule: preview without the opt-in);
   5. prove: `mao doctor` on the new home, thread count and last message equal before and after.
   Rehearse on a copy of the owner's home on a scratch path first; never on the live one in a test.
7. **Binary.** `notre` replaces `mao`, no alias (owner, 2026-12-11).
8. **GitHub repository** (`gh repo rename notrecode`, run by the owner, never by an agent). GitHub redirects the old
   URL for git and web, so nothing breaks the same day; afterwards update every hardcoded place:
   1. git remotes: every checkout and jj workspace root (`~/dev/maocode`, `~/dev/maocode-main`, the lander's clone on
      m1-perso, cachyos `~/fleet` copies, emi);
   2. code: `apps/cli/src/lkg/swap.ts` (`defaultReleaseRepository`), `releases.trust.repository` default,
      fork-sync, triggers, plugin-manager update checks, ai-accounts, web-tools fixtures, docs site `social`/`forgeUrl`,
      `package.json` repository field;
   3. CI: `.github/workflows/*`, `tooling/ci-provider`, `tooling/ci-circleci` (project slug), `deploy/ci-runner`,
      release attestations (`gh attestation verify` names the repo: old releases verify against the old name);
   4. machines: nixfiles `hosts/cachyos` GitHub runner `url`, `modules/ssh.nix` `github.com-maocode` alias and the
      deploy key name, `hosts/macbook` checkout paths;
   5. lead tools: `deploy-lander.ts`, `land*.sh`, `qadd.ts`, `precheck-line.ts` and the rest that name paths or URLs.
9. **Local paths and memory** (owner's machines, no repo change): `~/dev/maocode` and `~/dev/maocode-threads` checkout
   names, DSH memory project dirs (`~/.dsh/plugins/memory/projects/Users-astahmer-dev-maocode*`: keyed by path, so a
   moved checkout starts a new memory project unless the dir is renamed with it), `~/.agents/skills` copies, CircleCI and
   Turbo cache team names (`MAOCODE_CACHE_TEAM` default `maocode`). Optional; can stay forever.
10. **Plans history.** Not rewritten (golden rule 17); a note at the top of `plans/README.md` says plans before
    2026-12-11 call the product maocode.

## Owner answers (2026-12-11 23:54)

1. Binary: `notre` replaces `mao`, no alias.
2. Home: one-time move `~/.maocode` → `~/.notrecode` after a backup, no symlink.
3. Env vars: `NOTRECODE_*`.
4. Repo rename: last, by the owner; done, the remote is `astahmer/notrecode`.
5. Checkout and memory paths (`~/dev/maocode*`): last, by the owner.

## Resume here

Left: slice 6 (the one-time `~/.maocode` → `~/.notrecode` move, not in code), slice 10 (`plans/README.md` has no note
yet) and slice 9 on the owner's machines.
