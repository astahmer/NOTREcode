#!/usr/bin/env bash
# deferred-system-stub.sh <main-check entry>: the system files landing gates left out run on main after the push, once, on
# a lander with no gate, and give way to a gate that starts (main-check.ts --deferred-system, deferred-system.sh). Two
# fake landers behind a fake ssh that runs each script here for real: real git, real clones, a fake pnpm that answers for
# vitest. deferred-system.system.test.ts drives it.
set -u
MC=${1:?pass the main-check entry}
Q=$(cd "$(dirname "$0")/.." && pwd); ROOT=$(cd "$Q/../.." && pwd)
T=$(cd "$(mktemp -d)" && pwd -P); GATE=""
trap '[ -n "$GATE" ] && kill $GATE 2>/dev/null; rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); tail -n 25 "$T/out" | sed 's/^/     | /'; fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
REAL_NODE=$(command -v node)
git init -q --bare "$T/origin.git"; git init -q -b main "$T/src"
mkdir -p "$T/src/tooling/land-queue" "$T/src/tooling/cache" "$T/src/tooling/quarantine" "$T/src/verification/acceptance/test" "$T/src/s" "$T/src/x" "$T/bin" "$T/behave" "$T/fleet/main-system"
cp "$Q/land-git.sh" "$Q/deferred-system.sh" "$Q/give-way.sh" "$Q/orphan-sweep.ts" "$T/src/tooling/land-queue/"
: >"$T/src/tooling/cache/main.ts"
for f in green red flaky slow other later old shaky nowhere quoting yield; do : >"$T/src/s/$f.system.test.ts"; done
for f in near cached other; do : >"$T/src/x/$f.test.ts"; done
for f in proof long; do : >"$T/src/verification/acceptance/test/$f.system.test.ts"; done
echo '{ "entries": [{ "file": "s/shaky.system.test.ts" }] }' >"$T/src/tooling/quarantine/quarantine.json"
commit() { git -C "$T/src" add -A; git -C "$T/src" commit -q --allow-empty -m "$1"; git -C "$T/src" rev-parse HEAD; }
push() { git -C "$T/src" push -q "$T/origin.git" main; }
ONE=$(commit one); TWO=$(commit two); push
git init -q --bare "$T/push.git" && git -C "$T/push.git" remote add origin "$T/origin.git"

