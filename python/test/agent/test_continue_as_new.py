from __future__ import annotations

import asyncio
import copy
import hashlib
import unittest
from unittest.mock import patch

from postgrip.agent import AgentAPIError, Agent, workflow

from .test_python_sdk import FakeConnection


def _expected_key(task_id: str) -> str:
    return "continue-" + hashlib.sha256(task_id.encode("utf-8")).hexdigest()


class RecordingConnection(FakeConnection):
    """Records each successor send with its key; the server answers a resend
    with the same key with the first successor."""

    def __init__(self, failing_completions: int = 0):
        super().__init__()
        self.sends: list[tuple[dict, str | None]] = []
        self.failing_completions = failing_completions
        self.completion_attempts = 0

    def enqueue_task(self, request: dict, *, idempotency_key: str | None = None) -> dict:
        self.sends.append((copy.deepcopy(request), idempotency_key))
        return {"id": "successor-task", "state": "queued"}

    def complete_task(self, task_id: str, agent_id: str, result: dict) -> dict:
        self.completion_attempts += 1
        if self.completion_attempts <= self.failing_completions:
            raise ConnectionError("completion lost")
        return super().complete_task(task_id, agent_id, result)


def _task(task_id: str) -> dict:
    return {
        "id": task_id,
        "namespace": "ns",
        "queue": "queue",
        "type": "workflow:Current",
        "payload": {"workflowType": "Current", "workflowId": "old-workflow", "runId": "run-1", "args": []},
        "lease_timeout_seconds": 30,
    }


class _ContinueAsNewCase(unittest.TestCase):
    def setUp(self):
        self.env = patch.dict("os.environ", {"POSTGRIP_AGENT_MANAGED_RUNTIME": "true"})
        self.env.start()
        self.addCleanup(self.env.stop)

    def _agent(self, connection, **options):
        @workflow.defn(name="Current")
        class Current:
            @workflow.run
            async def run(self) -> str:
                workflow.continue_as_new("Current", {"offset": 42}, **options)
                return "unreachable"

        return Agent(connection=connection, task_queue="queue", workflows=[Current], activities={})


class ContinueAsNewIdempotencyTests(_ContinueAsNewCase):
    def test_successor_send_is_keyed_by_task_id_and_default_workflow_id_is_the_key(self):
        connection = RecordingConnection()
        asyncio.run(self._agent(connection)._execute(_task("workflow-task-1")))

        key = _expected_key("workflow-task-1")
        self.assertEqual(len(connection.sends), 1)
        request, sent_key = connection.sends[0]
        self.assertEqual(sent_key, key)
        self.assertLessEqual(len(key), 128)
        self.assertEqual(request["payload"]["workflowId"], key)
        self.assertEqual(request["payload"]["continuedFromWorkflowId"], "old-workflow")
        self.assertEqual(request["payload"]["args"], [{"offset": 42}])
        continuation = connection.completed[0][1]["continue_as_new"]
        self.assertEqual((continuation["workflow_id"], continuation["task_id"]), (key, "successor-task"))

    def test_explicit_successor_workflow_id_is_kept_and_send_is_still_keyed_by_task_id(self):
        connection = RecordingConnection()
        asyncio.run(self._agent(connection, workflow_id="explicit-next")._execute(_task("workflow-task-2")))

        request, sent_key = connection.sends[0]
        self.assertEqual(sent_key, _expected_key("workflow-task-2"))
        self.assertEqual(request["payload"]["workflowId"], "explicit-next")

    def test_redelivery_after_lost_completion_resends_the_identical_request_and_key(self):
        connection = RecordingConnection(failing_completions=1)
        agent = self._agent(connection)

        with self.assertRaises(ConnectionError):
            asyncio.run(agent._execute(_task("workflow-task-3")))
        asyncio.run(agent._execute(_task("workflow-task-3")))

        self.assertEqual(len(connection.sends), 2)
        self.assertEqual(connection.sends[0], connection.sends[1])
        self.assertEqual(connection.sends[0][1], _expected_key("workflow-task-3"))
        self.assertEqual(connection.completion_attempts, 2)
        self.assertEqual(len(connection.completed), 1)


class ConflictingConnection(FakeConnection):
    """Answers every successor send with a 409 and serves one existing run."""

    def __init__(self, code: str, existing_type: str):
        super().__init__()
        self.code = code
        self.existing_type = existing_type
        self.lookups: list[str] = []

    def enqueue_task(self, request: dict, *, idempotency_key: str | None = None) -> dict:
        raise AgentAPIError(status=409, code=self.code, message="conflict", method="POST", route="/api/v1/tasks")

    def get_workflow(self, workflow_id_or_run_id: str) -> dict:
        self.lookups.append(workflow_id_or_run_id)
        return {
            "id": workflow_id_or_run_id, "run_id": "run-1", "namespace": "ns", "type": self.existing_type,
            "queue": "queue", "task_id": "first-successor-task", "state": "running",
        }


class ContinueAsNewAdoptionTests(_ContinueAsNewCase):
    def _run(self, connection, **options):
        try:
            asyncio.run(self._agent(connection, **options)._execute(_task("workflow-task-4")))
        except AgentAPIError:
            pass

    def test_derived_successor_id_adopts_the_existing_run_on_a_workflow_id_conflict(self):
        connection = ConflictingConnection("CONFLICT", "Current")
        self._run(connection)

        key = _expected_key("workflow-task-4")
        self.assertEqual(connection.lookups, [key])
        continuation = connection.completed[0][1]["continue_as_new"]
        self.assertEqual((continuation["workflow_id"], continuation["task_id"]), (key, "first-successor-task"))

    def test_conflicts_that_do_not_name_this_successor_are_not_adopted(self):
        for code, existing_type, options in (
            ("CONFLICT", "Other", {}),
            ("IDEMPOTENCY_CONFLICT", "Current", {}),
            ("CONFLICT", "Current", {"workflow_id": "explicit-next"}),
        ):
            with self.subTest(code=code, existing_type=existing_type, options=options):
                connection = ConflictingConnection(code, existing_type)
                self._run(connection, **options)
                self.assertEqual(connection.completed, [])
                if code != "CONFLICT" or options:
                    self.assertEqual(connection.lookups, [])


if __name__ == "__main__":
    unittest.main()
