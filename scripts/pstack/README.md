# pstack build

`build.sh` builds the pstack this fork's cloud environments use: [chhoumann/t3-pstack](https://github.com/chhoumann/t3-pstack) at a release, flattened from its Claude Code and Codex plugin into plain skill directories. t3-pstack is cursor/plugins `pstack` with its Cursor mechanics rewritten for T3 (`delegate_task` panels across providers, `schedule_task`, `watch_pull_request`), and it carries its own upstream sync. Claude and Codex read the same skills.

The `pstack-skills` workflow builds t3-pstack's newest `v*` tag daily and when a push to `main` changes `scripts/pstack/` or the workflow. It replaces both archives on the `pstack-skills` release. Pull requests test the build without publishing. A host whose `provisioning.skills` entries name those archives as `url` follows them ([cloud provisioning](../../docs/operations/cloud-provisioning.md)). Both archive names carry the same skills.

## Shared Linux and macOS hosts

On hosts that mirror one account's pstack files to other users, apply the shared defaults as the source user (Andrew on the current hosts). Use the `apply-shared-host-defaults.py` file from this directory or the `pstack-skills` release. The source account needs the installed setup-pstack skill, its existing Codex instructions, and its T3 model sheet.

Choose a Codex provider instance available to the recipients. Save the `orchestrator_capabilities` result with its `providers` array for each distinct provider configuration. Include the entries for the models used by the sheet. The example below uses a provider named `shared_codex`.

```sh
python3 apply-shared-host-defaults.py shared_codex catalog.json
```

Pass additional catalog files as further arguments. The command validates the proposed sheet against every supplied catalog before updating either file. The next host sync distributes GPT-6.2 Astra at session effort for ordinary Codex work and Fable 5.2 high, Astra high, and Gemini 4 Neon xhigh for both panels. Claude's ordinary roles, the Arena judge pool in the sheet, and personal opt-outs keep their existing settings. Running the command again with the same inputs leaves both files in place.

Roll out a new policy by applying its version in the source account on each machine. Publishing the release makes the command available to those accounts.

## Building the skill archives

Flattening drops the plugin's hooks and manifests. Two plugin-root files move into skills: the agent briefs into `poteto-mode/agents/` and `models.json` beside `setup-pstack`, with the references that name them rewritten. The build fails, and the workflow keeps the last good build, when a skill names a `<plugin root>/` file or a script reads a relative path the flattened tree lacks.

Neither cursor/plugins nor t3-pstack lands through a merge queue, so the build puts `merge-queue-landing.md` above the first step of poteto-mode's Shipping playbook and ships `github-merge-queue-label.sh` beside it. A repository with a Trunk `trunk-merge-queue-submit` label, or a Graphite `graphite` or `merge-queue` label, then lands by labeling, not `gh pr merge`. Trunk wins, because a repository migrating from Graphite to Trunk keeps the Graphite labels while both queues run. The rule goes in at the step list instead of patching the playbook's prose, because the overlay patch this replaced stopped applying whenever upstream reworded a step.

`repo-landing-guide.md` takes precedence over the queue. Shipping, Autopilot-full, Opening a PR and Babysit read `docs/shipping/LANDING.md` from the freshly fetched ship or origin trunk. A failed fetch stops the playbook. PR repositories keep the guide's verdict and landing proof requirements. Branchless repositories such as megpt-mono skip PRs and put the briefing in the commit body. The guide controls preflight, cross-family review, submission and confirmation.

`branchless-why.md` points Why to the commit rationale and review notes. `branchless-recall.md` tells Recall how to verify landings and reverts after replay changes a commit ID. `branchless-ketchup.md` tells Ketchup how to check submissions.

`worktree-audit.sh` runs `bun ship/cli/ship.ts check-merged --json` from the main worktree in batches of up to 200 distinct heads. Open and draft PRs keep priority. Ship can supersede a closed PR, hold an in-flight submission or flag a reverted change for review. If ship is offline or lacks the command, the usual Git and PR checks still apply.

Arena passes the current machine's `environmentId` from `t3_environment_read` when it needs to read a candidate's worktree locally. The build adds this instruction only while upstream lacks it. Missing headings or changed script anchors fail the build, as does a failed `bash -n` on the generated audit.

The build puts `rerun-the-winner.md` above the first step of the Hillclimb and Eval playbooks the same way. Upstream keeps a Hillclimb change, and promotes an Eval variant, on the run that picked it, and that run overstates the gain. The rule measures the noise floor from two runs of the unchanged code, launches each control with what it is compared with, and reruns the winner in a fresh run before keeping it. Each rule goes in through `insert_rule`, which fails the build when a playbook loses its heading or first step.

`models.json` here holds the fork's model tiers. The build writes them over t3-pstack's and runs t3-pstack's generator, which restamps each skill's default models. Every role defaults to Claude Opus 5.5, with swarm workers on the `fast` tier at `effort=high`. The `panel` tier (arena runners, interrogate reviewers) and the `judges` tier (arena's cross-judge pool) keep t3-pstack's own seats, Fable 5.2, Opus 5.5, and Gemini 4 Neon on Antigravity, because t3-pstack rejects a list tier drawn from one model family and Codex is disabled on the cloud hosts these archive defaults serve. The build fails with `tiers has no "<name>"` when t3-pstack changes its tier set; match `models.json` to the `tiers` in t3-pstack's `plugins/pstack/models.json`. A `~/.config/t3-pstack/models.md` sheet on a machine still overrides any role.
