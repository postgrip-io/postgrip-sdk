#!/usr/bin/env python3
"""Require immutable action references and pinned tool installs in workflows.

Policy: docs/design/workflow-dependency-pins-20261201.md; Dependabot keeps the
pins current (docs/design/workflow-pin-updates-20261201.md). Every workflow under
.github/workflows is checked, because the publishing workflows call ci.yml and
the documentation workflow deploys Pages.

- A remote `uses:` names a full 40-character commit SHA followed by a
  `# vX.Y.Z` comment; a `docker://` image names an `@sha256:` digest. Local
  `./` references are files in the same commit.
- `pip install` installs only hash-locked files from .github/requirements
  (`--require-hashes`) or local wheels with `--no-deps`.
- `python -m build` runs with `--no-isolation`, and Python artifact inspection
  with `--no-build-isolation`, so the backend comes from the hash-locked file.
- `npm install --global` names exact versions; a local `npm install` adds
  `--ignore-scripts` and names exact versions, local paths or computed values.
- `bun install` uses `--frozen-lockfile`.
- Installers with no reviewed pin form here (npx, pipx, uv tool, go install …)
  are refused.
- GitHub-hosted runner labels name an image version (`ubuntu-26.04`), never a
  moving `*-latest` label, anywhere in a workflow, including matrix values.

The scanner works on lines and fails closed: an installer line it cannot
tokenize, or a `uses:` it cannot read, is a finding rather than a pass.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import re
import shlex
import sys


ROOT = Path(__file__).resolve().parent.parent
WORKFLOW_DIR = Path(".github/workflows")
LOCK_DIR = Path(".github/requirements")

USES_LINE = re.compile(r"^\s*(?:-\s+)?uses:(.*)$")
# Other YAML spellings of a `uses` key, which this scanner refuses to guess at.
ANY_USES_KEY = re.compile(r"""(?:^|[\s{,\[])(["']?)uses\1\s*:""")
VERSION_COMMENT = re.compile(r"^v?\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z.-]+)?(?:$|\s)")
REMOTE_PINNED = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:/[^@\s]+)?@[0-9a-f]{40}$")
DOCKER_PINNED = re.compile(r"^docker://[^@\s]+@sha256:[0-9a-f]{64}$")

LOCK_PATH = re.compile(r"(?:^|/)\.github/requirements/[A-Za-z0-9_.-]+\.txt$")
NPM_EXACT = re.compile(
    r"^(?:@[a-z0-9-~][a-z0-9-._~]*/)?[a-z0-9-~][a-z0-9-._~]*@\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$"
)
LOCK_ENTRY = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9,._-]+\])?==[^\s;\\]+(?:\s*;[^\\]*)?$")
LOCK_HASH = re.compile(r"--hash=sha256:[0-9a-f]{64}$")
# GitHub moves these labels to a new OS release. Matched anywhere outside a
# comment line, so a matrix value or an expression cannot hide one.
LATEST_RUNNER = re.compile(r"\b(?:ubuntu|windows|macos)-latest\b")

# Words that mark a line worth tokenizing; other lines cannot install anything
# this policy governs.
TRIGGERS = re.compile(
    r"pip|npm|npx|bun|uv|build|go\s+(?:install|run)|gem|cargo|check_release_artifacts"
)
SEPARATORS = {"&&", "||", ";", "|", "&", "(", ")", ">", ">>", "<", "<<", ";;", "|&"}
REFUSED = {
    "pipx": "pipx has no hash-locked form here",
    "uvx": "uvx resolves tools at run time",
    "npx": "npx resolves packages at run time",
    "bunx": "bunx resolves packages at run time",
    "easy_install": "easy_install cannot verify hashes",
}


@dataclass(frozen=True)
class Finding:
    path: str
    line: int
    message: str

    def __str__(self) -> str:
        return f"{self.path}:{self.line}: {self.message}"


def uses_refusal(ref: str, comment: str) -> str | None:
    """Why a `uses:` reference is not immutable, or None when it is."""
    if ref.startswith("./"):
        return None
    if ref.startswith("docker://"):
        return None if DOCKER_PINNED.match(ref) else f"{ref}: pin docker:// images by @sha256: digest"
    if not REMOTE_PINNED.match(ref):
        return f"{ref}: pin actions to a full 40-character commit SHA"
    if not VERSION_COMMENT.match(comment):
        return f"{ref}: add a trailing '# vX.Y.Z' comment naming the pinned release"
    return None


