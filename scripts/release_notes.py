#!/usr/bin/env python3
"""Writes the notes of a release from the commits since the previous published release.

The commit types pick the groups (feat 新功能, fix 修复, anything else 改进) and leave out repository maintenance
(ci, test, docs, build, chore, style); a model rewrites each commit as one line a
user can follow when RELEASE_NOTES_BASE_URL, RELEASE_NOTES_API_KEY and RELEASE_NOTES_MODEL are set (an OpenAI
chat-completions endpoint). Without them, or when the model fails or answers in another shape, each line is the
commit's own summary, so a release never waits on the model. Notes the model wrote end with MARKER; .github/workflows/
notes.yml writes again, each hour, those of a release that went out without it.

    python3 scripts/release_notes.py v0.1.2 > notes.md
"""
import json
import os
import re
import subprocess
import sys
import urllib.request
from typing import Dict, List, Mapping, Optional, Set, Tuple

TAG = re.compile(r"^v\d+\.\d+\.\d+$")
GROUPS = ("新功能", "改进", "修复")
# Repository maintenance a user never notices; the model was told to blank these and once did not (v0.1.2).
MAINTENANCE = frozenset({"ci", "test", "docs", "build", "chore", "style"})
SUBJECT = re.compile(r"^(?P<type>[a-z]+)(?:\([^)]*\))?!?:\s*(?P<summary>.+)$")
# A commit body ends with how it was checked (验证…, 未做…); the notes are about the change alone.
CHECKS = re.compile(r"^(验证|未做)", re.M)
MODEL_TIMEOUT_S = 120
# Ends the notes the model wrote, and notes written by hand; a release without it gets its notes written again.
MARKER = "<!-- notes:written -->"

INSTRUCTIONS = """你在为开源项目 AnonHub 写发布说明，读者是部署和使用它的人。下面是编了号的提交，为每个提交写一句话，说用户能感知到的结果。
- 只用中文，一句不超过 40 个字。
- 不写工具名、参数名、配置键、具体实现和验证过程。
- 只改 CI、发版和打包流程、测试、文档或仓库维护、用户感知不到的提交，写空字符串。
- 只输出一个 JSON 字符串数组：第 i 项对应第 i 个提交，项数和提交数相同，不要别的文字。"""

Commit = Tuple[str, str]


def git(*args: str) -> str:
    return subprocess.run(["git", *args], check=True, capture_output=True, text=True).stdout


def released_tags() -> Set[str]:
    """The tags of the published releases."""
    command = ["gh", "release", "list", "-L", "1000", "--exclude-drafts", "--json", "tagName", "-q", ".[].tagName"]
    return set(subprocess.run(command, check=True, capture_output=True, text=True).stdout.split())


def previous_tag(tag: str) -> Optional[str]:
    """The nearest v* tag before `tag` with a published release, or None for the first release. A tag whose release
    never went out (v0.1.12) has its commits told by the next release."""
    released = released_tags()
    candidate = tag
    while True:
        try:
            candidate = git("describe", "--tags", "--abbrev=0", "--match", "v*", f"{candidate}^").strip()
        except subprocess.CalledProcessError:
            return None
        if candidate in released:
            return candidate


def commits(tag: str, since: Optional[str]) -> List[Commit]:
    """(subject, body) of each commit after `since` up to `tag`, oldest first, merges left out."""
    span = f"{since}..{tag}" if since else tag
    out = git("log", "--reverse", "--no-merges", "--format=%s%x1f%b%x1e", span)
    found = []
    for record in out.split("\x1e"):
        record = record.strip("\n")
        if record:
            subject, _, body = record.partition("\x1f")
            found.append((subject.strip(), body.strip()))
    return found


def kind_and_summary(subject: str) -> Tuple[str, str]:
    match = SUBJECT.match(subject)
    return (match["type"], match["summary"]) if match else ("", subject)


def grouped(found: List[Commit], lines: Optional[List[str]] = None) -> str:
    """One bullet per commit under its group, the commit's summary unless `lines` gives one ("" leaves it out)."""
    groups: Dict[str, List[str]] = {name: [] for name in GROUPS}
    for index, (subject, _) in enumerate(found):
        kind, summary = kind_and_summary(subject)
        line = summary if lines is None else lines[index]
        if line:
            groups["新功能" if kind == "feat" else "修复" if kind == "fix" else "改进"].append(line)
    return "\n\n".join(f"## {name}\n" + "\n".join(f"- {line}" for line in items) for name, items in groups.items() if items) + "\n"


def described(body: str) -> str:
    """The body up to its verification record."""
    match = CHECKS.search(body)
    return (body[: match.start()] if match else body).strip()


def parsed(text: str, count: int) -> Optional[List[str]]:
    """The model's lines when it answered one string per commit and kept at least one, else None."""
    text = re.sub(r"^```[a-z]*\n|\n```\s*$", "", text.strip())
    try:
        lines = json.loads(text)
    except ValueError:
        return None
    if not isinstance(lines, list) or len(lines) != count or not all(isinstance(line, str) for line in lines):
        return None
    lines = [" ".join(line.split()).lstrip("- ") for line in lines]
    return lines if any(lines) else None


def ask_model(base_url: str, api_key: str, model: str, found: List[Commit]) -> str:
    listing = "\n\n".join(f"{index}. {subject}\n{described(body)}".strip() for index, (subject, body) in enumerate(found, 1))
    body = json.dumps(
        {"model": model, "temperature": 0.2, "messages": [{"role": "system", "content": INSTRUCTIONS}, {"role": "user", "content": listing}]}
    ).encode("utf-8")
    request = urllib.request.Request(
        base_url.rstrip("/") + "/chat/completions",
        data=body,
        # Cloudflare in front of a gateway refuses Python's default user agent (error 1010).
        headers={"content-type": "application/json", "authorization": f"Bearer {api_key}", "user-agent": "anonhub-release-notes"},
    )
    with urllib.request.urlopen(request, timeout=MODEL_TIMEOUT_S) as response:
        return json.load(response)["choices"][0]["message"]["content"]


def notes(tag: str, env: Mapping[str, str]) -> str:
    if not TAG.match(tag):
        raise SystemExit(f"not a release tag: {tag}")
    found = [commit for commit in commits(tag, previous_tag(tag)) if kind_and_summary(commit[0])[0] not in MAINTENANCE]
    if not found:
        raise SystemExit(f"no user-facing commits in {tag}")
    settings = [env.get(name, "") for name in ("RELEASE_NOTES_BASE_URL", "RELEASE_NOTES_API_KEY", "RELEASE_NOTES_MODEL")]
    if not all(settings):
        print("::warning::no model configured; the notes list the commit subjects", file=sys.stderr)
        return grouped(found)
    try:
        lines = parsed(ask_model(*settings, found), len(found))
    except Exception as error:  # noqa: BLE001 - any failure of the model falls back to the subjects
        print(f"::warning::the model wrote no notes ({type(error).__name__}); they list the commit subjects", file=sys.stderr)
        return grouped(found)
    if lines is None:
        print("::warning::the model did not answer one line per commit; the notes list the commit subjects", file=sys.stderr)
        return grouped(found)
    return grouped(found, lines) + "\n" + MARKER + "\n"


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("usage: release_notes.py <tag>")
    sys.stdout.write(notes(sys.argv[1], os.environ))
