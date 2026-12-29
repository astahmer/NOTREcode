# How should a pull request's page show its description and the pictures in it?

Draw the description as its forge does, pictures in place, and read each picture through the server: the page's policy
allows no outside address, and a picture loaded straight from a stranger's site would tell that site who is reading.

## References

1. GitHub, anonymized URLs: <https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/about-anonymized-urls>
   (documented, read 2026-12-28). GitHub serves a description's outside pictures through its own proxy, so that the
   reader is not trackable; a picture that needs a sign-in cannot be shown that way.
2. GitLab, project Markdown uploads: <https://docs.gitlab.com/api/project_markdown_uploads/> (documented, read
   2026-12-28). An uploaded file is read from the project's API with a token, by its secret and file name.
3. Pull request 167 of this repository, read with the new page on 2026-12-28: a Before and After table of four pictures
   kept on the author's fork, a folded part and a task list.

## Findings

| Finding                                         | Who | How known  | Ours before            | Verdict                                                               |
| ----------------------------------------------- | --- | ---------- | ---------------------- | --------------------------------------------------------------------- |
| Pictures come through the forge, not the author | 1   | documented | the address, as a link | adapt: the server reads what the forge holds; other sites stay links  |
| An upload is read through the project's API     | 2   | documented | none                   | adopt, with the configured token                                      |
| Before and After stand side by side in a table  | 3   | seen       | two links              | adopt: pictures share the column's width, a press opens the full size |
| Long parts are folded in `<details>`            | 3   | seen       | the tags shown as text | adopt                                                                 |
