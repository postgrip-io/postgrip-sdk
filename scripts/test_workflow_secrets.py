"""Exercise the workflow secret-isolation policy and apply it to this repository."""

from __future__ import annotations

import unittest

from workflow_pins import ROOT
from workflow_secrets import check_repository, check_workflow


SECRET = "${{ secrets.POSTGRIP_TOKEN }}"


def messages(text: str) -> list[str]:
    return [finding.message for finding in check_workflow("fixture.yml", text)]


class PlacementTests(unittest.TestCase):
    def test_accepts_step_env_with_and_reusable_call_secrets(self) -> None:
        text = f"""on: push
jobs:
  smoke:
    environment: production
    steps:
      - name: Install
        run: python -m pip install --require-hashes -r .github/requirements/runtime.txt
      - name: Smoke
        env:
          POSTGRIP_TOKEN: {SECRET}
        run: >-
          python3 scripts/test_live_api.py
          --tier production-smoke
      - uses: example/publish@{"a" * 40} # v1
        with:
          password: {SECRET}
  gate:
    uses: ./.github/workflows/gate.yml
    secrets:
      TOKEN: {SECRET}
  inherited:
    uses: ./.github/workflows/gate.yml
    secrets: inherit
"""
        self.assertEqual(messages(text), [])

    def test_rejects_workflow_and_job_level_secrets(self) -> None:
        workflow_env = f"on: push\nenv:\n  POSTGRIP_TOKEN: {SECRET}\njobs:\n  a:\n    steps:\n      - run: true\n"
        job_env = f"jobs:\n  live:\n    env:\n      POSTGRIP_TOKEN: {SECRET}\n    steps:\n      - run: true\n"
        container = f"jobs:\n  live:\n    container:\n      credentials:\n        password: {SECRET}\n"
        for text in (workflow_env, job_env, container):
            with self.subTest(text=text):
                self.assertEqual(len(messages(text)), 1)
                self.assertIn("only in the step", messages(text)[0])

    def test_rejects_secrets_interpolated_into_scripts(self) -> None:
        inline = f"jobs:\n  a:\n    steps:\n      - run: echo {SECRET}\n"
        block = f"jobs:\n  a:\n    steps:\n      - run: |\n          curl -H \"Authorization: {SECRET}\" x\n"
        for text in (inline, block):
            with self.subTest(text=text):
                self.assertIn("not interpolated", messages(text)[0])

    def test_recognizes_bracket_and_spaced_expressions(self) -> None:
        text = "jobs:\n  a:\n    env:\n      T: ${{secrets['TOKEN']}}\n"
        self.assertEqual(len(messages(text)), 1)


class InstallTests(unittest.TestCase):
    def step(self, script: str) -> str:
        body = "\n".join(f"          {line}" for line in script.splitlines())
        return f"jobs:\n  a:\n    steps:\n      - env:\n          T: {SECRET}\n        run: |\n{body}\n"

    def test_rejects_install_or_build_in_a_credential_bearing_step(self) -> None:
        for script in (
            "python -m pip install --upgrade build",
            "python -m build --wheel python",
            'python -m pip install --no-deps "python/dist/postgrip-"*.whl\npython3 scripts/test_live_api.py',
            "npm install --ignore-scripts ./pkg.tgz",
            "npm ci --ignore-scripts",
            "bun install --frozen-lockfile",
            "go build ./...",
            "uv run smoke.py",
            "npx tool",
        ):
            with self.subTest(script=script):
                self.assertEqual(len(messages(self.step(script))), 1)

    def test_accepts_commands_that_only_use_the_secret(self) -> None:
        for script in ("python3 scripts/test_live_api.py --tier production-smoke",
                       "gh release create v1 --generate-notes",
                       "python3 scripts/sdk_live_gate.py \"$GITHUB_SHA\""):
            with self.subTest(script=script):
                self.assertEqual(messages(self.step(script)), [])

    def test_install_steps_without_secrets_are_not_findings(self) -> None:
        text = "jobs:\n  a:\n    steps:\n      - run: python -m pip install build\n"
        self.assertEqual(messages(text), [])


class RepositoryTests(unittest.TestCase):
    def test_repository_workflows_isolate_secrets(self) -> None:
        self.assertEqual([str(finding) for finding in check_repository(ROOT)], [])


if __name__ == "__main__":
    unittest.main()
