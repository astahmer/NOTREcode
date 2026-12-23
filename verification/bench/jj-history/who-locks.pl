#!/usr/bin/env perl
# Read only: jj commands seen for <seconds> that may take the lock (no --ignore-working-copy), by subcommand and who started them.
use strict; use warnings; use Time::HiRes qw(time sleep); my $begin = time; my (%seen, %n, %ex);
while (time < $begin + $ARGV[0]) { my (%p, %c); for (`ps -axww -o pid=,ppid=,command=`) { my ($i, $p, $c) = /^\s*(\d+)\s+(\d+)\s+(.*)/ or next; $p{$i} = $p; $c{$i} = $c }
  for my $i (keys %c) { next unless $c{$i} =~ m{^(?:\S*/)?jj\s} && !$seen{$i}++; my (undef, @w) = split ' ', $c{$i}; my @k;
    while (@w) { my $w = shift @w; if ($w =~ /^(-R|--repository|--config|--color|--at-op)$/) { shift @w; next } next if $w =~ /^-/; push @k, $w; last if $w !~ /^(git|op|workspace|bookmark|util|file)$/ }
    my $free = $c{$i} =~ /--ignore-working-copy|--version/ ? 'no lock' : 'LOCK   '; my $u = $c{$p{$i}} // '?'; my @u = split ' ', $u; $u[0] =~ s{.*/}{};
    my $who = $u =~ /snapshot-zsh/ ? 'agent shell' : join(' ', map { s{.*/}{}r } grep { !/^-/ } @u[0..($#u > 2 ? 2 : $#u)]); $who = substr($who, 0, 50);
    $n{"$free $who: jj @k"}++; $ex{"$free $who: jj @k"} //= substr($c{$i}, 0, 150) } sleep 0.05 }
printf "%d s, %d jj commands seen\n", $ARGV[0], scalar grep { 1 } keys %seen;
printf "%4d %s\n        %s\n", $n{$_}, $_, $ex{$_} for sort { $n{$b} <=> $n{$a} } keys %n;