def logical_lines(text: str) -> list[tuple[int, str]]:
    """Non-comment lines with shell backslash continuations joined."""
    result: list[tuple[int, str]] = []
    pending: tuple[int, str] | None = None
    for number, raw in enumerate(text.splitlines(), start=1):
        if pending is None and re.match(r"^\s*#", raw):
            continue
        line = raw.rstrip()
        if pending is not None:
            line = pending[1] + " " + line.strip()
            number = pending[0]
            pending = None
        if line.endswith("\\"):
            pending = (number, line[:-1])
            continue
        result.append((number, line))
    if pending is not None:
        result.append(pending)
    return result


def split_commands(line: str) -> list[list[str]]:
    """Tokenize a shell line into simple commands. Raises ValueError."""
    lexer = shlex.shlex(line, posix=True, punctuation_chars=True)
    lexer.whitespace_split = True
    lexer.commenters = ""
    commands: list[list[str]] = [[]]
    for token in lexer:
        if token in SEPARATORS:
            commands.append([])
        else:
            commands[-1].append(token)
    return [command for command in commands if command]


def option_value(arguments: list[str], index: int, names: tuple[str, ...]) -> tuple[str | None, int]:
    token = arguments[index]
    for name in names:
        if token == name:
            return (arguments[index + 1] if index + 1 < len(arguments) else None), index + 2
        if name.startswith("--") and token.startswith(name + "="):
            return token[len(name) + 1:], index + 1
    return None, index


def check_pip_install(arguments: list[str]) -> list[str]:
    problems: list[str] = []
    locks: list[str] = []
    wheels: list[str] = []
    flags: set[str] = set()
    index = 0
    while index < len(arguments):
        token = arguments[index]
        value, following = option_value(arguments, index, ("-r", "--requirement"))
        if following != index:
            if value is None or not LOCK_PATH.search(value):
                problems.append(f"pip install: requirement file {value!r} is not under .github/requirements/")
            else:
                locks.append(value)
            index = following
            continue
        if token in {"--require-hashes", "--no-deps", "-q", "--quiet"}:
            flags.add(token)
        elif token.endswith(".whl") and not token.startswith("-"):
            wheels.append(token)
        else:
            problems.append(f"pip install: {token!r} is not a hash-locked requirement file or local wheel")
        index += 1
    if locks and "--require-hashes" not in flags:
        problems.append("pip install: add --require-hashes to the hash-locked install")
    if wheels and "--no-deps" not in flags:
        problems.append("pip install: install local wheels with --no-deps; dependencies come from a hash-locked file")
    if locks and wheels:
        problems.append("pip install: install hash-locked files and local wheels in separate commands")
    if not locks and not wheels and not problems:
        problems.append("pip install: names nothing to install")
    return problems


def check_npm_install(subcommand: str, arguments: list[str]) -> list[str]:
    global_install = any(token in {"-g", "--global", "--location=global"} for token in arguments)
    positionals = [token for token in arguments if not token.startswith("-")]
    problems: list[str] = []
    if global_install:
        for token in positionals:
            if not NPM_EXACT.match(token):
                problems.append(f"npm {subcommand} --global: pin {token!r} to an exact version")
        if not positionals:
            problems.append(f"npm {subcommand} --global: names nothing to install")
        return problems
    if "--ignore-scripts" not in arguments:
        problems.append(f"npm {subcommand}: add --ignore-scripts")
    if subcommand == "ci":
        return problems
    if not positionals:
        problems.append(f"npm {subcommand}: an install from package.json has no lockfile here; name exact packages")
    for token in positionals:
        local = token.startswith(("/", "./", "../", "$")) or token.endswith(".tgz")
        if not local and not NPM_EXACT.match(token):
            problems.append(f"npm {subcommand}: pin {token!r} to an exact version")
    return problems


def check_command(command: list[str]) -> list[str]:
    """Policy problems in one tokenized simple command."""
    problems: list[str] = []
    for index, token in enumerate(command):
        name = token.rsplit("/", 1)[-1]
        following = command[index + 1] if index + 1 < len(command) else ""
        rest = command[index + 2:]
        if name in REFUSED:
            problems.append(REFUSED[name])
        elif name in {"pip", "pip3"} and following == "install":
            problems.extend(check_pip_install(rest))
        elif name == "npm" and following in {"install", "i", "in", "add", "isntall", "ci"}:
            problems.extend(check_npm_install(following, rest))
        elif name == "bun" and following in {"install", "i"}:
            if "--frozen-lockfile" not in rest or any(not arg.startswith("-") for arg in rest):
                problems.append("bun install: use --frozen-lockfile with no package arguments")
        elif name == "bun" and following in {"add", "a", "x"}:
            problems.append(f"bun {following}: resolves packages outside the frozen lockfile")
        elif name == "uv" and following in {"pip", "tool", "run", "add"}:
            problems.append(f"uv {following}: not a reviewed pinned install form")
        elif name == "go" and (following == "install" or (following == "run" and any("@" in arg for arg in rest))):
            problems.append(f"go {following}: installs a tool outside go.sum")
        elif name in {"gem", "cargo"} and following == "install":
            problems.append(f"{name} install: not a reviewed pinned install form")
        elif token == "-m" and following == "build":
            if not {"--no-isolation", "-n"} & set(rest):
                problems.append("python -m build: add --no-isolation so the hash-locked backend is used")
        elif name == "check_release_artifacts.py":
            ecosystem = "all"
            for position in range(index + 1, len(command)):
                value, _ = option_value(command, position, ("--ecosystem",))
                if value is not None:
                    ecosystem = value
            if ecosystem in {"all", "python"} and "--no-build-isolation" not in command[index + 1:]:
                problems.append("check_release_artifacts.py: add --no-build-isolation for Python artifacts")
    return problems


