#!/usr/bin/env bash
# rerun-alone-stub.sh [<land-git.sh>]: drives tooling/land-shard/rerun-alone.ts and the lander's own `triage` (sourced
# with LAND_SOURCE_ONLY=1) against a scratch fleet: `ssh`, `rsync` and `pnpm` are stubs on PATH, each host a directory
# with its load, and vitest's answer per host and file comes from a rules file. The loaded lander must not rerun a
# failure; a test that passes on the least-loaded host is a flake, one that fails on two hosts is new red, and the
# verdict line says where it reran.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
RA=$HERE/rerun-alone.ts
LG=${1:-$HERE/../land-queue/land-git.sh}
LG=$(cd "$(dirname "$LG")" && pwd)/$(basename "$LG")
S=$(mktemp -d "${TMPDIR:-/tmp}/rerun-alone.XXXXXX"); trap 'rm -rf "$S"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
unset FAKE_HOST
mkdir -p "$S/bin" "$S/hosts" "$S/tree"
export FAKE_ROOT=$S RERUN_LOCAL_LOAD=9 SHARD_HOSTS_FILE=$S/hosts.tsv SHARD_REMOTE_ROOT=fleet/ci

cat >"$S/bin/ssh" <<'EOF'
#!/usr/bin/env bash
while [ $# -gt 0 ]; do case $1 in -n) shift ;; -o | -p) shift 2 ;; *) break ;; esac; done
target=$1; shift; home=$FAKE_ROOT/hosts/$target
[ -f "$home/load" ] || exit 255
case "$*" in *loadavg*) echo "$(cat "$home/load") 20"; exit 0 ;; esac
cd "$home" && FAKE_HOST=$(cat "$home/name") HOME=$home bash -c "$*"
EOF
cat >"$S/bin/rsync" <<'EOF'
#!/usr/bin/env bash
args=(); while [ $# -gt 0 ]; do case $1 in -e | --exclude) shift 2 ;; -*) shift ;; *) args+=("$1"); shift ;; esac; done
src=${args[0]}; dest=${args[1]}
case $dest in *:*) t=${dest%%:*}; [ -f "$FAKE_ROOT/hosts/$t/load" ] || exit 255; dest=$FAKE_ROOT/hosts/$t/${dest#*:} ;; esac
mkdir -p "$dest" && cp -Rf "$src"/. "$dest"/
EOF
cat >"$S/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
[ "$1" = install ] && exit 0
host=${FAKE_HOST:-local}; files=()
[ -e "$FAKE_ROOT/dies-$host" ] && { echo "Killed"; exit 137; }; for a in "$@"; do case $a in *.test.ts) files+=("$a") ;; esac; done
echo "$host ${files[*]}" >>"$FAKE_ROOT/calls"
reds=()
for f in "${files[@]}"; do
  if grep -qxF "$host $f" "$FAKE_ROOT/rules" 2>/dev/null; then echo " ❯ |unit| $f (1 test | 1 failed) 3ms"; reds+=("$f"); else echo " ✓ |unit| $f (1 test) 3ms"; fi
