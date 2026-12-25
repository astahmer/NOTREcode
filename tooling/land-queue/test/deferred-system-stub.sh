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
mkdir -p "$T/src/tooling/land-queue" "$T/src/tooling/quarantine" "$T/src/verification/acceptance/test" "$T/src/s" "$T/bin" "$T/behave" "$T/fleet/main-system"
cp "$Q/land-git.sh" "$Q/deferred-system.sh" "$Q/give-way.sh" "$Q/orphan-sweep.ts" "$T/src/tooling/land-queue/"
for f in green red flaky slow other later shaky nowhere quoting; do : >"$T/src/s/$f.system.test.ts"; done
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
project=system; case \$f in verification/acceptance/*) project=acceptance ;; esac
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
echo " ✓ |system| \$f (1 test) 3ms"
EOS
cat >"$T/bin/node" <<EOS
#!/usr/bin/env bash
case "\$1" in
  *lander-main.ts) [ "\$2" = failing-ids ] || exit 0; shift; exec "$REAL_NODE" "$ROOT/plugins/integration-queue/src/lander-main.ts" "\$@" ;;
  *system-plan-main.ts) shift; exec "$REAL_NODE" "$Q/system-plan-main.ts" "\$@" ;;
  *orphan-sweep.ts) shift; exec "$REAL_NODE" "$Q/orphan-sweep.ts" "\$@" ;;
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
  hosts+=(--host "$h,ssh=$h,config=$L/lander.conf")
done
node "$Q/setup-lander.ts" --queue --config "$T/landq.conf" --fleet "$T/fleet" --state "$T/state" --repo "$T/push.git" --checkout "$T/fleet" \
  --main-check "$MC" --main-check-wt "$T/mc-wt" --main-check-out "$T/mc-out" --main-check-leads thread:lead --main-check-notify "$T/notify" \
  --never rest "${hosts[@]}" --host "rest-box,ssh=rest,config=$T/one/lander.conf" --host "down,ssh=down,config=/none" >/dev/null
D=$T/fleet/main-check/system-deferred
defer() { # defer <host> <sha> <branch> <kind=name>...: the list land-git.sh leaves on its lander
  local f=$T/$1/state/system-deferred/$2 e; mkdir -p "${f%/*}"; printf 'branch\t%s\n' "$3" >"$f"
  for e in "${@:4}"; do printf '%s\ts/%s.system.test.ts\n' "${e%=*}" "${e#*=}" >>"$f"; done
}
go() { : >"$T/runs"; (cd "$T/fleet" && PATH="$T/bin:$PATH" LANDQ_CONFIG="$T/landq.conf" bash "$MC" --deferred-system >"$T/out" 2>&1); }
gate() { sleep 300 & GATE="$GATE $!"; echo $! >"$T/$1/lock/pid"; }
ungate() { rm -f "$T/one/lock/pid" "$T/two/lock/pid"; }
ran() { [ "$(sort "$T/runs" | tr '\n' ' ')" = "$1" ]; }
until_file() { local i; for i in $(seq 300); do [ -e "$1" ] && return 0; sleep 0.1; done; return 1; }

# 1. Two landings left files out; a third commit never reached main (its gate lost the push).
LOST=$(commit lost)
echo red >"$T/behave/red"; echo flaky >"$T/behave/flaky"
defer one "$ONE" line/a reached=green own=red; defer two "$TWO" line-b own=green cut=flaky; defer one "$LOST" line-c own=later
go
check "each file runs once, own files first, a failed one twice, all on one lander" 'ran "one flaky one flaky one green one red one red " && [ "$(head -1 "$T/runs")" != "one flaky" ]'
check "the lists left both landers, and nothing waits here" '[ -z "$(ls "$T/one/state/system-deferred" "$T/two/state/system-deferred" | grep -E "^[0-9a-f]{40}$")" ] && [ ! -e "$D/$ONE" ] && [ ! -e "$D/$TWO" ]'
check "no run waits in the host's queue for heavy runs: one that found no slot ended with 75 and was told as red" '[ "$(sort -u "$T/queue")" = off ]'
check "a red is told to the lead, with the landing that left the file out and no other" 'grep -q "^thread:lead$" "$T/mail" && grep -q "s/red.system.test.ts > group > breaks" "$T/mail" && grep -q "${ONE:0:12} line/a: s/red.system.test.ts" "$T/mail" && ! grep -q "line-b" "$T/mail"'
check "the notify log gets its line, a flaky file does not" 'grep -q "MAIN-RED (system) s/red.system.test.ts" "$T/notify" && ! grep -q flaky "$T/notify"'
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

echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
