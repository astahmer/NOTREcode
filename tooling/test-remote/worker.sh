#!/usr/bin/env bash
set -euo pipefail
umask 077

cache=${XDG_CACHE_HOME:-"$HOME/.cache"}/notrecode/test-remote
mkdir -p -- "$cache"
# Take a test slot before the dependency cache, git commit or anything else: a busy host answers at once (exit 75) so the
# coordinator's work queue can give the shard to another worker instead of parking it behind a lander or helper run.
# A host whose lander holds its landing lock (land-git.sh) takes no run: the gate's parallel steps need the whole machine
# (2026-12-18: three gates on cachyos timed out at 125 s per step beside a remote test run).
lander_lock=${NOTRECODE_TEST_REMOTE_LANDER_LOCK:-/tmp/land-git.lock}
if [[ ${NOTRECODE_TEST_REMOTE_TRY_SLOT:-0} = 1 && -r $lander_lock/pid ]]; then
  lander_pid=$(cat -- "$lander_lock/pid" 2>/dev/null || true)
  if [[ $lander_pid =~ ^[0-9]+$ ]] && ps -p "$lander_pid" >/dev/null 2>&1; then
    printf '[remote] busy: a landing gate runs on this host\n' >&2
    exit 75
  fi
fi
# A lander on another host shards its unit tests here too (shard-unit.ts leaves one file per live remote shard, named
# by its shell's pid): that gate's 600 s budget wins over an ad-hoc run, so yield while any of them is alive.
gate_shards=${NOTRECODE_TEST_REMOTE_GATE_SHARDS:-/tmp/land-shard-gates}
if [[ ${NOTRECODE_TEST_REMOTE_TRY_SLOT:-0} = 1 && -d $gate_shards ]]; then
  for marker in "$gate_shards"/*; do
    shard_pid=${marker##*/}
    if [[ $shard_pid =~ ^[0-9]+$ ]] && ps -p "$shard_pid" >/dev/null 2>&1; then
      printf '[remote] busy: a landing gate shard runs on this host\n' >&2
      exit 75
    fi
  done
fi
slots=${NOTRECODE_TEST_REMOTE_SLOTS:-2}
held=0
for slot in $(seq 1 "$slots"); do
  exec 8>"$cache/slot-$slot"
  if flock -n 8; then
    held=1
    break
  fi
  exec 8>&-
done
if [[ $held = 0 ]]; then
  if [[ ${NOTRECODE_TEST_REMOTE_TRY_SLOT:-0} = 1 ]]; then
    printf '[remote] busy: no free slot\n' >&2
    exit 75
  fi
  printf '[remote] %s runs already on this host, waiting for a slot\n' "$slots" >&2
  exec 8>"$cache/slot-$(($$ % slots + 1))"
  flock 8
fi
export CI=1
lock_hash=$(sha256sum pnpm-lock.yaml)
lock_hash=${lock_hash%% *}
# Reusing pnpm's linked layout is safe only for the same toolchain, lockfile and workspace manifests.
fingerprint=$(
  {
    printf '%s\n' "$lock_hash" "$(node -p 'process.version + process.platform + process.arch')" "$(pnpm --version)"
    sha256sum pnpm-workspace.yaml
    find . -name node_modules -prune -o -type f -name package.json -print0 | sort -z | xargs -0 sha256sum
  } | sha256sum
)
archive=$cache/modules-${fingerprint%% *}.tar
exec 9>"$cache/dependencies.lock"
flock 9
# A build killed before its `mv` leaves the temporary archive behind, and nothing else ever collects it. Prune the stale
# ones under this lock, and only them: a direct regular file named exactly `install.` plus the eight characters `mktemp`
# writes, older than twelve hours so a live build keeps its own, never through a symlink, and never outside this cache.
find "$cache" -maxdepth 1 -type f -name 'install.????????' -mmin +720 -delete
if [[ -f "$archive" ]]; then
  printf '[remote] node_modules cache hit (%s)\n' "${lock_hash:0:12}"
  tar -xf "$archive"
  # The tree was built in an earlier run's folder: point pnpm's workspace state here, or the first pnpm a test spawns
  # reinstalls the whole tree under the running files (see workspace-state.ts).
  state=node_modules/.pnpm-workspace-state-v1.json
  if [[ -f $state ]]; then
    node tooling/test-remote/workspace-state.ts "$(pwd -P)" <"$state" >"$state.next"
    mv -- "$state.next" "$state"
  fi
