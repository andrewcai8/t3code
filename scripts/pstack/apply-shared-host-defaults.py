#!/usr/bin/env python3
"""Update the source account that the shared-host pstack sync mirrors."""

import argparse
import os
import re
import stat
import subprocess
import tempfile
from contextlib import ExitStack
from pathlib import Path


PANEL_ROLES = ("arena runners", "interrogate reviewers")
CODEX_GUIDANCE = (
    "When Codex is the main agent, use gpt-6.2-astra at the session's reasoning effort for ordinary subagents. "
    "For arena runners, the arena cross-judge pool, and interrogate reviewers, "
    "read the matching rows in ~/.config/t3-pstack/models.md."
)


def codex_instructions(text):
    text = re.sub(
        r"^(?:arena runners|arena cross-judge pool|interrogate reviewers): [^\n]*\n?",
        "",
        text,
        flags=re.MULTILINE,
    )
    text = re.sub(
        r"^([a-z][a-z ,-]*: )(gpt-6-astra(?:, gpt-6-astra)*)$",
        lambda row: row[1] + row[2].replace("gpt-6-astra", "gpt-6.2-astra"),
        text,
        flags=re.MULTILINE,
    )
    if CODEX_GUIDANCE not in text.splitlines():
        text = CODEX_GUIDANCE + "\n\n" + text
    return text


def provider_for(seats, model, default):
    for entry in seats:
        provider, _, configured_model = entry.strip().partition(" ")[0].partition("/")
        if configured_model == model:
            return provider
    return default


def panel_sheet(text, codex_provider):
    for role in PANEL_ROLES:
        row = re.search(rf"^{role}: (.*)$", text, re.MULTILINE)
        seats = row[1].split(",") if row else []
        claude = provider_for(seats, "claude-fable-5-2", "claudeAgent")
        gemini = provider_for(seats, "gemini-4-neon", "antigravity")
        line = (
            f"{role}: {claude}/claude-fable-5-2 effort=high, "
            f"{codex_provider}/gpt-6.2-astra reasoningEffort=high, "
            f"{gemini}/gemini-4-neon thought_level=xhigh"
        )
        if row:
            text = text[:row.start()] + line + text[row.end():]
        else:
            text += ("" if not text or text.endswith("\n") else "\n") + line + "\n"
    return text


def stage_update(path, transform, cleanup):
    before = path.read_text(encoding="utf-8")
    after = transform(before)
    if before == after:
        return path
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as staged:
        candidate = Path(staged.name)
        cleanup.callback(candidate.unlink, missing_ok=True)
        staged.write(after.encode("utf-8"))
        os.fchmod(staged.fileno(), stat.S_IMODE(path.stat().st_mode))
    return candidate


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("codex_provider", help="Codex provider instance available to the recipients")
    parser.add_argument("catalog", nargs="+", help="orchestrator_capabilities JSON with a providers array")
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9_-]+", args.codex_provider):
        parser.error("expected a T3 provider instance ID")

    home = Path.home()
    sheet = (home / ".config/t3-pstack/models.md").resolve(strict=True)
    agents = (home / ".codex/AGENTS.md").resolve(strict=True)
    checker_path = Path("skills/setup-pstack/scripts/t3-sheet.mjs")
    checker = home / ".claude" / checker_path
    if not checker.is_file():
        checker = home / ".codex" / checker_path
    if not checker.is_file():
        parser.error("install the setup-pstack skill in the source account first")

    with ExitStack() as cleanup:
        new_sheet = stage_update(sheet, lambda text: panel_sheet(text, args.codex_provider), cleanup)
        new_agents = stage_update(agents, codex_instructions, cleanup)
        for catalog in args.catalog:
            check = subprocess.run(["node", checker, new_sheet, catalog])
            if check.returncode:
                raise SystemExit(check.returncode)
        for candidate, path in ((new_sheet, sheet), (new_agents, agents)):
            if candidate != path:
                os.replace(candidate, path)
                print(f"Updated {path}")


if __name__ == "__main__":
    main()
