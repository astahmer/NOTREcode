#!/usr/bin/perl
# hold.pl WORKER SECONDS SHOWN PREFIX COUNT <COUNT words: ssh and what it asks> <the words that start `wait` again> ID
# Stands in for a `wait` that has nothing to do: the client becomes this program, with the same process id, for as long as its
# run waits or runs, because a Node process keeps some 60 MB only to listen to one ssh of 3 MB. It prints the run's output as it
# comes, as the client does, and becomes the client again when the host has answered or SECONDS have gone by. It ends, and its
# ssh with it, once nobody reads its output any more, also while ssh hangs.
use strict;
use warnings;
use IO::Poll qw(POLLIN POLLERR POLLHUP);
my ($worker, $seconds, $shown, $prefix, $count) = splice @ARGV, 0, 5;
my @asking = splice @ARGV, 0, $count;
$| = 1;
# Before ssh starts: ended a moment later, this process would leave it behind.
my $ssh;
for my $signal (qw(TERM INT HUP PIPE)) {
  $SIG{$signal} = sub { kill TERM => $ssh if $ssh; $SIG{$signal} = 'DEFAULT'; kill $signal => $$ };
}
$ssh = open(my $answer, '-|') // die "no process for ssh: $!\n";
if (!$ssh) {
  # The client asks again and says itself what is wrong.
  open STDIN, '<', '/dev/null'; open STDERR, '>', '/dev/null';
  exec { $asking[0] } @asking or exit 127;
}
# Linux reports a reader that is gone on a pipe as an error, macOS as something to read (host.sh, `reader`).
my $gone = POLLERR | POLLHUP; $gone |= POLLIN if -p STDOUT;
my $reader = IO::Poll->new; $reader->mask(*STDOUT => $gone);
# The host ends the call itself after SECONDS; the minute more is for one that froze.
my ($end, $rest) = (time + $seconds + 60, '');
while (1) {
  my $ready = ''; vec($ready, fileno $answer, 1) = 1;
  my $some = select($ready, undef, undef, 2);
  if ($some > 0) {
    last unless sysread $answer, $rest, 65536, length $rest;
    while ($rest =~ s/^([^\n]*\n)//) {
      my $line = $1;
      next unless $line =~ s/^\@\@live //;
      print $prefix unless $line eq "\n";
      print $line;
      $shown++;
    }
  }
  # KILL: Perl waits for its ssh before it ends, and a frozen one does not hear TERM.
  if ($reader->poll(0) > 0 && $reader->events(*STDOUT) & $gone) { kill KILL => $ssh; exit 141 }
  if (time > $end) { kill KILL => $ssh; last }
}
my $answered = close $answer;
$ENV{NOTRECODE_TEST_REMOTE_HELD} = join ' ', $worker, $shown, $answered ? 'answered' : 'broken';
{ no warnings 'exec'; exec { $ARGV[0] } @ARGV }
print STDERR "The run is fine, but this wait could not start again ($!). Collect it with: node --run test:remote -- wait $ARGV[-1]\n";
exit 75;