cat >"$T/bin/ssh" <<EOS
#!/usr/bin/env bash
for last; do :; done
case " \$* " in *" down "*) exit 255 ;; esac
printf '%s\n' "\$*" >>"$T/ssh-calls"
exec bash -c "\$last"
EOS
# vitest: each file does what behave/<name> says (green when unset). `hold` waits in a child until it is killed. A file
# its --project does not collect gets vitest's real answer, colours included.
cat >"$T/bin/pnpm" <<EOS
#!/usr/bin/env bash
[ "\$1" = install ] && { [ ! -e "$T/no-install" ]; exit; }
for f; do :; done
name=\${f##*/}; name=\${name%%.*}
echo "\${NOTRECODE_HEAVY_QUEUE:-on}" >>"$T/queue"
echo "\$(basename "\$(dirname "\$PWD")") \$name" >>"$T/runs"
does=\$(cat "$T/behave/\$name" 2>/dev/null)
project=unit; case \$f in *.system.test.ts) project=system ;; esac; case \$f in verification/acceptance/*) project=acceptance ;; esac
case "\$name \$*" in shaky*|nowhere*) project=none ;; esac
case " \$* " in *" --project \$project "*) ;; *)
  printf '\n RUN  v5\n\n\033[31mNo test files found, exiting with code 1\n\033[39m\nfilter: %s\n' "\$f"; exit 1 ;;
esac
[ "\$does" = flaky ] && { does=red; echo green >"$T/behave/\$name"; }
case \$does in
  red) printf ' ❯ |system| %s (1 test | 1 failed) 3ms\n   ❯ group (1)\n     × breaks 1ms\n\n⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯\n\n FAIL  |system| %s > group > breaks\n\n Test Files  1 failed (1)\n' "\$f" "\$f"; exit 1 ;;
  quotes) printf '\n RUN  v5\n\nNo test files found, exiting with code 1\n FAIL  |system| %s > group > breaks\n\n Test Files  1 failed (1)\n' "\$f"; exit 1 ;;
  hold) sleep 300 & echo \$! >"$T/held.pid"; mv "$T/held.pid" "$T/held"; wait ;;
esac
for arg; do case \$arg in --outputFile.json=*) printf '{"testResults":[{"name":"%s/%s","startTime":1000,"endTime":3500}]}' "\$PWD" "\$f" >"\${arg#*=}" ;; esac; done
echo " ✓ |system| \$f (1 test) 3ms"
EOS
cat >"$T/bin/node" <<EOS
#!/usr/bin/env bash
case "\$1" in
  *lander-main.ts) [ "\$2" = failing-ids ] || exit 0; shift; exec "$REAL_NODE" "$ROOT/plugins/integration-queue/src/lander-main.ts" "\$@" ;;
  *system-plan-main.ts) shift; exec "$REAL_NODE" "$Q/system-plan-main.ts" "\$@" ;;
  *orphan-sweep.ts) shift; exec "$REAL_NODE" "$Q/orphan-sweep.ts" "\$@" ;;
  tooling/cache/main.ts)
    shift
    echo "\$*" >>"$T/cache-calls"
    files=(); plan=0
    for a in "\$@"; do case "\$a" in --plan) plan=1 ;; *.test.ts) files+=("\$a") ;; esac; done
    if [ "\$plan" = 1 ]; then
      # A shape the store itself never gives: the file says what it answers instead.
      [ -f "$T/plan-shape" ] && { cat "$T/plan-shape"; exit 0; }
      out='{"task":"vitest","files":'"\${#files[@]}"',"hits":0,"missFiles":['; first=1
      for f in "\${files[@]}"; do
        if grep -qxF "\$f" "$T/cached" 2>/dev/null; then continue; fi
        [ "\$first" = 1 ] || out="\$out,"
        out="\$out\"\$f\""; first=0
      done
      echo ' Test Files  1 total'
      echo "\$out]}"
      exit 0
    fi
    exec pnpm exec vitest run --project unit --maxWorkers=1 "\${files[0]}" ;;
esac
exec "$REAL_NODE" "\$@"
EOS
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$@" >>"%s/mail"\n' "$T" >"$T/bin/notre"
chmod +x "$T/bin/"*
hosts=()
for h in one two; do
  L=$T/$h; mkdir -p "$L/state" "$L/lock"; git clone -q "$T/origin.git" "$L/clone"
  node "$Q/setup-lander.ts" --config "$L/lander.conf" --clone "$L/clone" --wt "$L/wt" --main-wt "$L/main-wt" --gates "$L/gates" \
    --gate-logs "$L/logs" --test-map "$L/map" --known-reds "$L/state/known-reds.txt" --flakes "$L/state/flakes.txt" \
    --gates-file "$L/state/gates.jsonl" --shard-hosts "$L/hosts.tsv" --path "$T/bin" >/dev/null
  echo "SHARD_LAND_LOCK=$L/lock" >>"$L/lander.conf"
  mkdir -p "$L/map"; echo '{"projects":{"unit":{"files":{"x/near.test.ts":{"duration":4000},"x/cached.test.ts":{"duration":4000},"x/other.test.ts":{"duration":5000}}}}}' >"$L/map/results.json"
  hosts+=(--host "$h,ssh=$h,config=$L/lander.conf")
done
node "$Q/setup-lander.ts" --queue --config "$T/landq.conf" --fleet "$T/fleet" --state "$T/state" --repo "$T/push.git" --checkout "$T/fleet" \
  --main-check "$MC" --main-check-wt "$T/mc-wt" --main-check-out "$T/mc-out" --main-check-leads thread:lead --main-check-notify "$T/notify" \
  --never rest "${hosts[@]}" --host "rest-box,ssh=rest,config=$T/one/lander.conf" --host "down,ssh=down,config=/none" >/dev/null
D=$T/fleet/main-check/system-deferred
: >"$T/cached"
echo 'main_check_hold_until=2999-01-01T07:00' >>"$T/landq.conf"
echo 'main_check_deferred_seconds=1000000' >>"$T/landq.conf"
defer() { # defer <host> <sha> <branch> <kind=name>...: the list land-git.sh leaves on its lander
  local f=$T/$1/state/system-deferred/$2 e p; mkdir -p "${f%/*}"; printf 'branch\t%s\n' "$3" >"$f"
  for e in "${@:4}"; do p=${e#*=}; case "$p" in */*) ;; *) p="s/$p.system.test.ts" ;; esac; printf '%s\t%s\n' "${e%=*}" "$p" >>"$f"; done
}
go() { local conf=${1:-$T/landq.conf}; : >"$T/runs"; (cd "$T/fleet" && PATH="$T/bin:$PATH" LANDQ_CONFIG="$conf" bash "$MC" --deferred-system >"$T/out" 2>&1); }
gate() { sleep 300 & GATE="$GATE $!"; echo $! >"$T/$1/lock/pid"; }
ungate() { rm -f "$T/one/lock/pid" "$T/two/lock/pid"; }
ran() { [ "$(sort "$T/runs" | tr '\n' ' ')" = "$1" ]; }
until_file() { local i; for i in $(seq 300); do [ -e "$1" ] && return 0; sleep 0.1; done; return 1; }

