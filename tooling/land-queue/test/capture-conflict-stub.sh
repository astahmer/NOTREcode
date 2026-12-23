#!/usr/bin/env bash
# capture-conflict-stub.sh [<land-git.sh>|-]: a capture conflict never refuses a line (2026-12-13: l-no-user-paths-b and l-ghsync-engine
# were refused on 154 `.webp` captures main had retaken under them). The real stage() rebases a line that retook the
# same pictures as main, and one that retook a PNG main had already replaced by its WebP; both stage, the pictures are
# main's, and the line's stamp for that group is dropped so captures:check reads it stale and main retakes it after the
# push (retake-main.ts). A conflict in source code still refuses.
set -u
Q=$(cd "$(dirname "$0")/.." && pwd)
LG=${1:--}; [ "$LG" = - ] && LG=$Q/land-git.sh
export REAL_NODE; REAL_NODE=$(command -v node)
. "$Q/test/warm-lander.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
S=apps/web/artifacts/capture-stamps
git init -q --bare "$T/origin.git"
git init -q -b main "$T/dev" && cd "$T/dev" || exit 1
git remote add origin "$T/origin.git"
mkdir -p apps/web/artifacts/generated "$S" plugins/demo/src/ui
printf 'base-picture' >apps/web/artifacts/scene-demo-1280-dark.webp
printf 'base-png' >apps/web/artifacts/generated/panel-demo-desktop.png
printf 'export const a = 1\n' >plugins/demo/src/ui/view.ts
echo base-hash >"$S/scene.demo.txt"
echo other-hash >"$S/panel.other.txt"
git add -A && git commit -qm base && git push -q origin main
# A line retakes the scene picture and its stamp after changing the view, and retakes the PNG panel picture.
git checkout -q -b line-retake
printf 'export const a = 2\n' >plugins/demo/src/ui/view.ts
printf 'line-picture' >apps/web/artifacts/scene-demo-1280-dark.webp
printf 'line-png' >apps/web/artifacts/generated/panel-demo-desktop.png
echo line-hash >"$S/scene.demo.txt"
git add -A && git commit -qm "feat(demo): a = 2, retaken" && git push -q origin line-retake
# A line whose source conflicts with main stays refused.
git checkout -q main && git checkout -q -b line-source
printf 'export const c = 3\n' >plugins/demo/src/ui/other.ts
git add -A && git commit -qm "feat(demo): a = 3" && git push -q origin line-source
# Meanwhile main retook the same scene on an unchanged view (same stamp, so the stamps file merges without a conflict)
# and replaced the PNG by its WebP.
git checkout -q main
printf 'main-picture' >apps/web/artifacts/scene-demo-1280-dark.webp
git rm -q apps/web/artifacts/generated/panel-demo-desktop.png
mkdir -p apps/web/artifacts/generated && printf 'main-webp' >apps/web/artifacts/generated/panel-demo-desktop.webp
printf 'export const c = 1\n' >plugins/demo/src/ui/other.ts
git add -A && git commit -qm "test(web): retake scene:demo, panels as WebP" && git push -q origin main
git clone -q "$T/origin.git" "$T/clone"
warm_lander_start "$T/lander" || exit 1
(warm_lander "$Q/setup-lander.ts" --config "$T/conf/lander.conf" --clone "$T/clone" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$T/gates" --gate-logs "$T/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv") >/dev/null || exit 1
export LANDER_CONFIG=$T/conf/lander.conf
stage_lines() { # stage_lines <branch>... → the verdicts stage printed, then `MEMBERS <names>`
  LAND_SOURCE_ONLY=1 LAND_W=$T/x/wt LAND_G=$T/gates bash -c '. "$1"; . "$WARM_LANDER_TEST/warm-lander.sh"; lander_quick; shift; stage "$@"; echo "MEMBERS ${MEMBERS[*]}"' _ "$LG" "$@" 2>&1 9>&-
}
W=$T/x/wt
out=$(stage_lines line-retake)
check "a line whose captures conflict with main's retake stages" 'echo "$out" | grep -qx "MEMBERS line-retake"'
check "no CONFLICTS verdict for captures" '! echo "$out" | grep -q CONFLICTS'
check "the conflicted picture is main's" '[ "$(cat "$W/apps/web/artifacts/scene-demo-1280-dark.webp")" = main-picture ]'
check "a PNG the line retook and main deleted stays deleted" '[ ! -e "$W/apps/web/artifacts/generated/panel-demo-desktop.png" ] && [ -z "$(git -C "$W" ls-files apps/web/artifacts/generated/panel-demo-desktop.png)" ]'
check "main's WebP replacement is kept" '[ "$(cat "$W/apps/web/artifacts/generated/panel-demo-desktop.webp")" = main-webp ]'
check "the line's stamp is dropped: the group reads stale until main retakes it" '[ "$(cat "$W/$S/scene.demo.txt")" = base-hash ]'
check "another group's stamp is untouched" '[ "$(cat "$W/$S/panel.other.txt")" = other-hash ]'
check "the line's source change is kept" 'grep -q "a = 2" "$W/plugins/demo/src/ui/view.ts"'
check "the staged tree has no conflict left" '[ -z "$(git -C "$W" diff --name-only --diff-filter=U)" ] && [ -z "$(git -C "$W" status --porcelain)" ]'
out=$(stage_lines line-source)
check "a source conflict still refuses with CONFLICTS" 'echo "$out" | grep -q "^VERDICT agent-imp-line-source CONFLICTS plugins/demo/src/ui/other.ts"'
main_sha=$(git -C "$T/dev" log -1 --format=%h main -- plugins/demo/src/ui/other.ts)
check "a conflict with main names the main commit that changed the file" 'echo "$out" | grep -qF "CONFLICTS plugins/demo/src/ui/other.ts (with main $main_sha)"'
# Two lines of one batch edit the same new file: the second names the first (2026-12-19: a bare file list left the
# refused line's agent guessing which landing it clashed with).
cd "$T/dev" && git checkout -q main
git checkout -q -b line-peer-a && printf 'a\n' >plugins/demo/src/ui/peer.ts && git add -A && git commit -qm a && git push -q origin line-peer-a
git checkout -q main && git checkout -q -b line-peer-b && printf 'b\n' >plugins/demo/src/ui/peer.ts && git add -A && git commit -qm b && git push -q origin line-peer-b
out=$(stage_lines line-peer-a line-peer-b)
check "a conflict only with an earlier batch member is a peer conflict naming that member and the file" 'echo "$out" | grep -qF "VERDICT agent-imp-line-peer-b PEER_CONFLICT plugins/demo/src/ui/peer.ts (with line-peer-a)"'
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
