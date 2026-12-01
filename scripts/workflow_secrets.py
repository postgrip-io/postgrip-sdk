#!/usr/bin/env python3
"""Keep workflow secrets out of job-wide environments and install/build steps.

Policy: docs/design/smoke-credential-isolation-20261201.md. A
`${{ secrets.* }}` expression may appear only in:

- a step's `env:` or `with:` mapping, or
- the `secrets:` mapping of a job that calls a reusable workflow, which applies
  this same policy to its own steps.

It may not appear in workflow-level or job-level `env:`, in a job container, or
interpolated into a `run:` script. A step that receives a secret may not
install packages or build artifacts. Do those in an earlier step or a separate
job that has no secret.

The parser tracks YAML block-mapping indentation, the only form these
workflows use. A secret it cannot place in an allowed key path is a finding,
so unusual spellings fail closed.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
import re
import sys

from workflow_pins import ROOT, WORKFLOW_DIR, Finding, logical_lines, split_commands


SECRET = re.compile(r"\$\{\{[^}]*\bsecrets\s*(?:\.|\[)")
KEY_LINE = re.compile(r"""^(?P<indent>\s*)(?P<item>-\s+)?(?P<key>[A-Za-z0-9_.\-]+|"[^"]*"|'[^']*')\s*:(?:\s+(?P<value>.*))?$""")
ITEM_LINE = re.compile(r"^(?P<indent>\s*)-(?:\s+(?P<value>.*))?$")
BLOCK_SCALAR = re.compile(r"^[|>][-+0-9]*\s*(?:#.*)?$")


@dataclass
class Step:
    line: int
    secret_lines: list[int] = field(default_factory=list)
    run: list[tuple[int, str]] = field(default_factory=list)


def parse(text: str) -> list[tuple[int, tuple[str, ...], str]]:
    """Each non-blank line as (line, key path, text). Scalar content gets the path of its key."""
    result: list[tuple[int, tuple[str, ...], str]] = []
    stack: list[tuple[int, str]] = []  # (indent, path element)
    scalar: tuple[int, tuple[str, ...]] | None = None  # (key indent, path) of an open block scalar
    for number, raw in enumerate(text.splitlines(), start=1):
        if not raw.strip():
            continue
        indent = len(raw) - len(raw.lstrip())
        if scalar is not None:
            if indent > scalar[0]:
                result.append((number, scalar[1], raw.strip()))
                continue
            scalar = None
        if raw.lstrip().startswith("#"):
            continue
        key_match = KEY_LINE.match(raw)
        item_match = ITEM_LINE.match(raw) if key_match is None else None
        if key_match is None and item_match is None:
            # A continuation of a plain or flow scalar: keep the current path.
            result.append((number, tuple(element for _, element in stack), raw.strip()))
            continue
        while stack and stack[-1][0] >= indent:
            stack.pop()
        if item_match is not None:
            stack.append((indent, f"-@{number}"))
            result.append((number, tuple(element for _, element in stack), item_match.group("value") or ""))
            continue
        key = key_match.group("key").strip("\"'")
        if key_match.group("item"):
            stack.append((indent, f"-@{number}"))
            indent += len(key_match.group("item"))
        stack.append((indent, key))
        path = tuple(element for _, element in stack)
        value = key_match.group("value") or ""
        result.append((number, path, value))
        if BLOCK_SCALAR.match(value.strip()):
            scalar = (indent, path)
    return result


def secret_allowed(path: tuple[str, ...]) -> bool:
    if len(path) >= 5 and path[0] == "jobs" and path[2] == "steps" and path[3].startswith("-@"):
        return path[4] in {"env", "with"}
    return len(path) >= 3 and path[0] == "jobs" and path[2] == "secrets"


def installs_or_builds(command: list[str]) -> bool:
    for index, token in enumerate(command):
        name = token.rsplit("/", 1)[-1]
        following = command[index + 1] if index + 1 < len(command) else ""
        if name in {"pip", "pip3"} and following in {"install", "wheel", "download"}:
            return True
        if name == "npm" and following in {"install", "i", "in", "add", "ci", "pack", "rebuild"}:
            return True
        if name == "bun" and following in {"install", "i", "add", "build", "x"}:
            return True
        if name == "go" and following in {"install", "build", "get", "generate"}:
            return True
        if name in {"uv", "uvx", "npx", "bunx", "pipx"}:
            return True
        if token == "-m" and following in {"build", "pip"}:
            return True
        if name in {"check_release_artifacts.py", "make", "setup.py"}:
            return True
    return False


def check_workflow(label: str, text: str) -> list[Finding]:
    findings: list[Finding] = []
    steps: dict[str, Step] = {}
    for number, path, value in parse(text):
        step_key = None
        if len(path) >= 4 and path[0] == "jobs" and path[2] == "steps" and path[3].startswith("-@"):
            step_key = path[3]
            step = steps.setdefault(step_key, Step(int(step_key[2:])))
            if len(path) >= 5 and path[4] == "run":
                step.run.append((number, value))
        if not SECRET.search(value):
            continue
        if step_key is not None and len(path) >= 5 and path[4] == "run":
            findings.append(Finding(label, number, "pass secrets through step env, not interpolated into run"))
        elif not secret_allowed(path):
            where = "/".join(element for element in path if not element.startswith("-@")) or "(top level)"
            findings.append(Finding(label, number, f"secret at {where}: expose secrets only in the step that uses them"))
        elif step_key is not None:
            steps[step_key].secret_lines.append(number)
    for step in steps.values():
        if not step.secret_lines or not step.run:
            continue
        script = "\n".join(value for _, value in step.run)
        for number, line in logical_lines(script):
            try:
                commands = split_commands(line)
            except ValueError as exc:
                findings.append(Finding(label, step.line, f"cannot tokenize a credential-bearing step: {exc}"))
                break
            if any(installs_or_builds(command) for command in commands):
                findings.append(Finding(
                    label, step.secret_lines[0],
                    "a step with secrets installs or builds; move that work to a step or job without secrets",
                ))
                break
    return findings


def check_repository(root: Path = ROOT) -> list[Finding]:
    findings: list[Finding] = []
    for path in sorted((root / WORKFLOW_DIR).glob("*.y*ml")):
        findings.extend(check_workflow(path.relative_to(root).as_posix(), path.read_text(encoding="utf-8")))
    return findings


def main() -> int:
    findings = check_repository()
    for finding in findings:
        print(finding, file=sys.stderr)
    if findings:
        print(f"{len(findings)} workflow secret exposure finding(s)", file=sys.stderr)
        return 1
    print("Workflow secrets reach only the steps that use them.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
