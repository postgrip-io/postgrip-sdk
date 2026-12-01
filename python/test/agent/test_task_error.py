from __future__ import annotations

import asyncio
import json
import time
import unittest
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch

from postgrip.agent import Agent, workflow
from postgrip.agent._task_error import (
    _PATTERN,
    MAX_TASK_ERROR_CODE_POINTS,
    TASK_ERROR_TRUNCATION_MARKER,
    sanitize_task_error_text,
)
from postgrip.agent.errors import ApplicationFailure, CancelledFailure
from .test_python_sdk import FakeConnection

VECTORS = Path(__file__).resolve().parents[3] / "test" / "fixtures" / "task-error-sanitization" / "vectors.json"

# A handler that wraps an HTTP failure might embed a bearer credential and the
# server response body in its error text.
LEAKY = 'upstream failed: Authorization: Bearer sk-live-123\nresponseBody={"access_token":"tok-456"}'
SANITIZED = 'upstream failed: Authorization: [REDACTED] responseBody={"access_token":"[REDACTED]"}'


class SharedVectorTests(unittest.TestCase):
    """The shared vectors in test/fixtures/task-error-sanitization run unchanged in every SDK language."""

    def test_vectors(self) -> None:
        document = json.loads(VECTORS.read_text(encoding="utf-8"))
        self.assertEqual(_PATTERN.pattern, document["redaction_pattern"])
        self.assertEqual(document["max_code_points"], MAX_TASK_ERROR_CODE_POINTS)
        self.assertEqual(document["truncation_marker"], TASK_ERROR_TRUNCATION_MARKER)
        self.assertTrue(document["vectors"])
        for vector in document["vectors"]:
            with self.subTest(vector["name"]):
                got = sanitize_task_error_text(vector["input"] * vector.get("repeat", 1))
                if "expected" in vector:
                    self.assertEqual(got, vector["expected"])
                self.assertTrue(got.startswith(vector.get("expected_prefix", "")), got)
                self.assertTrue(got.endswith(vector.get("expected_suffix", "")), got)
                if "expected_code_points" in vector:
                    self.assertEqual(len(got), vector["expected_code_points"])
                for forbidden in vector.get("must_not_contain", []):
                    self.assertNotIn(forbidden, got)
                self.assertLessEqual(len(sanitize_task_error_text(got)), MAX_TASK_ERROR_CODE_POINTS)

    def test_huge_input_bounds_the_work(self) -> None:
        started = time.monotonic()
        got = sanitize_task_error_text("token-----BEGIN PRIVATE KEY-----" * (1 << 16))
        self.assertLessEqual(len(got), MAX_TASK_ERROR_CODE_POINTS)
        self.assertTrue(got.endswith(TASK_ERROR_TRUNCATION_MARKER))
        self.assertLess(time.monotonic() - started, 2)


_fail_with = lambda: RuntimeError(LEAKY)  # noqa: E731 - replaced per test


def _raise() -> None:
    raise _fail_with()


@workflow.defn(name="Leaky")
class Leaky:
    @workflow.run
    async def run(self, fail=False):
        if fail:
            _raise()
        workflow.set_handler(workflow.define_query("q"), lambda: _raise())
        workflow.set_handler(workflow.define_update("u"), lambda: _raise())
        await workflow.sleep(timedelta(hours=1))


@workflow.defn(name="LongActivity")
class LongActivity:
    @workflow.run
    async def run(self):
        await workflow.execute_activity("step" + "x" * 5000)


async def leaky_activity():
    _raise()


def _task(task_id, task_type, payload):
    return {"id": task_id, "namespace": "default", "queue": "default", "type": task_type, "payload": payload,
            "state": "leased", "lease_timeout_seconds": 30}


_INTERACTION = {"workflowId": "workflow-1", "workflowRunId": "run-1", "workflowType": "Leaky", "args": []}
PATHS = {
    "activity": (_task("activity-task", "activity:leaky", {"activityType": "leaky", "args": []}), "activity"),
    "workflow": (_task("workflow-task", "workflow:Leaky", {"workflowType": "Leaky", "workflowId": "workflow-2", "args": [True]}), "workflow"),
    # Python publishes no failed event for a query or update.
    "query": (_task("query-task", "query:Leaky", {**_INTERACTION, "queryName": "q"}), None),
    "update": (_task("update-task", "update:Leaky", {**_INTERACTION, "updateName": "u"}), None),
}


