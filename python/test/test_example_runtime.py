from __future__ import annotations

import asyncio
import contextlib
import importlib
import io
import os
import re
import sys
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import patch

PYTHON_ROOT = Path(__file__).resolve().parents[1]
if str(PYTHON_ROOT) not in sys.path:
    sys.path.insert(0, str(PYTHON_ROOT))

from example import runtime  # noqa: E402

SECRETS = {
    "POSTGRIP_TOKEN": "management-secret",
    "POSTGRIP_AGENT_TOKEN": "legacy-management-secret",
    "POSTGRIP_AGENT_ACCESS_TOKEN": "delegated-access-secret",
    "POSTGRIP_AGENT_REFRESH_TOKEN": "delegated-refresh-secret",
    "POSTGRIP_AGENT_SIGNING_PRIVATE_KEY": "delegated-signing-secret",
}
REF = "0123456789abcdef0123456789abcdef01234567"
SHA256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"


class _FakeTask:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    def workflow_runtime(self, **kwargs: Any) -> dict[str, str]:
        self.calls.append(kwargs)
        return {"id": "task-1"}


class _FakeClient:
    task = _FakeTask()

    @classmethod
    async def connect(cls, *args: Any, **kwargs: Any) -> _FakeClient:
        return cls()


class RuntimePinTests(unittest.TestCase):
    def test_defaults_are_pinned(self) -> None:
        self.assertRegex(runtime.RUNTIME_IMAGE, r"^[a-z0-9./-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$")
        self.assertRegex(runtime.RUNTIME_SOURCE_REF, r"^[0-9a-f]{40}$")
        self.assertRegex(runtime.RUNTIME_SOURCE_SHA256, r"^[0-9a-f]{64}$")

    def test_requirements_pin_versions_and_hashes(self) -> None:
        names = set()
        for line in runtime.RUNTIME_REQUIREMENTS:
            match = re.fullmatch(r"([a-z0-9-]+)==[0-9][0-9.]*((?: --hash=sha256:[0-9a-f]{64})+)", line)
            self.assertIsNotNone(match, line)
            names.add(match.group(1))
        # The SDK's runtime dependency closure: cryptography -> cffi -> pycparser.
        self.assertEqual(names, {"cryptography", "cffi", "pycparser"})

    def test_args_verify_the_pinned_source_and_install_nothing_floating(self) -> None:
        command, script = runtime.runtime_args("greeting")
        self.assertEqual(command, "-lc")
        for expected in (
            "set -eu",
            "/archive/${SDK_EXAMPLE_RUNTIME_REF:?}.tar.gz",
            'echo "${SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256:?}  $archive" | sha256sum -c -',
            "--only-binary=:all: --require-hashes -r /tmp/postgrip-requirements.txt",
            "PYTHONPATH=src exec python -m example.greeting",
        ):
            self.assertIn(expected, script)
        self.assertLess(script.index("sha256sum -c"), script.index("tar -xzf"))
        for floating in (":-main", "'main'", "apt-get", "git clone", "pip install cryptography", "POSTGRIP_"):
            self.assertNotIn(floating, script)

    def test_source_env(self) -> None:
        default = {
            "SDK_EXAMPLE_RUNTIME_REF": runtime.RUNTIME_SOURCE_REF,
            "SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256": runtime.RUNTIME_SOURCE_SHA256,
        }
        self.assertEqual(runtime.runtime_source_env({}), default)
        pinned = {"SDK_EXAMPLE_RUNTIME_REF": REF, "SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256": SHA256}
        self.assertEqual(runtime.runtime_source_env(pinned), pinned)
        self.assertEqual(
            runtime.runtime_source_env({"POSTGRIP_EXAMPLE_RUNTIME_REF": REF, "POSTGRIP_EXAMPLE_RUNTIME_ARCHIVE_SHA256": SHA256}),
            pinned,
        )
        for invalid in (
            {"SDK_EXAMPLE_RUNTIME_REF": REF},
            {"SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256": SHA256},
            {"SDK_EXAMPLE_RUNTIME_REF": "main", "SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256": SHA256},
            {"SDK_EXAMPLE_RUNTIME_REF": REF, "SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256": "abc"},
        ):
            with self.subTest(invalid=invalid), self.assertRaises(RuntimeError):
                runtime.runtime_source_env(invalid)


class ExampleSubmissionTests(unittest.TestCase):
    def submitted(self, module_name: str) -> dict[str, Any]:
        environment = {"PATH": os.environ.get("PATH", ""), **SECRETS}
        with patch.dict(os.environ, environment, clear=True), patch("pathlib.Path.cwd", return_value=PYTHON_ROOT / "test"):
            module = importlib.import_module(f"example.{module_name}")
            _FakeClient.task = _FakeTask()
            with patch.object(module, "Client", _FakeClient), contextlib.redirect_stdout(io.StringIO()):
                asyncio.run(module.submit_managed_runtime())
        (call,) = _FakeClient.task.calls
        return call

    def assert_pinned_without_credentials(self, call: dict[str, Any], module_name: str) -> None:
        self.assertEqual(call["image"], runtime.RUNTIME_IMAGE)
        self.assertEqual(call["command"], runtime.RUNTIME_COMMAND)
        self.assertEqual(call["args"], runtime.runtime_args(module_name))
        self.assertEqual(call["env"]["SDK_EXAMPLE_RUNTIME_REF"], runtime.RUNTIME_SOURCE_REF)
        self.assertEqual(call["env"]["SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256"], runtime.RUNTIME_SOURCE_SHA256)
        for key in call["env"]:
            self.assertTrue(key.startswith("SDK_EXAMPLE_"), key)
        for name, secret in SECRETS.items():
            self.assertNotIn(secret, repr(call), name)

    def test_greeting(self) -> None:
        call = self.submitted("greeting")
        self.assert_pinned_without_credentials(call, "greeting")
        self.assertEqual(
            set(call["env"]),
            {"SDK_EXAMPLE_GREETING_NAME", "SDK_EXAMPLE_RUNTIME_REF", "SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256"},
        )

    def test_longrun(self) -> None:
        call = self.submitted("longrun")
        self.assert_pinned_without_credentials(call, "longrun")
        self.assertEqual(
            set(call["env"]),
            {
                "SDK_EXAMPLE_RUN_LABEL",
                "SDK_EXAMPLE_WORKFLOW_RUNS",
                "SDK_EXAMPLE_STEPS",
                "SDK_EXAMPLE_STEP_SLEEP_SECONDS",
                "SDK_EXAMPLE_WORKFLOW_TIMEOUT_SECONDS",
                "SDK_EXAMPLE_RUNTIME_REF",
                "SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256",
            },
        )


if __name__ == "__main__":
    unittest.main()
