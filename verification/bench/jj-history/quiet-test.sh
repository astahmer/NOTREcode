#!/usr/bin/env bash
# quiet.sh against process lines of a real landing run on m1 (busy.txt) and of a quiet host, under pipefail.
# The long list is the point: an early exit in the reader ended `ps` by a signal and a running main-check looked quiet.
set -uo pipefail; export LC_ALL=C
here=$(cd "$(dirname "$0")" && pwd -P); t=$(mktemp -d); trap 'rm -rf "$t"' EXIT; bad=0
. "${1:-$here/quiet.sh}"
[ ! -e /tmp/land-git.lock ] || { echo "a gate runs here: this test needs a host without one"; exit 75; }
other() { awk 'BEGIN{for(i=1;i<=20000;i++) print 100000+i " /usr/bin/some-other-program --with a fairly long argument list"}'; }
other > "$t/rest"; printf '#!/bin/sh\ncat "%s/list"\n' "$t" > "$t/ps"; chmod +x "$t/ps"; PATH=$t:$PATH
expect() { clear_host >/dev/null; [ $? = "$1" ] && echo "ok   $2" || { echo "FAIL $2"; bad=1; }; }
cp "$t/rest" "$t/list"; expect 0 "nothing of a landing: quiet"
n=0; while IFS= read -r line; do n=$((n+1)); { echo "$line"; cat "$t/rest"; } > "$t/list"; expect 1 "busy: $(printf %.90s "$line")"; done < "$here/busy.txt"
[ $n -gt 0 ] || { echo "FAIL busy.txt is empty"; bad=1; }
printf '#!/bin/sh\nexit 3\n' > "$t/ps"; expect 1 "ps itself fails: counts as busy"
exit $bad
