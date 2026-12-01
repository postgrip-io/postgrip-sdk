"""Exercise the workflow dependency pin policy and apply it to this repository."""

from __future__ import annotations

from pathlib import Path
import tempfile
import unittest

from workflow_pins import ROOT, check_lock, check_repository, check_workflow


SHA = "11d5960a326750d5838078e36cf38b85af677262"
HASH = "--hash=sha256:" + "a" * 64
LOCK = f"build==1.6.1 \\\n    {HASH}\n    # via -r build.in\n"


def messages(text: str) -> list[str]:
    return [finding.message for finding in check_workflow("fixture.yml", text)]


def step(command: str) -> str:
    return f"jobs:\n  job:\n    steps:\n      - run: {command}\n"


class UsesTests(unittest.TestCase):
    def test_accepts_commit_sha_with_version_comment(self) -> None:
        self.assertEqual(messages(f"      - uses: actions/checkout@{SHA} # v4.4.0\n"), [])
        self.assertEqual(messages(f'      - uses: "actions/checkout@{SHA}" # v4\n'), [])
        self.assertEqual(messages(f"    uses: org/repo/.github/workflows/x.yml@{SHA} # v1.2.3\n"), [])

    def test_accepts_local_and_digest_references(self) -> None:
        self.assertEqual(messages("    uses: ./.github/workflows/ci.yml\n"), [])
        self.assertEqual(messages(f"      - uses: docker://alpine@sha256:{'b' * 64}\n"), [])

    def test_rejects_moving_or_abbreviated_references(self) -> None:
        for ref in ("actions/checkout@v4", "pypa/gh-action-pypi-publish@release/v1",
                    f"actions/checkout@{SHA[:12]}", "actions/checkout", "docker://alpine:3"):
            with self.subTest(ref=ref):
                self.assertEqual(len(messages(f"      - uses: {ref} # v4\n")), 1)

    def test_requires_a_release_comment(self) -> None:
        self.assertIn("comment", messages(f"      - uses: actions/checkout@{SHA}\n")[0])
        self.assertIn("comment", messages(f"      - uses: actions/checkout@{SHA} # pinned\n")[0])
        # A SHA in the comment does not pin the reference.
        self.assertIn("40-character", messages(f"      - uses: actions/checkout@v4 # {SHA}\n")[0])

    def test_fails_closed_on_unreadable_forms(self) -> None:
        for text in ("      - uses: ${{ matrix.action }}\n", "      - uses: >\n",
                     f"      - {{ uses: actions/checkout@{SHA} }}\n", f'      - "uses": a/b@{SHA}\n'):
            with self.subTest(text=text):
                self.assertEqual(len(messages(text)), 1)

    def test_ignores_comment_lines(self) -> None:
        self.assertEqual(messages("      # uses: actions/checkout@v4\n      # pip install build\n"), [])