else
  printf '[remote] node_modules cache miss (%s)\n' "${lock_hash:0:12}"
  pnpm install --frozen-lockfile --prefer-offline --store-dir "$cache/store"
  pending=$(mktemp -- "$cache/install.XXXXXXXX")
  trap 'rm -f -- "$pending"' EXIT
  find . -type d -name node_modules -prune -print0 | tar -cf "$pending" --null -T -
  mv -- "$pending" "$archive"
  trap - EXIT
  # Keep just the newest complete linked tree. The pnpm store still deduplicates downloads across lockfiles.
  for previous in "$cache"/modules-*.tar; do
    if [[ "$previous" != "$archive" ]]; then rm -f -- "$previous"; fi
  done
fi
exec 9>&-

# The snapshot never carries history: `.git` and `.jj` are denied names, so a test that asks the VCS for this tree
# (`tooling/cache` reads `git ls-files`, `git status` and `git rev-parse HEAD`) answered `not a git repository` here and
# went red only on the worker. One commit of exactly the files this run sees gives those tests a repository that answers,
# and it is this run's own: no sender history, refs or remotes travel with it. `.git/info/exclude` keeps the installed
# `node_modules` out even in a workspace whose `.gitignore` does not name it.
started_git=$(date +%s)
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  printf '[remote] the snapshot already is a git checkout\n' >&2
elif ! command -v git >/dev/null 2>&1; then
  printf '[remote] no git on this machine: a test that reads the VCS (tooling/cache) will fail here\n' >&2
elif git init -q && printf 'node_modules\n' >.git/info/exclude && git add -A &&
  git -c user.name='notrecode test:remote' -c user.email='test-remote@notrecode.invalid' commit -q -m 'test:remote snapshot'; then
  printf '[remote] a scratch commit holds the tree (%s, %s files, %ss): tests that read the VCS work here\n' \
    "$(git rev-parse --short HEAD)" "$(git ls-files | wc -l | tr -d ' ')" "$(( $(date +%s) - started_git ))" >&2
else
  printf '[remote] a scratch git commit could not be made here: a test that reads the VCS (tooling/cache) will fail\n' >&2
fi

project=$1
shift
if [[ $project = typecheck ]]; then
  # The snapshot carries no history, so there is no change to narrow to: the whole repository, as CI runs it.
  run=(node tooling/typecheck/main.ts --all)
elif [[ $project = preflight ]]; then
  run=(node tooling/preflight/main.ts)
else
  run=(node node_modules/vitest/vitest.mjs run --project "$project" --maxWorkers=2 "$@")
fi
# The shard starts here, not when the coordinator queued it: the wall clock the coordinator enforces starts at this line
# (2026-12-14: a shard waited 31 minutes for a slot and spent its whole wall waiting).
printf '%s\n' '[remote] started' >&2
# Hold this machine awake while the shard runs. The tool that does it is argv, not a shell string, so worker.ts builds the
# prefix and this shell reads its words NUL-separated and runs them in front of vitest. Nothing watches a pid and nothing
# sets a timer: the hold lasts exactly as long as the shard, and the cancel that kills the shard's process group takes the
# inhibitor with it.
# A refused inhibitor exits without running what it wraps, so ask for the same lock once before the shard: over SSH with
# no logind session polkit answers "Access denied", and then the shard runs without the hold instead of failing.
inhibit=$(command -v systemd-inhibit || true)
refused=
if [[ -n $inhibit ]] && ! "$inhibit" --what=sleep:idle --mode=block true 2>/dev/null; then refused=refused; fi
# Read the words with `read`, not `mapfile`: bash 3.2 — macOS `/bin/bash`, which is what the worker-snapshot test hands
# this script — has no `mapfile`, and the whole shard exited 127 on that line there instead of starting.
keep_awake=()
while IFS= read -r -d '' word; do keep_awake+=("$word"); done < <(node tooling/test-remote/worker.ts keep-awake \
  "$inhibit" "$(command -v caffeinate || true)" $refused)
# `set -u` and bash 3.2 refuse `"${keep_awake[@]}"` when the helper named no tool (this host holds no lock), so the plain
# shard is the empty case rather than an expanded empty array.
if [[ ${#keep_awake[@]} -eq 0 ]]; then
  exec "${run[@]}"
fi
exec "${keep_awake[@]}" "${run[@]}"