class TaskErrorPublicationTests(unittest.TestCase):
    def setUp(self) -> None:
        env = patch.dict("os.environ", {"POSTGRIP_AGENT_MANAGED_RUNTIME": "true"})
        env.start()
        self.addCleanup(env.stop)
        self.addCleanup(self._reset)

    @staticmethod
    def _reset() -> None:
        global _fail_with
        _fail_with = lambda: RuntimeError(LEAKY)  # noqa: E731

    @staticmethod
    def _fail_with(factory) -> None:
        global _fail_with
        _fail_with = factory

    def _execute(self, task) -> FakeConnection:
        connection = FakeConnection()
        connection.workflows["run-1"] = {"task_id": "workflow-task-1", "queue": "default", "run_id": "run-1"}
        connection.tasks["workflow-task-1"] = _task(
            "workflow-task-1", "workflow:Leaky", {"workflowType": "Leaky", "workflowId": "workflow-1", "runId": "run-1", "args": []},
        )
        agent = Agent(connection=connection, task_queue="default", workflows=[Leaky, LongActivity], activities={"leaky": leaky_activity})
        asyncio.run(agent._execute(task))
        return connection

    def test_every_fail_path_publishes_sanitized_text(self) -> None:
        for name, factory, want_type in (
            ("plain error", lambda: RuntimeError(LEAKY), "RuntimeError"),
            ("application failure", lambda: ApplicationFailure.non_retryable_failure(LEAKY, "Upstream"), "Upstream"),
        ):
            for path, (task, stage) in PATHS.items():
                with self.subTest(error=name, path=path):
                    self._fail_with(factory)
                    connection = self._execute(task)
                    self.assertEqual(len(connection.failed), 1, connection.failed)
                    task_id, reason, result = connection.failed[0]
                    self.assertEqual((task_id, reason, result["message"]), (task["id"], SANITIZED, SANITIZED))
                    self.assertEqual((result["failure"]["message"], result["failure"]["type"]), (SANITIZED, want_type))
                    failed_events = [event for _, _, event in connection.events if event["kind"] == "failed"]
                    if stage is None:
                        self.assertEqual(failed_events, [])
                    else:
                        self.assertEqual([(event["stage"], event["message"]) for event in failed_events], [(stage, SANITIZED)])
                    published = json.dumps([connection.failed, connection.events])
                    self.assertNotIn("sk-live-123", published)
                    self.assertNotIn("tok-456", published)

    def test_cancellation_message_is_sanitized(self) -> None:
        self._fail_with(lambda: CancelledFailure(LEAKY))
        connection = self._execute(PATHS["workflow"][0])
        _, reason, result = connection.failed[0]
        self.assertEqual((reason, result["message"], result["failure"]["message"]), (SANITIZED, SANITIZED, SANITIZED))
        self.assertEqual(result["failure"]["type"], "CancelledFailure")

    def test_oversized_message_is_bounded_on_every_published_field(self) -> None:
        self._fail_with(lambda: RuntimeError("x" * (1 << 20)))
        connection = self._execute(PATHS["activity"][0])
        _, reason, result = connection.failed[0]
        event = next(event for _, _, event in connection.events if event["kind"] == "failed")
        for text in (reason, result["message"], result["failure"]["message"], event["message"]):
            self.assertEqual(len(text), MAX_TASK_ERROR_CODE_POINTS)
            self.assertTrue(text.endswith(TASK_ERROR_TRUNCATION_MARKER))

    def test_block_reason_is_bounded(self) -> None:
        connection = self._execute(_task("workflow-task", "workflow:LongActivity", {"workflowType": "LongActivity", "workflowId": "workflow-3", "args": []}))
        (_, reason), = connection.blocked
        self.assertTrue(reason.startswith("scheduled activity stepxxx"), reason[:40])
        self.assertEqual(len(reason), MAX_TASK_ERROR_CODE_POINTS)
        self.assertTrue(reason.endswith(TASK_ERROR_TRUNCATION_MARKER))


if __name__ == "__main__":
    unittest.main()
