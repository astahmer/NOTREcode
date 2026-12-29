#!/usr/bin/env bash
# play-watch-linux.sh: the probe play-watch.sh starts on a Linux PC that is not WSL (README.md, "A PC someone plays on"). It prints
# a line at once and then every 10 s, in the form of play-watch.ps1:
#   FULLSCREEN LOAD OWN INPUT_AGE    1 while a Steam game runs, else 0; then 0 0 0: the graphics load and the input are not read
#                                    here, so a game left running counts as played
# A Steam game runs under Steam's launcher, a process `reaper SteamLaunch AppId=<number> -- <game>`. The probe reads the
# arguments of each process only to find those three, and prints none of them, nor which game it is.
# Env: NOTRECODE_PLAY_PROC another /proc (tests); NOTRECODE_PLAY_EVERY the seconds between lines (10).
set -u
proc=${NOTRECODE_PLAY_PROC:-/proc}
every=${NOTRECODE_PLAY_EVERY:-10}
game() {
  perl -e '
    opendir(my $dir, $ARGV[0]) or do { print 0; exit };
    for my $pid (grep { /^\d+$/ } readdir $dir) {
      # A process that ended since the listing has no file left: it is not a game.
      open(my $file, "<", "$ARGV[0]/$pid/cmdline") or next;
      local $/; my @args = split /\0/, (<$file> // ""); close $file;
      next if @args < 3;
      if ($args[0] =~ m{(?:^|/)reaper$} && $args[1] eq "SteamLaunch" && $args[2] =~ /^AppId=\d+$/) { print 1; exit }
    }
    print 0' "$proc"
}
# A line nobody reads any more ends this program (SIGPIPE), as play-watch.ps1 ends. TERM ends its wait too, so nothing is left behind.
nap=
trap '[ -z "$nap" ] || kill "$nap" 2>/dev/null; exit 0' TERM INT HUP
while :; do
  printf '%s 0 0 0\n' "$(game)" || exit 0
  sleep "$every" & nap=$!
  wait "$nap"; nap=
done
