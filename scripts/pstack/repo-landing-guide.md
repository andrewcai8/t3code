**Repository landing guide first.** Before step 1, check whether trunk has a landing guide: `git fetch origin <trunk> && git cat-file -e origin/<trunk>:docs/shipping/LANDING.md`. When it does, read that file in full at `origin/<trunk>`. It is how every PR in this repository lands, and it overrides the merge queue rule below and every merge command in the steps:

- Steps 1 to 3 still pick the verified run, but each verdict also takes the form the guide asks for, posted on the PR at the exact head.
- Step 4's merge becomes the guide's landing step. Do not run `gh pr merge` or `origin pr merge` and do not arm `--auto` unless the guide says to.
- A PR has landed only when the guide's proof of landing holds. Report one that is only labeled or closed as waiting, not landed.
- A hold the guide names, or one announced in a thread it names, stops new landings until it lifts.

When trunk has no landing guide, go on to the merge queue rule.
