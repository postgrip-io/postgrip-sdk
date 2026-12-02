"""Exercise the workflow dependency pin policy and apply it to this repository."""

from __future__ import annotations

from pathlib import Path
import re
import tempfile
import unittest

from workflow_pins import LOCK_DIR, ROOT, check_lock, check_repository, check_workflow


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
            "python -m pip install --require-hashes -r ci/requirements/build.txt",
            "python -m pip install --require-hashes -r ../ci/requirements/a.txt -r ../ci/requirements/b.txt",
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
            "python -m pip install -r ci/requirements/build.txt",
            "python -m pip install --require-hashes -r requirements.txt",
            "python -m pip install dist/postgrip-*.whl",
            "python -m pip install --require-hashes --no-deps -r ci/requirements/a.txt dist/x.whl",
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
                "            -r ci/requirements/build.txt\n")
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


class RunnerTests(unittest.TestCase):
    def test_accepts_versioned_runner_images(self) -> None:
        self.assertEqual(messages("    runs-on: ubuntu-26.04\n"), [])
        self.assertEqual(messages("        os: [ubuntu-26.04, macos-15]\n"), [])

    def test_rejects_moving_latest_labels_anywhere(self) -> None:
        for text in ("    runs-on: ubuntu-latest\n", '    runs-on: "windows-latest"\n',
                     "        os: [ubuntu-26.04, macos-latest]\n",
                     "    runs-on: ${{ matrix.os || 'ubuntu-latest' }}\n"):
            with self.subTest(text=text):
                self.assertEqual(len(messages(text)), 1)
                self.assertIn("runner image version", messages(text)[0])

    def test_ignores_comment_lines(self) -> None:
        self.assertEqual(messages("    # was ubuntu-latest\n    runs-on: ubuntu-26.04\n"), [])


FIXTURES = ROOT / "test/fixtures/workflow-pins"
UPDATE_CONFIG = ROOT / ".github/dependabot.yml"


class DependabotUpdateTests(unittest.TestCase):
    """Dependabot's pin updates must pass this checker without manual edits.

    The fixtures are update output in Dependabot's form. In the github-actions
    pair, Dependabot replaced each SHA with a newer release commit and rewrote
    the version at the end of its comment. The SHAs are the real
    actions/checkout v7.0.1 and actions/setup-python v7.1.0 commits. The uv
    pair is a hash lock with setuptools 84.1.0, then the output of the command
    Dependabot's uv ecosystem runs, `uv pip compile --output-file=build.txt
    --generate-hashes --universal --python-version=3.11 -P
    setuptools==84.2.1 build.in`, with the original header restored as
    Dependabot does.
    """

    def read(self, name: str) -> str:
        return (FIXTURES / name).read_text(encoding="utf-8")

    def test_github_actions_sha_bump_keeps_a_passing_release_comment(self) -> None:
        before = self.read("dependabot-github-actions.before.yml")
        after = self.read("dependabot-github-actions.after.yml")
        self.assertEqual(check_workflow("before.yml", before), [])
        self.assertEqual(check_workflow("after.yml", after), [])
        changed = [(old, new) for old, new in zip(before.splitlines(), after.splitlines()) if old != new]
        self.assertEqual(len(before.splitlines()), len(after.splitlines()))
        self.assertEqual(len(changed), 2)
        for old, new in changed:
            # Only the SHA and the comment's version move, in the same line.
            old_ref, old_comment = old.split(" # ")
            new_ref, new_comment = new.split(" # ")
            self.assertEqual(old_ref.split("@")[0], new_ref.split("@")[0])
            self.assertNotEqual(old_ref, new_ref)
            self.assertNotEqual(old_comment, new_comment)

    def test_github_actions_bump_without_a_comment_update_is_still_refused(self) -> None:
        # Dependabot only rewrites a comment that ends with the old version, so
        # a dropped comment must not pass.
        after = self.read("dependabot-github-actions.after.yml").replace(" # v7.0.1", "")
        self.assertIn("comment", check_workflow("after.yml", after)[0].message)

    def test_uv_compile_update_keeps_a_passing_hash_lock(self) -> None:
        before = self.read("dependabot-uv.before.txt")
        after = self.read("dependabot-uv.after.txt")
        self.assertEqual(check_lock("before.txt", before), [])
        self.assertEqual(check_lock("after.txt", after), [])
        header = lambda text: [line for line in text.splitlines() if line.startswith("#")][:2]
        self.assertEqual(header(after), header(before))
        self.assertIn("--universal --python-version 3.11 --generate-hashes", header(after)[1])
        self.assertIn("setuptools==84.1.0", before)
        self.assertIn("setuptools==84.2.1", after)

    def test_update_config_covers_actions_and_the_hash_locks(self) -> None:
        text = UPDATE_CONFIG.read_text(encoding="utf-8")
        entries = re.findall(r'package-ecosystem:\s*"([^"]+)"\s*\n\s*directory:\s*"([^"]+)"', text)
        self.assertIn(("github-actions", "/"), entries)
        self.assertIn(("uv", "/" + LOCK_DIR.as_posix()), entries)
        # The pip ecosystem edits uv-compiled entries one at a time.
        self.assertNotIn("pip", [ecosystem for ecosystem, _ in entries])
        for lock in (ROOT / LOCK_DIR).glob("*.txt"):
            with self.subTest(lock=lock.name):
                self.assertTrue(lock.with_suffix(".in").is_file(), "uv updates a lock from its .in file")
                self.assertIn("uv pip compile --universal", lock.read_text(encoding="utf-8"))

    def test_lock_updates_do_not_write_under_dot_github(self) -> None:
        # Dependabot's pull request service refuses uv changes to files under
        # .github/ with "invalid or unauthorized changes" (#185), so only the
        # github-actions entry targets that tree.
        text = UPDATE_CONFIG.read_text(encoding="utf-8")
        entries = re.findall(r'package-ecosystem:\s*"([^"]+)"\s*\n\s*directory:\s*"([^"]+)"', text)
        self.assertEqual(len(entries), text.count("package-ecosystem:"))
        for ecosystem, directory in entries:
            if ecosystem != "github-actions":
                with self.subTest(ecosystem=ecosystem):
                    self.assertNotEqual(directory.strip("/").split("/")[0], ".github")
        self.assertNotEqual(LOCK_DIR.parts[0], ".github")


class RepositoryTests(unittest.TestCase):
    def test_repository_workflows_and_locks_are_pinned(self) -> None:
        findings = check_repository(ROOT)
        self.assertEqual([str(finding) for finding in findings], [])

    def test_reports_missing_referenced_lock(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / ".github/workflows").mkdir(parents=True)
            (root / "ci/requirements").mkdir(parents=True)
            (root / "ci/requirements/build.txt").write_text(LOCK)
            (root / ".github/workflows/ci.yml").write_text(
                step("python -m pip install --require-hashes -r ci/requirements/missing.txt"))
            findings = [str(finding) for finding in check_repository(root)]
            self.assertEqual(len(findings), 1)
            self.assertIn("missing.txt does not exist", findings[0])


if __name__ == "__main__":
    unittest.main()
