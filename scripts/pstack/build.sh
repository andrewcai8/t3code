#!/usr/bin/env bash
# Builds the pstack this fork's cloud environments get: chhoumann/t3-pstack, a T3 port of
# cursor/plugins pstack, with this fork's model tiers, flattened from its Claude Code and Codex
# plugin into plain skill directories. Claude and Codex read the same tree. Needs node and bun.
#
# usage: build.sh <t3-pstack clone> <revision> <out>
# Writes <out>/skills, then prints "<version> <commit>".
# Exits non-zero without writing <out> when a skill names a plugin file the build drops.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
clone="$1"
commit="$(git -C "$clone" rev-parse --verify "$2^{commit}")"
out="$3"

scratch="$(mktemp -d)"
cleanup() {
  git -C "$clone" worktree remove --force "$scratch/tree" >/dev/null 2>&1 || true
  rm -rf "$scratch"
}
trap cleanup EXIT
git -C "$clone" worktree add -q --detach "$scratch/tree" "$commit"
tree="$scratch/tree"

# This fork's model tiers (models.json beside this script) replace t3-pstack's, and its own
# generator restamps every skill's Models section from them.
node -e 'const fs = require("fs"); const [policy, tiers] = process.argv.slice(1);
  const p = JSON.parse(fs.readFileSync(policy, "utf8")); p.tiers = JSON.parse(fs.readFileSync(tiers, "utf8"));
  fs.writeFileSync(policy, JSON.stringify(p, null, 2) + "\n");' "$tree/plugins/pstack/models.json" "$here/models.json"
(cd "$tree" && bun install --frozen-lockfile --silent && bun tools/generate.mjs) >&2
cp -R "$tree/plugins/pstack" "$scratch/pstack"
skills="$scratch/pstack/skills"

# The skills read agent briefs at `<plugin root>/agents/`, beside `skills/`. A box receives
# only skill directories, so the briefs move into poteto-mode and the references follow.
mv "$scratch/pstack/agents" "$skills/poteto-mode/agents"
find "$skills" -name '*.md' -exec perl -pi -e 's|<plugin root>/agents/|<plugin root>/skills/poteto-mode/agents/|g' {} +
mv "$scratch/pstack/models.json" "$skills/setup-pstack/models.json"
perl -pi -e 's|"\.\./\.\./\.\./models\.json"|"../models.json"|' "$skills/setup-pstack/scripts/t3-sheet.mjs"
if ! grep -q '"\.\./models\.json"' "$skills/setup-pstack/scripts/t3-sheet.mjs"; then
  echo "t3-sheet.mjs at t3-pstack $commit no longer reads ../../../models.json; update build.sh to its new path." >&2
  exit 1
fi
# This fork's rules go in above a playbook's first step rather than as patches on its prose,
# which upstream rewrites too often for a patch to hold.
# usage: insert_rule <playbook> <snippet> <rule name>
insert_rule() {
  local playbook="$skills/poteto-mode/playbooks/$1.md" snippet="$here/$2"
  local heading lead
  heading="$(head -n1 "$playbook")"
  lead="$(head -n1 "$snippet" | grep -oE '^\*\*[^*]+\*\*')"
  if [[ "$heading" != "### "* ]] || ! grep -q '^1\. ' "$playbook"; then
    echo "$1.md at t3-pstack $commit lost its heading or first step; update build.sh's $3 rule." >&2
    exit 1
  fi
  RULE="$(cat "$snippet")" perl -0pi -e 's/^(?=1\. )/$ENV{RULE}\n\n/m' "$playbook"
  grep -qF "$lead" "$playbook" || {
    echo "build.sh could not place the $3 rule in $1.md at t3-pstack $commit." >&2
    exit 1
  }
}

# usage: insert_after_heading <rel-skill-path> <snippet> <rule name>
insert_after_heading() {
  local file="$skills/$1" rule
  rule="$(cat "$here/$2")"
  if ! RULE="$rule" awk '
    NR == 1 && /^---$/ { frontmatter = 1; print; next }
    frontmatter && /^---$/ { frontmatter = 0 }
    { print }
    !frontmatter && !placed && /^(#|###) .+/ {
      print "\n" ENVIRON["RULE"]
      placed = 1
    }
    END { if (!placed || !length(ENVIRON["RULE"])) exit 1 }
  ' "$file" > "$scratch/with-rule"; then
    echo "build.sh could not place the $3 rule after the heading in $1 at t3-pstack $commit." >&2
    exit 1
  fi
  mv "$scratch/with-rule" "$file"
}

# Consult the repository's guide before opening a PR or choosing a landing path.
insert_rule shipping repo-landing-guide.md repo-landing-guide
insert_rule autopilot-full repo-landing-guide.md repo-landing-guide
insert_after_heading poteto-mode/playbooks/opening-a-pr.md repo-landing-guide.md repo-landing-guide
insert_after_heading poteto-mode/playbooks/babysit.md repo-landing-guide.md repo-landing-guide
for skill in why recall ketchup; do
  insert_after_heading "$skill/SKILL.md" "branchless-$skill.md" "branchless-$skill"
done
# Neither upstream lands through a Trunk or Graphite merge queue.
insert_rule shipping merge-queue-landing.md merge-queue
# Upstream keeps a change, or promotes a variant, on the same run that picked it.
insert_rule hillclimb rerun-the-winner.md rerun-the-winner
insert_rule eval rerun-the-winner.md rerun-the-winner