# 1. Two landings left files out; a third commit never reached main (its gate lost the push).
LOST=$(commit lost)
echo red >"$T/behave/red"; echo flaky >"$T/behave/flaky"
defer one "$ONE" line/a reached=green own=red; defer two "$TWO" line-b own=green cut=flaky; defer one "$LOST" line-c own=later
go
check "each green run leaves its time in that lander's book, by the file's own name" 'grep -q "^s/green.system.test.ts	2500$" "$T/fleet/system-durations.tsv" && grep -q "^s/flaky.system.test.ts	2500$" "$T/fleet/system-durations.tsv"'
check "each file runs once, own files first, a failed one twice, all on one lander" 'ran "one flaky one flaky one green one red one red " && [ "$(head -1 "$T/runs")" != "one flaky" ]'
check "the lists left both landers, and nothing waits here" '[ -z "$(ls "$T/one/state/system-deferred" "$T/two/state/system-deferred" | grep -E "^[0-9a-f]{40}$")" ] && [ ! -e "$D/$ONE" ] && [ ! -e "$D/$TWO" ]'
check "no run waits in the host's queue for heavy runs: one that found no slot ended with 75 and was told as red" '[ "$(sort -u "$T/queue")" = off ]'
check "the deferred run goes on while main_check_hold_until holds the full run" 'grep -q "^main_check_hold_until=2999" "$T/landq.conf" && grep -q "one green" "$T/runs" && ! grep -q "held until" "$T/out"'
check "a red is told to the lead, with the landing that left the file out and no other" 'grep -q "^thread:lead$" "$T/mail" && grep -q "s/red.system.test.ts > group > breaks" "$T/mail" && grep -q "${ONE:0:12} line/a: s/red.system.test.ts" "$T/mail" && ! grep -q "line-b" "$T/mail"'
check "the notify log gets its line, a flaky file does not" 'grep -q "MAIN-RED (deferred) s/red.system.test.ts" "$T/notify" && ! grep -q flaky "$T/notify"'
check "a list whose commit is not on main waits and does not run" '[ -s "$D/unlanded/$LOST" ] && ! grep -q later "$T/runs"'
check "a lander that does not answer is named, a resting one is never asked" 'grep -q "WARNING down did not answer" "$T/out" && ! grep -q "rest-box" "$T/out"'
rm -f "$T/mail"; go
check "a second start runs nothing again" 'ran ""'
defer one "$TWO" line-d own=red; go
check "a red already told is not told again" 'ran "one red one red " && [ ! -e "$T/mail" ]'
push; echo green >"$T/behave/red"; defer one "$TWO" line-d own=red; go
check "once the commit reaches main its list runs, and a file that passes is no longer red" 'grep -q "one later" "$T/runs" && [ ! -s "$D/reds.txt" ]'

