# Reads of the Usage reports

A person who opens Usage, or an agent that asks `notre usage --by`, must not stop the server for everyone else. SQLite
answers on the server's one thread, so the two numbers that matter per question are the longest time nothing else could run
(the hold) and the time until the answer.

```sh
node verification/bench/usage-reads/main.ts make <file> [threads an hour, 46]   # a made-up database, about 200 MB
node verification/bench/usage-reads/main.ts read <file> [rounds, 5]             # each question, longest hold and answer
```

`read` brings a database of the older layout up to date first, so keep a copy to measure twice. It does not add up the hours
stored before: the server does that in the background.

## Numbers

Apple M4, 2026-12-25, a machine others were using too. 367,135 made-up calls over 30 days and 90 archived days. Before: every
report read the calls in one statement, so the hold was the whole answer. After: whole hours come from the sums in
`usage_hours`, in steps of about 4,000 rows. "46" and "20" are the threads that work in the same hour; more threads make more
sums. 5 rounds with 46, 3 with 20 and before.

| question                           | before: hold and answer, ms | after, 46: answer | hold | after, 20: answer | hold |
| ---------------------------------- | --------------------------- | ----------------- | ---- | ----------------- | ---- |
| report by model, 7 days            | 51                          | 13                | 2.4  | 12                | 4.2  |
| report by provider, 7 days         | 40                          | 9.4               | 1.7  | 6.6               | 1.8  |
| report by account, 7 days          | 63                          | 10.0              | 1.9  | 7.5               | 2.2  |
| report by project, 7 days          | 57                          | 13                | 2.5  | 6.6               | 2.0  |
| report by participant, 7 days      | 51                          | 8.7               | 1.6  | 6.6               | 1.8  |
| report by thread, 7 days           | 76                          | 12                | 2.1  | 11                | 3.2  |
| report by hour, 7 days             | 55                          | 9.7               | 1.9  | 7.2               | 2.7  |
| report by run, 7 days              | 73                          | 64                | 4.2  | 52                | 3.4  |
| report by model, 30 days           | 244                         | 46                | 2.7  | 30                | 3.1  |
| report by provider, 30 days        | 164                         | 33                | 1.8  | 21                | 2.5  |
| report by account, 30 days         | 209                         | 36                | 2.0  | 21                | 2.2  |
| report by project, 30 days         | 197                         | 55                | 4.2  | 20                | 1.9  |
| report by participant, 30 days     | 168                         | 36                | 2.4  | 19                | 1.9  |
| report by thread, 30 days          | 212                         | 48                | 3.1  | 27                | 2.7  |
| report by hour, 30 days            | 175                         | 37                | 2.6  | 19                | 1.8  |
| report by run, 30 days             | 382                         | 376               | 18   | 180               | 4.5  |
| report by model, all               | 245                         | 50                | 3.3  | 37                | 4.6  |
| report by provider, all            | 111                         | 41                | 3.5  | 23                | 3.6  |
| report by account, all             | 244                         | 49                | 5.5  | 34                | 4.8  |
| report by project, all             | 220                         | 81                | 6.1  | 31                | 4.1  |
| report by participant, all         | 160                         | 52                | 3.8  | 20                | 2.5  |
| report by thread, all              | 146                         | 55                | 3.8  | 30                | 3.1  |
| report by hour, all                | 173                         | 47                | 6.5  | 27                | 7.4  |
| report by run, all                 | 352                         | 288               | 13   | 239               | 5.5  |
| report by thread, one account, all | 34                          | 12                | 0.7  | 8.9               | 1.2  |
| report by model, one model, all    | 145                         | 29                | 2.3  | 19                | 2.4  |
| report by model, longest thread    | 8.4                         | 1.9               | 1.9  | 2.0               | 2.0  |
| report by run, longest thread      | 8.7                         | 9.3               | 4.9  | 10                | 5.1  |
| report by thread, longest thread   | 0.1                         | 1.2               | 1.2  | 2.2               | 2.0  |
| timing, longest thread             | 6.0                         | 0.9               | 0.9  | 1.8               | 1.8  |
| overview, 1 day by hour            | 156                         | 31                | 3.5  | 51                | 5.4  |
| overview, 7 days                   | 1204                        | 138               | 5.2  | 115               | 5.8  |
| overview, 15 days by hour          | 2548                        | 391               | 11   | 251               | 6.9  |
| overview, 30 days                  | 3324                        | 569               | 10   | 445               | 8.1  |
| overview, 30 days, one account     | 336                         | 266               | 5.1  | 207               | 4.8  |
| overview, 30 days, half-hour zone  | 3264                        | 550               | 11   | 714               | 12   |
| overview, 1 year                   | 3307                        | 632               | 14   | 464               | 8.8  |
| requests, newest                   | 70                          | 34                | 2.1  | 25                | 4.4  |
| requests, one account              | 19                          | 21                | 1.2  | 14                | 1.8  |
| requests, failed                   | 72                          | 31                | 1.6  | 21                | 2.5  |
| requests, search                   | 182                         | 80                | 6.9  | 41                | 6.2  |
| requests, search finds nothing     | 406                         | 80                | 8.9  | 35                | 4.4  |
| requests, page 2,000               | 69                          | 45                | 3.7  | 20                | 2.3  |
| requests, longest thread           | 6.3                         | 3.9               | 2.6  | 4.3               | 3.2  |

A question about one thread was already fast and stays so. Each question may take a little longer when others are served
in between: that is what the steps are for.

What the sums cost:

- storing one call: median 0.052 ms before, 0.055 ms after;
- size, with 46 threads an hour: 80,890 rows and 25 to 29 MB for 30 days, on a database of 187 MB;
- the first start prepares the table and lists the hours to add up: 22 ms;
- the calls already stored are added up in the background, from five minutes after a start and only while the server is quiet:
  40 s for these 727 hours, 21 ms the longest hold.
  Sums made this way answer as in the table; the longest hold of a repeat was 23 ms (report by run, 30 days).

While no hour is added up yet, every question reads the calls themselves in the same steps, with the same answers: 17 ms the
longest hold, and 1.5 s until the 30-day Overview answers.