# Replace one literal anchor with stdin. Stop on upstream drift before packaging the skills.
replace_once() {
  ANCHOR="$2" REPLACEMENT="$(cat)" perl -0pi -e '
    s/\Q$ENV{ANCHOR}\E/$ENV{REPLACEMENT}/g == 1
      or die "Expected one occurrence of $ENV{ANCHOR} in $ARGV\n";
  ' "$1"
}

arena="$skills/arena/SKILL.md"
if ! grep -qF t3_environment_read "$arena"; then
  replace_once "$arena" 'On T3 that worktree comes from' <<'RULE'
In T3 Code, a `delegate_task` child with its own worktree can start on another linked machine, so pass this environment's own id (from `t3_environment_read`) as `environmentId` for each candidate you will read here. On T3 that worktree comes from
RULE
  grep -q '^4\. .*t3_environment_read.*On T3 that worktree comes from' "$arena" || {
    echo "build.sh could not place the environmentId rule in arena step 4 at t3-pstack $commit." >&2
    exit 1
  }
fi

audit="$skills/poteto-mode/scripts/worktree-audit.sh"
replace_once "$audit" '[ -s "$prs" ] || echo "[]" > "$prs"' <<'SH'
[ -s "$prs" ] || echo "[]" > "$prs"

# Replay changes the SHA. Ship accepts up to 200 distinct heads per request.
ship_merged=""
if [ -f "$main_wt/ship/cli/ship.ts" ] && command -v bun >/dev/null 2>&1; then
	ship_heads=()
	while read -r sha; do
		ship_heads+=("$sha")
	done < <(git worktree list --porcelain | awk '
		/^worktree / { n++ }
		n > 1 && /^HEAD [0-9a-f]{40}$/ { if (!seen[$2]++) print $2 }
	')
	if [ "${#ship_heads[@]}" -gt 0 ]; then
		ship_merged=$(mktemp)
		(
			set -o pipefail
			cd "$main_wt" || exit 1
			for ((i = 0; i < ${#ship_heads[@]}; i += 200)); do
				bun ship/cli/ship.ts check-merged --json "${ship_heads[@]:i:200}" || exit 1
			done | jq -s 'map(.results? // .) | add // []'
		) > "$ship_merged" 2>/dev/null || echo '[]' > "$ship_merged"
	fi
fi
SH
replace_once "$audit" '[ -z "$pr" ] && pr="-"' <<'SH'
[ -z "$pr" ] && pr="-"
	if [ "$merged" = no ] && [ -s "$ship_merged" ] && [[ "$pr" != */open && "$pr" != */draft ]]; then
		if ship_result=$(jq -er --arg head "$head" '
			(if type == "array" then first(.[] | select((.sha // .commit) == $head))
			 else .[$head] end)
			| if .state == "landed" then
				if .revertedByCommit != null then "no ship:reverted"
				elif .landedCommit != null then "YES ship:\(.landedCommit[0:7])"
				else "YES ship:landed" end
			  elif (.state | IN("queued", "screening", "screened", "batched")) then "no ship:\(.state)"
			  else empty end' "$ship_merged" 2>/dev/null); then
			read -r merged pr <<< "$ship_result"
		fi
	fi
SH
replace_once "$audit" 'case "$pr" in */open|*/draft) bucket=hold-open-pr ;; *)' <<'SH'
case "$pr" in
		*/open|*/draft|ship:queued|ship:screening|ship:screened|ship:batched) bucket=hold-open-pr ;;
		ship:reverted) bucket=review ;;
		*)
SH
replace_once "$audit" '[ "$pr" != "-" ]' <<'SH'
[[ "$pr" == */merged || "$pr" == */closed ]]
SH
replace_once "$audit" 'rm -f "$prs"' <<'SH'
rm -f "$prs" ${ship_merged:+"$ship_merged"}
SH
bash -n "$audit"

cp "$here/github-merge-queue-label.sh" "$skills/poteto-mode/scripts/github-merge-queue-label.sh"
mkdir "$skills/poteto-mode/licenses"
cp "$tree"/LICENSE* "$tree"/NOTICE*.md "$skills/poteto-mode/licenses/"
# Only the skill directories ship, so the checks below see only them.
find "$scratch/pstack" -mindepth 1 -maxdepth 1 ! -name skills -exec rm -rf {} +

missing="$(
  { grep -rhoE '<plugin root>/[A-Za-z0-9_./-]*[A-Za-z0-9_/-]' "$skills" || true; } | sort -u | while read -r ref; do
    test -e "$scratch/pstack/${ref#<plugin root>/}" || echo "$ref"
  done
  { grep -rnoE --include='*.mjs' --include='*.js' --include='*.ts' 'new URL\("[^"]+", import\.meta\.url\)' "$skills" || true; } | while IFS=: read -r file _ ref; do
    rel="$(sed -E 's/new URL\("([^"]+)".*/\1/' <<<"$ref")"
    target="$(cd "$(dirname "$file")" && realpath -m "$rel")"
    case "$target" in "$skills"/*) test -e "$target" || echo "$file reads $rel" ;; *) echo "$file reads $rel" ;; esac
  done
)"
if [ -n "$missing" ]; then
  printf 'Skills at t3-pstack %s read plugin files the flattened build lacks:\n%s\n' "$commit" "$missing" >&2
  exit 1
fi

rm -rf "$out"
mkdir -p "$out"
cp -R "$skills" "$out/skills"
echo "$(cat "$tree/VERSION") $commit"
