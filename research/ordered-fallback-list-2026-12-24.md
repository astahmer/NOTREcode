# An ordered list of choices with a fallback: how good software does it

**Recommendation.** Show a calm reading list, not a form: one sentence that says what the next message uses, then one
two-line row per choice (name; who pays, and what runs it only when it is not the usual one), with the state at the
right only when there is one. No control at rest but the row itself. A click opens one row in place with its two
settings and its few actions. Copy Apple's payment list for the row, macOS Network for the state, and Droverhand and the
WAI-ARIA example for moving without a drag.

Asked neutrally first (our screen was not shown): Opus 5.6 and Gemini 4 Hydrogen, answers verbatim in the round's folder. Astra
is missing (its account was spent), and so is Flash (its month was spent).

| Finding                                                                                                      | Who                                                                                                                                | How known       | Our limit                                                       | Today                              | Do                                   |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- | --------------- | --------------------------------------------------------------- | ---------------------------------- | ------------------------------------ |
| A row is a mark, a name and one grey line; the order is said once ("attempted in order, from top to bottom") | Apple, Payment & Shipping ([118429](https://support.apple.com/en-us/118429), [HT201292](https://support.apple.com/en-in/HT201292)) | pictures viewed | names of 10 to 45 characters                                    | up to 7 controls per row           | copy                                 |
| Reorder sits behind one Edit button                                                                          | Apple                                                                                                                              | picture viewed  | one more mode to learn                                          | arrows on every row                | adapt: inside the opened row         |
| State is a dot and a word, details behind a chevron                                                          | macOS Network ([Six Colors](https://sixcolors.com/post/2025/05/service-please-manage-multiple-mac-network-interfaces-priority/))   | picture viewed  | a state may name an account                                     | the same amber on every row        | copy, amber only for what is spent   |
| Order in a separate sheet                                                                                    | macOS Set Service Order                                                                                                            | picture viewed  | hides the order                                                 | -                                  | skip                                 |
| Numbered steps with "Try next" between                                                                       | Requesty fallback policy ([docs](https://docs.requesty.ai/features/fallback-policies))                                             | picture viewed  | tall for five                                                   | -                                  | try as design B                      |
| Icon buttons and Alt+arrows, no drag; the group has a sentence as its name                                   | [Droverhand #400](https://github.com/Forrest-Technologies/droverhand/issues/400) (open source)                                     | read            | keyboard and phone must work                                    | arrows                             | copy: Move up, Move down, Alt+arrows |
| Alt+Up/Down moves, the focus stays, the place is said aloud                                                  | [WAI-ARIA rearrangeable listbox](https://www.w3.org/WAI/ARIA/apg/patterns/listbox/examples/listbox-rearrangeable/)                 | read            | -                                                               | no                                 | copy                                 |
| One line above says which one is really in use                                                               | Gemini (its own idea), Opus ("Using X now. Next: Y.")                                                                              | recall          | we know what the next message would take, not what runs         | "Likely next" in small print below | copy, above the list                 |
| Settings of a row open in place, one row at a time                                                           | both answers; Linear settings                                                                                                      | recall          | -                                                               | always open                        | copy                                 |
| Remove at once, with Undo                                                                                    | both answers                                                                                                                       | recall          | edits here are a draft until Save, and Discard brings them back | at once                            | keep                                 |

## Three designs

- **A, reading list**: Apple's row and macOS's state. Number, name, payer with its mark, state, chevron.
- **B, path**: numbered circles on a line; the one that is next is filled.
- **C, one line**: mark, name, payer and state in columns; two lines on a phone.

**Built: A.** Move up and Move down keep the row open and the focus on the button pressed. Not built: Alt+arrows, and
the place said aloud after a move.
