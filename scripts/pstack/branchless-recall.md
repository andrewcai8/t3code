**Branchless repositories.** When `docs/shipping/LANDING.md` rules out PRs or trunk uses `Change-Id:` trailers in place of PR numbers, verify local heads with `bun ship/cli/ship.ts check-merged <sha...>`. Replay changes commit IDs.
Check reverts with `bun ship/cli/ship.ts show <sha>` and tag threads `[landed <short-sha>]` or `[reverted <short-sha>]`.
If an older checkout lacks `ship check-merged` or `ship show`, fall back to `git show`, `git log --grep='^Revert '` and `docs/shipping/DECISIONS.tsv` when present.
