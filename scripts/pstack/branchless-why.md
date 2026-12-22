**Branchless repositories.** When `docs/shipping/LANDING.md` rules out PRs or trunk uses `Change-Id:` trailers in place of PR numbers, read the full commit message for rationale, review trailers and auto-revert details.
Run `bun ship/cli/ship.ts show <sha-or-change-id>` for cross-family review notes, proof and revert links.
If an older checkout lacks `ship show`, fall back to `git show`, `git log --grep='^Revert '` and `docs/shipping/DECISIONS.tsv` when present.