class InstallTests(unittest.TestCase):
    def test_pip_requires_hash_locked_files(self) -> None:
        accepted = [
            "python -m pip install --require-hashes -r .github/requirements/build.txt",
            "python -m pip install --require-hashes -r ../.github/requirements/a.txt -r ../.github/requirements/b.txt",
            "python -m pip install --no-deps dist/postgrip-*.whl",
            'python -m pip install --no-deps "python/dist/postgrip-"*.whl',
        ]
        for command in accepted:
            with self.subTest(command=command):
                self.assertEqual(messages(step(command)), [])
        rejected = [
            "python -m pip install --upgrade build",
            'python -m pip install "mkdocs-material>=9.7,<10"',
            "pip3 install coverage==7.15.0",
            "python -m pip install -r .github/requirements/build.txt",
            "python -m pip install --require-hashes -r requirements.txt",
            "python -m pip install dist/postgrip-*.whl",
            "python -m pip install --require-hashes --no-deps -r .github/requirements/a.txt dist/x.whl",
            "python -m pip install",
            "cd python && python -m pip install build",
        ]
        for command in rejected:
            with self.subTest(command=command):
                self.assertTrue(messages(step(command)))

    def test_joins_continued_lines_and_block_scalars(self) -> None:
        text = "        run: |\n          python -m pip install \\\n            build\n"
        self.assertTrue(messages(text))
        text = ("        run: |\n          python -m pip install --require-hashes \\\n"
                "            -r .github/requirements/build.txt\n")
        self.assertEqual(messages(text), [])

    def test_npm_installs_are_exact_and_script_free(self) -> None:
        accepted = [
            'npm install --global "npm@11.21.3"',
            "npm install -g @scope/tool@1.2.3",
            'npm install --ignore-scripts "$RUNNER_TEMP/$package" $dependencies >/dev/null',
            "npm install --ignore-scripts ./pkg.tgz ws@8.21.3",
            "npm ci --ignore-scripts",
        ]
        for command in accepted:
            with self.subTest(command=command):
                self.assertEqual(messages(step(command)), [])
        rejected = [
            'npm install --global "npm@^11.5.1"',
            "npm i -g npm@latest",
            "npm install -g npm",
            'npm install "$RUNNER_TEMP/$package"',
            "npm install --ignore-scripts ws@^8",
            "npm install --ignore-scripts",
            "npm ci",
        ]
        for command in rejected:
            with self.subTest(command=command):
                self.assertTrue(messages(step(command)))

    def test_bun_build_and_inspection_use_locked_inputs(self) -> None:
        accepted = [
            "bun install --frozen-lockfile",
            "python -m build --no-isolation",
            "python -m build --wheel --no-isolation python",
            "python3 scripts/check_release_artifacts.py --ecosystem go --report /tmp/x.json",
            "python3 scripts/check_release_artifacts.py --ecosystem all --no-build-isolation",
            "bun run build && mkdocs build --strict",
        ]
        for command in accepted:
            with self.subTest(command=command):
                self.assertEqual(messages(step(command)), [])
        rejected = [
            "bun install",
            "bun install --frozen-lockfile left-pad",
            "bun add left-pad",
            "python -m build",
            "python -m build --wheel python",
            "python3 scripts/check_release_artifacts.py --report /tmp/x.json",
            "python ../scripts/check_release_artifacts.py --ecosystem=python",
        ]
        for command in rejected:
            with self.subTest(command=command):
                self.assertTrue(messages(step(command)))

    def test_refuses_installers_without_a_reviewed_pin_form(self) -> None:
        for command in ("npx some-tool", "pipx run build", "uvx ruff", "uv pip install build",
                        "uv tool install ruff", "go install example.com/tool@latest",
                        "go run example.com/tool@v1.0.0", "gem install bundler"):
            with self.subTest(command=command):
                self.assertTrue(messages(step(command)))

    def test_fails_closed_on_untokenizable_installer_lines(self) -> None:
        self.assertIn("tokenize", messages(step('python -m pip install "build'))[0])


class LockTests(unittest.TestCase):
    def test_accepts_exact_hashed_entries_with_markers(self) -> None:
        text = ("# header\n" + LOCK
                + f"colorama==0.4.6 ; os_name == 'nt' \\\n    {HASH} \\\n    {HASH}\n")
        self.assertEqual(check_lock("lock.txt", text), [])

    def test_rejects_unhashed_ranged_options_and_empty_locks(self) -> None:
        for text in ("build==1.6.1\n", f"build>=1 \\\n    {HASH}\n",
                     "--index-url https://example.invalid/simple\n" + LOCK,
                     f"build==1.6.1 \\\n    --hash=sha256:short\n", "# only comments\n"):
            with self.subTest(text=text):
                self.assertTrue(check_lock("lock.txt", text))


class RepositoryTests(unittest.TestCase):
    def test_repository_workflows_and_locks_are_pinned(self) -> None:
        findings = check_repository(ROOT)
        self.assertEqual([str(finding) for finding in findings], [])

    def test_reports_missing_referenced_lock(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / ".github/workflows").mkdir(parents=True)
            (root / ".github/requirements").mkdir(parents=True)
            (root / ".github/requirements/build.txt").write_text(LOCK)
            (root / ".github/workflows/ci.yml").write_text(
                step("python -m pip install --require-hashes -r .github/requirements/missing.txt"))
            findings = [str(finding) for finding in check_repository(root)]
            self.assertEqual(len(findings), 1)
            self.assertIn("missing.txt does not exist", findings[0])


if __name__ == "__main__":
    unittest.main()