# 2. A landing always goes first.
gate one; gate two; defer one "$ONE" line-a own=slow reached=other; go
check "every lander gates: nothing runs and the waiting files are named" 'ran "" && grep -q "2 file(s) wait for a lander with no gate: s/slow.system.test.ts, s/other.system.test.ts" "$T/out" && [ -s "$D/$ONE" ]'
ungate; echo hold >"$T/behave/slow"; rm -f "$T/held"
go & run=$!
until_file "$T/held"; HELD=$(cat "$T/held")
(cd "$T/fleet" && PATH="$T/bin:$PATH" LANDQ_CONFIG="$T/landq.conf" bash "$MC" --deferred-system >"$T/out-second" 2>&1)
others=$T/.cache/notrecode/test-remote/detached/other-workers
check "a left-over run counts as one worker of its host while it runs" '[ "$(cat "$others/"* 2>/dev/null)" = 1 ]'
check "a second start beside a live run leaves its turn to that one" 'grep -q "another run holds" "$T/out-second"'
t0=$SECONDS; gate one; rm -f "$T/held"; echo green >"$T/behave/slow"; wait "$run"
check "a gate that starts stops the running file within seconds, its children too" '[ $((SECONDS - t0)) -lt 25 ] && ! kill -0 "$HELD" 2>/dev/null'
check "the rest then runs on the free lander, the interrupted file last" '[ "$(tr "\n" " " <"$T/runs")" = "one slow two other two slow " ] && [ ! -e "$D/$ONE" ]'
check "and no longer once it has ended" '[ -d "$others" ] && [ -z "$(ls "$others")" ]'
ungate

# 3. Failures keep the list.
mkdir -p "$D/.lock"; echo 99999999 >"$D/.lock/pid"; : >"$T/no-install"; defer two "$TWO" line-e own=other; go
check "a lock whose holder is gone is cleared; an install that fails keeps the list and says why" 'ran "" && grep -q "WARNING the run on one did not finish (pnpm install failed" "$T/out" && [ -s "$D/$TWO" ] && [ ! -e "$D/.lock" ]'
rm -f "$T/no-install"; go
check "it then pauses instead of failing every minute" 'ran "" && grep -q "paused after a run that failed on its host" "$T/out"'
MAIN_CHECK_IGNORE_PAUSE=1 go
check "the next try runs what waited" 'ran "one other " && [ ! -e "$D/$TWO" ]'
git -C "$T/src" rm -q s/other.system.test.ts; commit removed >/dev/null; push; defer one "$ONE" line-f own=other; go
check "a file main no longer has is dropped by name" 'ran "" && grep -q "no longer on main, dropped: s/other.system.test.ts" "$T/out" && [ ! -e "$D/$ONE" ]'

