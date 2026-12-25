# How long one search holds the server

SQLite answers a statement in one go, and the server does nothing else meanwhile. On 2026-12-25 one `threads.search` on the
owner's server held it for 4.1 s: one statement, 0.25 s of processor time and about 16,000 waits for the disk. The search
now asks in pieces (`plugins/threads/src/search-reads.ts`), and other work runs between two of them.

```sh
node verification/bench/thread-search/search.ts --file <scratch.db> --words <en.txt,fr.txt> [--entries 300000] [--answers <out.json>]
```

The words come from lists of ordinary English and French words with how often each is used (one `word count` per line), so
the common beginnings are as common as in real text. These runs used `en_50k.txt` and `fr_50k.txt` (2018) of github.com/hermitdave/FrequencyWords.

## Numbers

2026-12-25, three runs per query, the same script and the same made-up database on both revisions, both hosts in use by
others. "Held" is the longest stretch in which nothing else ran, the worst of three. "Reads" counts what the first run asked
the system for; that number does not depend on the disk's speed or the load.

67,000 messages, about the owner's size, with the index:

| query                   | held on m1, ms | held on cachyos, ms | answer on cachyos, ms | reads on cachyos |
| ----------------------- | -------------- | ------------------- | --------------------- | ---------------- |
| `you`                   | 61 → 15        | 98 → 23             | 88 → 54               | 8,938 → 1,082    |
| `the`                   | 57 → 13        | 85 → 20             | 86 → 59               | 8,949 → 1,089    |
| `con`                   | 68 → 8         | 71 → 11             | 76 → 44               | 9,524 → 966      |
| `s`                     | 110 → 5        | 178 → 7             | 164 → 45              | 9,264 → 921      |
| `house`                 | 39 → 5         | 28 → 3              | 36 → 224              | 3,965 → 988      |
| `house garden window`   | 36 → 3         | 37 → 2              | 47 → 172              | 4,690 → 1,033    |
| a sentence of 11 words  | 73 → 15        | 120 → 19            | 118 → 107             | 9,087 → 1,368    |
| `xylophone` (rare)      | 1 → 1          | 1 → 2               | 1 → 3                 | 71 → 73          |
| `the house`, one thread | 26 → 12        | 51 → 20             | 48 → 85               | 401 → 888        |
| `s`, one thread         | 189 → 12       | 248 → 9             | 245 → 50              | 1,190 → 645      |

The table's runs had a load of 27 on m1 (10 cores) and 3 on cachyos (12 cores). A second run of the new code on m1 at a load
of 55 held 54 ms once, for `you`; everything else stayed at 28 ms or less. cachyos again held 23 ms at most.

300,000 messages, 4.5 times the owner's: the worst was 1,639 ms on m1 and 1,028 ms on cachyos. Two runs of the new code: at most
56 ms on m1 (`the`) and 67 ms on cachyos, where `the`, `you, are-you`, the sentence and `the house` in one thread are over
50 ms. The first statement for `the` alone takes about 37 ms there, because each page collects every word that begins with
`the` again. So the 50 ms hold at the owner's size, and stop holding for the commonest words on a slower processor somewhere
between the two sizes.

What got slower: the answer to a word of middling frequency (`house`), which now looks at each thread in a statement of its
own, and, while the index is still being built, a rare word (`xylophone` at 67,000 messages: 116 → 783 ms on cachyos).

## Several words, all threads ranked

Since 2026-12-25 a search for several words ranks every thread that holds one of them, instead of those of the newest 1,000
messages, and puts the threads that hold them together first. Before → after on cachyos, 67,000 messages, three runs per query:

| query                    | held, ms | answer, ms | reads       | answer while the index is built, ms |
| ------------------------ | -------- | ---------- | ----------- | ----------------------------------- |
| `house xylophone`        | 3 → 5    | 198 → 72   | 1,015 → 894 | 378 → 741                           |
| `house garden xylophone` | 2 → 7    | 204 → 67   | 1,043 → 447 | 326 → 794                           |
| `house garden window`    | 4 → 6    | 165 → 75   | 1,033 → 454 | 305 → 766                           |
| `you, are-you`           | 16 → 15  | 54 → 116   | 1,105 → 674 | 28 → 814                            |
| a sentence of 11 words   | 21 → 18  | 102 → 181  | 1,368 → 783 | 32 → 1,236                          |

Holds while the index is still being built: 15 ms at most on cachyos, 47 ms on m1. m1 was busier during the old run than during the new one, so its
pairs do not compare; its new run held 48 ms at most, for `house`, a search this change does not touch, and 15 ms at most for
several words with the index. The size of 300,000 was not run again.

`house xylophone` listed none of the five threads that say `xylophone` before; now they are the first five, on both hosts and
with or without the index. Every search for one word, and every search in one thread, gave the same answer as before.

## Not shown here

- The 4.1 s themselves: they came from a cold disk, and neither host was made cold. The reads stand in for them.
- The answers are compared by `plugins/threads/test/search-pieces.test.ts` against the one statement used before. In these
  runs they were equal, order included, for every query of three letters and more, at both sizes and on both hosts. That was
  before several words got an order of their own; the test now compares one word only.

## Tool output of one long thread

No index holds tool calls and their output; a search inside one thread reads them when no message answers.

```sh
node verification/bench/thread-search/outputs.ts --file <scratch.db> [--messages 70000] [--bytes 108000000]
```

2026-12-25, one made-up thread as large as the longest real one (70,000 messages, 108 MB, all of it tool calls and results), on
both hosts in use by others (m1 at a load of 35, cachyos at 3). The reader beside it asks for 50 messages of another thread,
one page after the other. m1 / cachyos:

| query                            | answer, ms    | held at most, ms | page alone, ms | page beside it, ms | slowest page, ms |
| -------------------------------- | ------------- | ---------------- | -------------- | ------------------ | ---------------- |
| a word of the newest messages    | 384 / 649     | 3 / 5            | 1.1 / 1.9      | 2.0 / 3.4          | 6 / 5            |
| a word of the oldest messages    | 361 / 603     | 3 / 9            | 0.5 / 1.0      | 2.0 / 3.5          | 4 / 6            |
| a word nobody wrote              | 400 / 594     | 5 / 4            | 0.6 / 1.3      | 1.8 / 3.5          | 3 / 6            |
| two rare words (3,750 matches)   | 1,090 / 1,023 | 14 / 7           | 0.5 / 1.1      | 5.0 / 5.1          | 9 / 10           |
| a word in most messages (57,798) | 586 / 1,023   | 6 / 11           | 0.5 / 0.9      | 3.3 / 4.6          | 7 / 7            |
| six words in nearly all (69,683) | 827 / 1,058   | 29 / 22          | 0.5 / 0.9      | 5.8 / 5.2          | 33 / 34          |

The last row held 57 and 70 ms while every match was scored and sorted; now only the sets of words they hold are. The file was
in memory: from a cold disk the search takes longer and ends after two seconds, saying from which message on it had read.
