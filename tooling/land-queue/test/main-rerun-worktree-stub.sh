#!/usr/bin/env bash
# main-rerun-worktree-stub.sh [<land-git.sh>]: the main rerun (the worktree of origin/main the gate uses to decide
# whether a red is new) never trusted a directory it could not answer for. 2026-12-14: LANDER_MAIN_WT was a plain
# directory (no .git), `[ -d "$MW" ]` skipped the add, `git checkout` printed `fatal: not a git repository`, no
# main-rerun.log was written, and two reds that main had already fixed were reported new on two lines. A worktree the
# clone cannot answer for is now removed and added again. Pass a path to check an older lander: every repair case fails
# against the script before the clause.
set -u
LG=${1:-$(cd "$(dirname "$0")/.." && pwd)/land-git.sh}
SETUPDIR=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export W=$T/work
git init -q -b main "$W" && cd "$W" || exit 1
mkdir -p apps/web/test && : >apps/web/test/shell-regions.system.test.ts && printf 'base\n' >README && git add -A && git commit -qm 'recorded run'
MAIN=$(git rev-parse HEAD)
git update-ref refs/remotes/origin/main "$MAIN"
mkdir -p "$T/x/gates" "$T/bin"
# The one system file main-check cannot answer for: only the rerun on main can.
FILE=apps/web/test/shell-regions.system.test.ts
TEST='the shell draws its regions'
# `node base-reds-main.ts … <files>` is asked first and knows nothing; `pnpm install` and the shard answer for the rest.
# The lander's log parsers (`lander-main.ts`) are the real node.
printf '#!/usr/bin/env bash\ncase "$1" in *lander-main.ts) exec %s "$@" ;; esac\nfor a in "$@"; do case "$a" in *.test.ts) echo "unknown $a" ;; esac; done\nexit 0\n' "$(command -v node)" >"$T/bin/node"
cat >"$T/bin/pnpm" <<EOF
#!/usr/bin/env bash
case "\$*" in *vitest*) printf ' × |system| %s > %s (1 test | 1 failed) 9ms\\n⎯⎯⎯ Failed Tests 1 ⎯⎯⎯\\n FAIL  |system| %s > %s\\n Test Files  1 failed (1)\\n' "$FILE" "$TEST" "$FILE" "$TEST" ;; esac
exit 0
EOF
chmod +x "$T/bin/"*
node "$SETUPDIR/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/wt" --main-wt "$T/mainwt" \
  --gates "$T/x/gates" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$T/x/map"
# A plain directory, the shape production had: it exists, but no git command can run in it.
mkdir -p "$T/mainwt" && : >"$T/mainwt/stale-marker"
printf '%s > %s\n' "$FILE" "$TEST" >"$T/x/gates/system.failing"
rerun() { (PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 bash -c '. "$1"; known_reds "$2"' _ "$LG" "$T/x/gates/system.failing" >"$T/out" 2>&1); }

rerun
check "a main-rerun worktree that is no git checkout is replaced, and the rerun writes its log" '[ -s "$T/x/gates/main-rerun.log" ]'
check "the repair says why it replaced it" 'grep -q "not a usable git checkout" "$T/out"'
check "the worktree is a usable checkout of main again" 'git -C "$T/mainwt" rev-parse --verify -q HEAD >/dev/null'
check "the run on main checks its file and records the red, instead of calling it new" 'grep -qx "checked $FILE" "$T/x/known-reds.txt" && grep -q "^red $FILE > $TEST" "$T/x/known-reds.txt"'
check "the marker of the stale directory is gone with it" '[ ! -e "$T/mainwt/stale-marker" ]'

# A registration the clone pruned leaves a .git gitfile behind: every git command there answers
# `fatal: gitfile does not point to a valid repository`, and the directory must go the same way.
rm -rf "$T/mainwt"; git -C "$W" worktree add -q -f --detach "$T/mainwt" "$MAIN"; rm -rf "$W/.git/worktrees/mainwt"
check "the second fixture is the dangling gitfile" '! git -C "$T/mainwt" rev-parse --is-inside-work-tree >/dev/null 2>&1'
rm -f "$T/x/gates/main-rerun.log"; : >"$T/x/known-reds.txt"
rerun
check "a dangling gitfile is replaced too" 'git -C "$T/mainwt" rev-parse --verify -q HEAD >/dev/null && [ -s "$T/x/gates/main-rerun.log" ]'

# A package main deleted keeps its ignored node_modules behind, and a test that checks the package is gone passed in the
# main rerun (seq 3020 deleted plugins/observability; feature-map.test.ts passed on main there, and 3004 took the blame).
printf 'node_modules\n' >"$W/.gitignore" && mkdir -p "$W/plugins/gone/src" && printf 'export {}\n' >"$W/plugins/gone/src/index.ts"
git -C "$W" add -A && git -C "$W" commit -qm 'a plugin' && git -C "$W" update-ref refs/remotes/origin/main HEAD
git -C "$T/mainwt" checkout -q -f --detach "$(git -C "$W" rev-parse HEAD)" && mkdir -p "$T/mainwt/plugins/gone/node_modules/dep" && : >"$T/mainwt/plugins/gone/node_modules/dep/index.js"
git -C "$W" rm -rq plugins/gone && git -C "$W" commit -qm 'the plugin deleted' && git -C "$W" update-ref refs/remotes/origin/main HEAD
rm -f "$T/x/gates/main-rerun.log"; : >"$T/x/known-reds.txt"
rerun
check "a package main deleted leaves no folder in the main rerun checkout" '[ -s "$T/x/gates/main-rerun.log" ] && [ "$(git -C "$T/mainwt" rev-parse HEAD)" = "$(git -C "$W" rev-parse HEAD)" ] && [ ! -e "$T/mainwt/plugins/gone" ]'

# The clone is never a worktree to replace: that would delete the lander's fetch target.
rm -rf "$T/mainwt"; : >"$T/out"
(PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 bash -c '. "$1"; ensure_worktree "$2" origin/main' _ "$LG" "$W" >"$T/out" 2>&1)
check "a main_check_wt that names the clone is refused, and the clone survives" 'grep -q "refusing to replace the lander clone" "$T/out" && [ -d "$W/.git" ]'

[ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out"; cat "$T/out"; echo "--- kr"; cat "$T/x/known-reds.txt" 2>/dev/null; }
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
