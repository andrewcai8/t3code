from pathlib import Path
import json
import os
import subprocess
import sys
import tempfile


def provider(name, models, option, levels):
    return {
        "providerInstanceId": name,
        "canRunChildTask": True,
        "models": [{"id": model, "options": [{"id": option, "values": levels}]} for model in models],
    }


skills = Path(sys.argv[1]).resolve(strict=True)
installer = Path(__file__).with_name("apply-shared-host-defaults.py")
with tempfile.TemporaryDirectory() as tmp:
    home = Path(tmp)
    (home / ".claude").mkdir()
    (home / ".claude/skills").symlink_to(skills, target_is_directory=True)
    agents = home / ".codex/AGENTS.md"
    agents.parent.mkdir()
    original = "bug-fix: gpt-6-astra\narena runners: gpt-6-astra, gpt-6-astra\n\nHost operating rules.\n"
    agents.write_text(original)
    sheet = home / ".config/t3-pstack/models.md"
    sheet.parent.mkdir(parents=True)
    target = home / "source-models.md"
    previous = ("# Local settings\nsession hook: off\narena runners: "
                "team_claude/claude-fable-5-2 effort=high, claudeAgent/claude-opus-5-5 effort=high, "
                "team_gemini/gemini-4-neon thought_level=xhigh\n")
    target.write_text(previous)
    sheet.symlink_to(target)
    catalog = home / "catalog.json"
    codex = provider("shared_codex", ["gpt-6.2-astra"], "reasoningEffort", ["high", "xhigh"])
    providers = [codex]
    for name in ("claudeAgent", "team_claude"):
        providers.append(provider(name, ["claude-opus-5-5", "claude-fable-5-2"], "effort", ["high", "xhigh"]))
    for name in ("antigravity", "team_gemini"):
        providers.append(provider(name, ["gemini-4-neon"], "thought_level", ["xhigh"]))
    catalog.write_text(json.dumps({"providers": providers}))
    command = [sys.executable, str(installer), "shared_codex", str(catalog)]
    env = {**os.environ, "HOME": str(home)}
    codex["canRunChildTask"] = False
    disabled = home / "disabled.json"
    disabled.write_text(json.dumps({"providers": providers}))
    result = subprocess.run([*command, str(disabled)], env=env, capture_output=True)
    assert result.returncode and b"cannot run child tasks" in result.stderr + result.stdout
    assert agents.read_text() == original and sheet.read_text() == previous
    subprocess.run(command, env=env, check=True)
    assert "bug-fix: gpt-6.2-astra" in agents.read_text() and "Host operating rules." in agents.read_text()
    assert "arena runners: gpt" not in agents.read_text() and "gpt-6-astra" not in agents.read_text()
    assert sheet.is_symlink() and "session hook: off" in sheet.read_text()
    assert sheet.read_text().count("shared_codex/gpt-6.2-astra reasoningEffort=high") == 2
    assert "team_claude/claude-fable-5-2" in sheet.read_text() and "team_gemini/gemini-4-neon" in sheet.read_text()
    assert "interrogate reviewers: claudeAgent/claude-fable-5-2" in sheet.read_text()
    modified = [p.stat().st_mtime_ns for p in (agents, sheet)]
    subprocess.run(command, env=env, check=True)
    assert modified == [p.stat().st_mtime_ns for p in (agents, sheet)]