def check_workflow(label: str, text: str) -> list[Finding]:
    findings: list[Finding] = []
    for number, line in logical_lines(text):
        for runner in LATEST_RUNNER.findall(line):
            findings.append(Finding(label, number, f"{runner}: name a runner image version, such as ubuntu-26.04"))
        match = USES_LINE.match(line)
        if match:
            value, comment = match.group(1), ""
            hash_index = value.find(" #")
            if hash_index >= 0:
                value, comment = value[:hash_index], value[hash_index + 2:].strip()
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
                value = value[1:-1].strip()
            if not value or value[0] in "|>" or "${{" in value or re.search(r"[{}\[\],&*!\s]", value):
                findings.append(Finding(label, number, f"cannot read the uses: value {match.group(1).strip()!r}"))
                continue
            reason = uses_refusal(value, comment)
            if reason:
                findings.append(Finding(label, number, reason))
            continue
        if ANY_USES_KEY.search(line):
            findings.append(Finding(label, number, "write uses: as a block mapping key 'uses: owner/repo@sha # vX'"))
            continue
        if not TRIGGERS.search(line):
            continue
        try:
            commands = split_commands(line)
        except ValueError as exc:
            findings.append(Finding(label, number, f"cannot tokenize an installer line: {exc}"))
            continue
        for command in commands:
            findings.extend(Finding(label, number, problem) for problem in check_command(command))
    return findings


def check_lock(label: str, text: str) -> list[Finding]:
    findings: list[Finding] = []
    entries = 0
    for number, line in logical_lines(text):
        stripped = line.strip()
        if not stripped:
            continue
        stripped = re.sub(r"\s+#.*$", "", stripped)
        parts = stripped.split()
        hashes = [part for part in parts if part.startswith("--hash")]
        requirement = " ".join(part for part in parts if not part.startswith("--hash"))
        if requirement.startswith("-"):
            findings.append(Finding(label, number, f"option {requirement!r} is not allowed in a hash lock"))
            continue
        entries += 1
        if not LOCK_ENTRY.match(requirement):
            findings.append(Finding(label, number, f"{requirement!r} is not pinned with =="))
        if not hashes or not all(LOCK_HASH.match(part) for part in hashes):
            findings.append(Finding(label, number, f"{requirement!r} needs --hash=sha256: entries"))
    if entries == 0:
        findings.append(Finding(label, 1, "hash lock has no requirements"))
    return findings


def check_repository(root: Path = ROOT) -> list[Finding]:
    findings: list[Finding] = []
    workflows = sorted((root / WORKFLOW_DIR).glob("*.y*ml"))
    if not workflows:
        findings.append(Finding(str(WORKFLOW_DIR), 0, "no workflows found"))
    for path in workflows:
        label = path.relative_to(root).as_posix()
        text = path.read_text(encoding="utf-8")
        findings.extend(check_workflow(label, text))
        for number, line in logical_lines(text):
            for reference in re.findall(r"\S*\.github/requirements/[A-Za-z0-9_.-]+\.txt", line):
                if not (root / LOCK_DIR / Path(reference).name).is_file():
                    findings.append(Finding(label, number, f"hash lock {reference} does not exist"))
    for path in sorted((root / LOCK_DIR).glob("*.txt")):
        findings.extend(check_lock(path.relative_to(root).as_posix(), path.read_text(encoding="utf-8")))
    return findings


def main() -> int:
    findings = check_repository()
    for finding in findings:
        print(finding, file=sys.stderr)
    if findings:
        print(f"{len(findings)} workflow dependency pin finding(s)", file=sys.stderr)
        return 1
    print("Workflow actions and tool installs are pinned.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