# 4. A file the system project does not collect is never a red (2026-12-23, 5d27939c: two were told as new reds).
file() { echo "s/$1.system.test.ts"; }
A=verification/acceptance/test
rm -f "$T/mail"; : >"$T/notify"; printf '%s\n' "$(file shaky)" "$(file nowhere)" "$(file red) > group > breaks" >"$D/reds.txt"
defer two "$TWO" line-g own=shaky own=nowhere; printf 'own\t%s/proof.system.test.ts\n' "$A" >>"$T/two/state/system-deferred/$TWO"; go
check "a quarantined file never starts, an acceptance file runs with its own project, one no project has starts once" 'ran "one nowhere one proof "'
check "each is named as not run in one line, with its file, and the green one is not" 'grep -q "not run, no red: s/shaky.system.test.ts (quarantined), s/nowhere.system.test.ts (the system project has no such file)$" "$T/out" && grep -q "1 ran, 0 red (0 new), 0 flaky, 2 not run, 0 waiting" "$T/out"'
check "none is told, their false reds go and another file's red stays" '[ ! -e "$T/mail" ] && [ ! -s "$T/notify" ] && [ "$(cat "$D/reds.txt")" = "s/red.system.test.ts > group > breaks" ]'
check "their list is done" '[ ! -e "$D/$TWO" ]'
echo quotes >"$T/behave/quoting"; defer two "$TWO" line-g own=quoting; go
check "a red test that prints vitest's words is still a red" 'ran "one quoting one quoting " && grep -q "^s/quoting.system.test.ts" "$T/mail"'
echo hold >"$T/behave/long"
(cd "$T/src" && PATH="$T/bin:$PATH" LANDER_CONFIG="$T/two/lander.conf" bash tooling/land-queue/deferred-system.sh --out "$T/direct" --owner $$ --lock "$T/two/lock" --seconds 2 "$A/long.system.test.ts" >"$T/out" 2>&1)
check "an acceptance file over the run's time is named as not run" 'grep -q "not-run.*$A/long.system.test.ts.*an acceptance file over 2s" "$T/out" && ! grep -q "DEFERRED.red" "$T/out"'

# 5. A landing's list runs near unit files before older reached system files, with the hold set; a cached file is not repeated.
printf 's/old.system.test.ts\t5000\n' >>"$T/fleet/system-durations.tsv"
echo x/cached.test.ts >>"$T/cached"
defer one "$TWO" line-near reached=s/old.system.test.ts near=x/near.test.ts near=x/cached.test.ts
go
check "a landing's list runs near unit files before older reached system files, with the hold set" 'grep -q "^main_check_hold_until=2999" "$T/landq.conf" && [ "$(cut -d" " -f2 "$T/runs" | paste -sd" " -)" = "near old" ]'
check "a file already passed on the same content is served, not run, and leaves the list" '! grep -q " x/cached$" "$T/runs" && grep -q -- "--plan" "$T/cache-calls" && grep -q "cached from a stored pass" "$T/out" && [ ! -e "$D/$TWO" ]'

# 6. A gate that starts in the middle of a part loses no file and marks none passed.
defer two "$TWO" line-y own=yield
rm -f "$T/mail" "$T/held"; echo hold >"$T/behave/yield"
go & run=$!
until_file "$T/held"; HELD=$(cat "$T/held")
gate one; gate two; wait "$run"
check "a gate starting mid-part yields without losing the file or counting it passed" 'grep -q "stopped.*gate.*yield" "$T/out" && grep -q "yield.system.test.ts" "$D/$TWO" && ! grep -q "done.*yield" "$T/out" && [ ! -e "$T/mail" ] && ! grep -q "^s/yield" "$T/fleet/system-durations.tsv"'
ungate; rm -f "$T/held"; echo green >"$T/behave/yield"; go
check "after the gate the unfinished file runs and leaves the list" 'grep -q "yield" "$T/runs" && [ ! -e "$D/$TWO" ]'

