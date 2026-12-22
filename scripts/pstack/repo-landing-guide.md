**Repository landing guide first.** Check `docs/shipping/LANDING.md` before any PR or landing step.

- If `ship/cli/ship.ts` exists, run `bun ship/cli/ship.ts fetch`, then `git cat-file -e refs/remotes/ship/main:docs/shipping/LANDING.md`.
- Otherwise run `git fetch origin <trunk>`, then `git cat-file -e origin/<trunk>:docs/shipping/LANDING.md`.

If the fetch fails, stop and report it. Never fall through to a queue or `gh pr merge` on failure. If the guide is absent after a successful fetch, continue with the usual playbook. Otherwise read the full guide with `git show` at the same ref and path. It overrides the queue and the steps below. Pause new landings during holds announced in the guide or a thread it names.

**Branchless landing.** When the guide forbids PRs, skip the queue and all PR steps. Never open or link a GitHub PR. Skip `gh pr create`, `pull_request_create`, `link_pull_request`, `babysit`, `watch_pull_request` and `make-pr-easy-to-review`.

- Put the briefing in the commit body so `git log` on `main` preserves the rationale. Use `## Why`, `## What changed`, `## Tradeoffs` and `## Verification` in order. Drop empty sections and keep it under 40 lines.
- When authorized to land, follow the guide for preflight checks, independent cross-family review (`ship review`) and submission (`ship submit --wait`). For `bun ship/cli/ship.ts`, confirm landing only on `landed <sha> seq=<N>`.

**PR landing.** When the guide uses PRs, keep the verified run from Shipping. Follow the guide's verdict format and head requirements. If it requires an exact-head verdict, get a fresh one after a rebase even when the patch ID matches. Use the guide's landing command. Run `gh pr merge`, `origin pr merge` or `--auto` only if it says to. If the guide defines its own proof, skip `watch-pr --queued-stack` and use that proof even when GitHub never sets `mergedAt`. Report a labeled or closed PR as pending until you have proof.