done
red=${#reds[@]}
# vitest names a red only in its failure summary, opened by the header the lander's parser reads.
[ "$red" = 0 ] || { echo "⎯⎯⎯ Failed Tests $red ⎯⎯⎯"; for f in "${reds[@]}"; do echo " FAIL  |unit| $f > it works"; done; }
echo " Test Files  $red failed | $((${#files[@]} - red)) passed (${#files[@]})"
[ "$red" = 0 ]
EOF
# The stub's "remote" shells run here: a macOS host has no coreutils `timeout`, which every Linux fleet host has.
command -v timeout >/dev/null || printf '#!/usr/bin/env bash\nshift\nexec "$@"\n' >"$S/bin/timeout"
chmod +x "$S/bin/"*
export PATH=$S/bin:$PATH
host() { mkdir -p "$S/hosts/$2"; echo "$1" >"$S/hosts/$2/name"; [ -n "${3:-}" ] && echo "$3" >"$S/hosts/$2/load"; }
host wsl-box wsl-box@wsl-box 2; host build-box me@build-box 1
printf '# name target port cores max-workers speed\nm1 local 22 10 4 4.8\nwsl-box wsl-box@wsl-box 2222 16 8 1.2\nbuild-box me@build-box 22 12 10 1.0\n' >"$S/hosts.tsv"

# 1. A file red only on the loaded lander passes on the least-loaded host (build-box, 1/12) and is not rerun anywhere else.
echo "local a.test.ts" >"$S/rules"; : >"$S/calls"
out=$(node "$RA" "$S/tree" "$S/r1.log" a.test.ts); rc=$?
check "a lander-only failure passes alone: exit 0" '[ "$rc" = 0 ]'
check "it reran on the least-loaded host, build-box" '[ "$out" = "RERAN build-box" ]'
check "the lander ran nothing" '! grep -q "^local" "$S/calls"'
check "the answer log names no failing test" '! grep -q FAIL "$S/r1.log"'

# 2. A file red everywhere fails on two hosts; the second try runs only what the first left red.
printf 'build-box b.test.ts\nwsl-box b.test.ts\nlocal b.test.ts\n' >"$S/rules"; : >"$S/calls"
out=$(node "$RA" "$S/tree" "$S/r2.log" a.test.ts b.test.ts); rc=$?
check "red on every try: exit 1" '[ "$rc" = 1 ]'
check "two tries, least loaded first" '[ "$out" = "RERAN build-box,wsl-box" ]'
check "the second try ran only the file still red" 'grep -qx "wsl-box b.test.ts" "$S/calls"'
check "the answer names the test red on both" 'grep -q "FAIL  |unit| b.test.ts > it works" "$S/r2.log"'

# 3. An unreachable host is skipped, not counted as a try.
rm "$S/hosts/me@build-box/load"; echo "local a.test.ts" >"$S/rules"; : >"$S/calls"
out=$(node "$RA" "$S/tree" "$S/r3.log" a.test.ts); rc=$?
check "build-box unreachable: wsl-box reruns it" '[ "$rc" = 0 ] && echo "$out" | grep -q "^RERAN wsl-box"'

# 4. No host completes a run: exit 75 and a log naming no test, so the caller keeps every failure.
rm "$S/hosts/wsl-box@wsl-box/load"; printf 'm1 local 22 10 4 4.8\n' >"$S/hosts-local.tsv"
touch "$S/dies-local"
out=$(SHARD_HOSTS_FILE=$S/hosts-local.tsv node "$RA" "$S/tree" "$S/r4.log" a.test.ts); rc=$?
rm "$S/dies-local"
check "no completed run: exit 75" '[ "$rc" = 75 ]'
check "and the log names no test" '! grep -q FAIL "$S/r4.log"'
host wsl-box wsl-box@wsl-box 2; host build-box me@build-box 1

# 5. The lander's triage: a flake passes, a real red refuses, and both say where they reran.
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
git init -q --bare "$S/origin.git"; git init -q -b main "$S/w" && cd "$S/w" || exit 1
touch a.test.ts b.test.ts && git add -A && git commit -qm base && git remote add origin "$S/origin.git" && git push -q origin main && git fetch -q origin
node "$(dirname "$LG")/setup-lander.ts" --config "$S/lander.conf" --clone "$S/w" --wt "$S/w" --main-wt "$S/main" --gates "$S/g" \
  --gate-logs "$S/logs" --test-map "$S/map" --known-reds "$S/home/fleet/known-reds.txt" --flakes "$S/home/fleet/flakes.txt" \
  --gates-file "$S/gates.jsonl" --shard-hosts "$S/hosts.tsv" --shard-remote-root fleet/ci >/dev/null
export LANDER_CONFIG=$S/lander.conf
mkdir -p "$S/home/fleet"; printf 'main %s now\nchecked *\n' "$(git rev-parse origin/main)" >"$S/home/fleet/known-reds.txt"
triage_run() { # triage_run <rules> → TESTNOTE / rc / new / flakes
  printf '%s' "$1" >"$S/rules"; rm -rf "$S/g"; mkdir -p "$S/g"
  printf '⎯⎯⎯ Failed Tests 2 ⎯⎯⎯\n FAIL  |unit| a.test.ts > it works\n FAIL  |unit| b.test.ts > it works\n Test Files  2 failed (2)\n' >"$S/g/tests.log"; echo 1 >"$S/g/tests.rc"
  HOME=$S/home LAND_SOURCE_ONLY=1 LAND_G=$S/g LAND_RERUN_ALONE=$RA LAND_KNOWN_FLAKES=off bash -c ". '$LG'; MEMBERS=(line-x); TESTNOTE=''; triage tests >/dev/null; echo \"NOTE=\$TESTNOTE\"; echo \"RC=\$(cat \$G/tests.rc)\"; echo \"LINE=\$(lander red-line tests \$G)\"" 2>&1
}
out=$(triage_run $'local a.test.ts\nlocal b.test.ts\n')
check "lander-only failures pass the gate" 'echo "$out" | grep -qx "RC=0"'
check "the verdict note says where they passed alone" 'echo "$out" | grep -q "tests: FLAKY 2 passed alone on build-box"'
check "the flakes are written down" '[ "$(grep -c "line=line-x" "$S/home/fleet/flakes.txt")" = 2 ]'
out=$(triage_run $'local a.test.ts\nlocal b.test.ts\nbuild-box b.test.ts\nwsl-box b.test.ts\n')
check "a test red on both rerun hosts keeps the gate red" 'echo "$out" | grep -qx "RC=1"'
check "only that test is new red" '[ "$(cat "$S/g/tests.new")" = "b.test.ts > it works" ]'
check "the refusal can name both rerun hosts" 'echo "$out" | grep -q "^LINE=.*reran alone on build-box,wsl-box"'
# Without a config, both helpers stop as a host failure that names setup-lander.ts, never a guessed home folder.
out=$(env -u SHARD_HOSTS_FILE -u SHARD_REMOTE_ROOT -u LANDER_CONFIG node "$RA" "$S/tree" "$S/r9.log" a.test.ts); rc=$?
check "rerun-alone without a hosts file: rc 75, names setup-lander.ts" '[ $rc = 75 ] && echo "$out" | grep -q "RERAN none (missing config: .*setup-lander.ts"'
out=$(env -u SHARD_REMOTE_ROOT -u LANDER_CONFIG node "$RA" "$S/tree" "$S/r10.log" a.test.ts); rc=$?
check "rerun-alone with a remote host and no remote root: rc 75" '[ $rc = 75 ] && echo "$out" | grep -q "no SHARD_REMOTE_ROOT"'
env -u SHARD_HOSTS_FILE -u SHARD_REMOTE_ROOT -u LANDER_CONFIG node "$HERE/shard-unit.ts" "$S/tree" "$S/su" >/dev/null 2>&1; rc=$?
check "shard-unit without a config: rc 75 and the note names setup-lander.ts" '[ $rc = 75 ] && grep -q "missing config: no SHARD_HOSTS_FILE.*setup-lander.ts" "$S/su/shards.note"'
[ "${STUB_DEBUG:-0}" = 1 ] && echo "$out"
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