# 7. Over the daily recorded limit a file stays named as not run and keeps its list. One start ends with a second pass,
# which finds nothing that fits and books the rest of the day, so the next start names the leftovers once and asks no lander.
rm -f "$D/recorded-seconds" "$D/named-day"; sed 's/^main_check_deferred_seconds=.*/main_check_deferred_seconds=8/' "$T/landq.conf" >"$T/landq-low.conf"
defer one "$TWO" line-limit near=x/near.test.ts near=x/other.test.ts reached=s/old.system.test.ts
go "$T/landq-low.conf"
check "over the daily recorded limit a file stays named as not run and keeps its list" 'ran "one near " && grep -q "2 file(s) over today.s recorded limit" "$T/out" && grep -q "not run: x/other.test.ts, s/old.system.test.ts" "$T/out" && grep -q "x/other.test.ts" "$D/$TWO" && grep -q "s/old.system.test.ts" "$D/$TWO"'
check "a pass that fits nothing books the rest of the day as used up" '[ "$(awk "{print \$2}" "$D/recorded-seconds")" = 8 ]'
go "$T/landq-low.conf"
check "the limit reached: what waits is named once, as not run, and is marked to go first tomorrow" 'ran "" && grep -q "limit 8s for .* used up; 2 file(s) left, nobody runs them today, they go first tomorrow: x/other.test.ts, s/old.system.test.ts" "$T/out" && [ "$(awk "NF > 3 { print \$4 }" "$D/$TWO" | sort -u)" = "$(date +%F)" ]'
: >"$T/ssh-calls"
go "$T/landq-low.conf"
check "a later start that day asks no lander and names no file a second time" '[ ! -s "$T/ssh-calls" ] && grep -q "named earlier today" "$T/out" && ! grep -q "go first tomorrow" "$T/out"'
printf '2026-12-26 999999\n' >"$D/recorded-seconds"
defer two "$TWO" line-next own=green
go
check "the next day its files run again" 'ran "one green " && [ ! -e "$D/$TWO" ]'

# 8. The store's command, CACHE, comes from land-git.sh: give-way.sh sources it in give_way_from, before this script reads
# it. The check pins that dependency: the caller exports no CACHE, the part still runs each unit file and reaches its end.
(cd "$T/src" && env -u CACHE PATH="$T/bin:$PATH" LANDER_CONFIG="$T/two/lander.conf" bash tooling/land-queue/deferred-system.sh \
  --out "$T/no-cache" --owner $$ --lock "$T/two/lock" --seconds 60 x/near.test.ts >"$T/out" 2>&1)
check "a unit file runs where no CACHE is exported, and the part reaches its end line" 'grep -qF "$(printf "DEFERRED\tdone\tx/near.test.ts")" "$T/out" && [ "$(tail -1 "$T/out")" = "$(printf "DEFERRED\tend")" ]'

# 9. An answer of the store that does not say which files it missed, or that looked at fewer files than it was asked
# about, caches nothing: a file it never looked at would otherwise count as already passed and leave the list.
defer two "$TWO" line-shape near=x/near.test.ts near=x/cached.test.ts
printf '{"task":"vitest","hits":2}\n' >"$T/plan-shape"; go
check "an answer without a misses list caches nothing and both unit files run" 'ran "one cached one near " && [ ! -e "$D/$TWO" ]'
defer two "$TWO" line-shape near=x/near.test.ts near=x/cached.test.ts
printf '{"task":"vitest","files":1,"missFiles":[]}\n' >"$T/plan-shape"; go
check "an answer about fewer files than it was asked caches nothing either" 'ran "one cached one near " && [ ! -e "$D/$TWO" ]'
rm -f "$T/plan-shape"

# 10. A lander is left out of the run after the push by name, and where gates run does not change.
sed 's/^main_check_deferred_seconds=.*/main_check_deferred_seconds=1000000/' "$T/landq.conf" >"$T/landq-never.conf"
printf 'main_check_deferred_never=one\n' >>"$T/landq-never.conf"
defer two "$TWO" line-never own=green
go "$T/landq-never.conf"
check "the named lander is free and gets nothing, and the other free one gets the files" 'ran "two green " && [ ! -e "$D/$TWO" ]'
defer two "$TWO" line-never own=green; gate two
go "$T/landq-never.conf"
check "with only the named lander free the files wait, and are named" 'ran "" && grep -q "1 file(s) wait for a lander with no gate: s/green.system.test.ts" "$T/out" && [ -s "$D/$TWO" ]'
ungate; go "$T/landq-never.conf"
check "and run once a lander that is not named is free" 'ran "two green " && [ ! -e "$D/$TWO" ]'

