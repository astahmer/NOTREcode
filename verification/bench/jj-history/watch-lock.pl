#!/usr/bin/env perl
# Watches the live repository's shared import/export lock, read only: it looks whether the file is there (jj deletes it on
# release), never opens it, and counts the jj and git commands running at that moment.
#   perl watch-lock.pl <.jj/repo folder> <seconds>
use strict; use warnings; use Time::HiRes qw(time sleep stat);
my ($repo, $for) = @ARGV; my $f = "$repo/git_import_export.lock"; -d $repo or die "no folder $repo\n";
# At each new hold: the jj commands running that may take the lock, by command words only; several share the hold.
my %who; sub who { my @c; for (`ps -axo command=`) { next unless m{^(?:\S*/)?jj\s} && !/--ignore-working-copy|--version|\sgit root/; my (undef, @w) = split; my @k;
    while (@w) { my $w = shift @w; if ($w =~ /^(-R|--repository|--config|--color|--at-op)$/) { shift @w; next } next if $w =~ /^-/; push @k, $w; last if $w !~ /^(git|op|workspace|bookmark|util|file|sparse)$/ } push @c, "@k" }
  @c = ("gone before the look") unless @c; $who{$_} += 1 / @c for @c }
my ($in, $t0, @held, %jj, $next, %seen, @long) = (0, 0); my $begin = time; $next = $begin;
while ((my $now = time) < $begin + $for) {
  my @s = stat $f; my $i = @s ? $s[1] : 0;
  if ($i != $in) { who() if $i; if ($in) { push @held, $now - $t0; push @{$long[-1]}, $now - $t0 if @long && $long[-1][0] == $t0 } $t0 = $now; $in = $i }
  if ($now >= $next) { my @n = split /\n/, `ps -axo comm=`; $jj{jj} += grep { m{(^|/)jj$} } @n; $jj{git} += grep { m{(^|/)git$} } @n; $jj{looks}++;
    my $c = grep { m{(^|/)jj$} } @n; $jj{most} = $c if $c > ($jj{most} // 0); $next = $now + 2 }
  # A hold over a second: which jj and git commands run meanwhile, by their command words only.
  if ($in && $now - $t0 > 1 && !$seen{$in . $t0}++) {
    my %c; for (`ps -axo command=`) { next unless m{^(?:\S*/)?(jj|git)\s}; my ($tool, @w) = split; my @k;
      while (@w) { my $w = shift @w; if ($w =~ /^(-R|-C|-c|--repository|--config|--color|--at-op)$/) { shift @w; next } next if $w =~ /^-/; push @k, $w; last if $tool =~ /git$/ || @k > 1 || $w !~ /^(git|op|workspace|bookmark|util|file|sparse)$/ }
      $tool =~ s{.*/}{}; $c{"$tool @k"}++ }
    push @long, [$t0, join(", ", map { "$_ x$c{$_}" } sort keys %c)];
  }
  sleep 0.005;
}
push @held, time - $t0 if $in; my $sum = 0; $sum += $_ for @held; @held = sort { $a <=> $b } @held; my $n = @held;
printf "%d s: held %d times, %.1f s in total (%.1f %% of the time), median %.3f s, 95th %.3f s, longest %.3f s\n", $for, $n, $sum, 100 * $sum / $for,
  $n ? $held[$n / 2] : 0, $n ? $held[$n * 0.95] : 0, $n ? $held[-1] : 0;
printf "jj commands at once: %.1f on average, %d at most; git commands: %.1f on average (%d looks)\n", $jj{jj} / $jj{looks}, $jj{most} // 0, $jj{git} / $jj{looks}, $jj{looks};
printf "%.1f s: %s\n", $_->[2] // 0, $_->[1] for sort { ($b->[2] // 0) <=> ($a->[2] // 0) } @long;
printf "%5.1f %% of the holds: jj %s\n", 100 * $who{$_} / $n, $_ for grep { $n } sort { $who{$b} <=> $who{$a} } keys %who;