# 11. A file a day's limit left over goes first the next day, before a newer file of any kind; a list file without the
# mark still reads.
: >"$T/src/s/leftover.system.test.ts"; : >"$T/src/s/fresh.system.test.ts"; : >"$T/src/s/plain.system.test.ts"
commit marked >/dev/null; push
printf 'reached\ts/leftover.system.test.ts\t0\t2026-12-27\nown\ts/fresh.system.test.ts\t0\n' >"$T/two/state/system-deferred/$ONE"
go
check "a file a day's limit left over runs before a newer own file" '[ "$(head -1 "$T/runs")" = "one leftover" ] && [ "$(sort "$T/runs" | cut -d" " -f2 | paste -sd" " -)" = "fresh leftover" ]'
printf 'own\ts/plain.system.test.ts\t0\n' >"$T/two/state/system-deferred/$TWO"
go
check "a list file without the mark still reads, and its file runs" 'ran "one plain " && [ ! -e "$D/$TWO" ]'

# 12. Every configured lander excluded by a setting: the files wait for a machine nobody allows, not for a free gate,
# and the run names each lander with the setting that excludes it, once a day.
sed 's/^never=.*/never=one rest/' "$T/landq.conf" >"$T/landq-none.conf"
printf 'main_check_deferred_never=two down\n' >>"$T/landq-none.conf"
rm -f "$D/named-day" "$D/recorded-seconds"; printf 'branch\tline-none\nown\ts/green.system.test.ts\t0\n' >"$D/$TWO"; : >"$T/ssh-calls"
go "$T/landq-none.conf"
check "when every configured lander is excluded, the run names each one and its setting, the files, and what to change" 'ran "" && [ ! -s "$T/ssh-calls" ] && grep -q "no machine may run the after-push files: one (never=), two (main_check_deferred_never=), rest-box (never=), down (main_check_deferred_never=); 1 file(s) wait: s/green.system.test.ts. Change one of those settings (never=, main_check_deferred_never=, spare=) in the queue config to let a lander run them" "$T/out" && [ -s "$D/$TWO" ]'
go "$T/landq-none.conf"
check "the same day it is named briefly instead of in full" 'ran "" && grep -q "no machine may run the after-push files; 1 file(s) still wait, named earlier today" "$T/out" && ! grep -q "Change one of those settings" "$T/out" && [ -s "$D/$TWO" ]'
rm -f "$D/$TWO"; go "$T/landq-none.conf"
check "with no waiting file it says nothing about machines" 'ran "" && ! grep -q "no machine may run" "$T/out"'

# 13. A landing that capped its list leaves skipped rows: main-check writes their names to a file per sha, says how many
# were not run and where they are, never runs them, and a list with only skipped rows left is finished.
: >"$T/src/s/green2.system.test.ts"; : >"$T/src/x/cut1.test.ts"; : >"$T/src/x/cut2.test.ts"
CUT=$(commit cut-list); push
defer one "$CUT" line-cut own=s/green2.system.test.ts
printf 'skipped\tx/cut1.test.ts\nskipped\tx/cut2.test.ts\n' >>"$T/one/state/system-deferred/$CUT"
: >"$T/runs"; go
check "the cut names are written to a file per sha and the log line says how many and where" 'ran "one green2 " && grep -q "${CUT:0:12}: 2 file(s) were not run" "$T/out" && grep -q "$D/not-run/$CUT.txt" "$T/out" && [ "$(cat "$D/not-run/$CUT.txt")" = "$(printf "x/cut1.test.ts\nx/cut2.test.ts")" ] && [ ! -e "$D/$CUT" ]'
CUT2=$(commit only-cut); push
defer one "$CUT2" line-cut2
printf 'skipped\tx/cut1.test.ts\n' >>"$T/one/state/system-deferred/$CUT2"
: >"$T/runs"; go
check "a skipped file never runs and a list with only skipped rows counts as finished" 'ran "" && grep -q "${CUT2:0:12}: 1 file(s) were not run" "$T/out" && [ ! -e "$D/$CUT2" ] && [ "$(cat "$D/not-run/$CUT2.txt")" = x/cut1.test.ts ]'

echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
