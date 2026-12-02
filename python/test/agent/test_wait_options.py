from __future__ import annotations

import asyncio
import io
import json
import math
import os
import unittest
from unittest.mock import patch

from postgrip.agent import Agent, Client, Connection, TimeoutFailure
from postgrip.agent._wait_options import MAX_WAIT_SECONDS, resolve_poll_interval, resolve_wait_timeout
from postgrip.agent.client import WorkflowHandle, WorkflowUpdateHandle

# Values that never expire (NaN), have already passed, loop tightly or overflow
# the shared limit, plus values that are not numbers of seconds.
INVALID = [0, 0.0, -1, -0.5, math.nan, math.inf, -math.inf, MAX_WAIT_SECONDS + 0.001, True, "1", None]


class _Response:
    def __init__(self, payload):
        self._raw = json.dumps(payload).encode()
        self._stream = io.BytesIO(self._raw)
        self.status = 200
        self.headers = {}

    def read(self, size=-1):
        return self._stream.read(size)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


_PENDING = {
    "id": "task-1",
    "task_id": "task-1",
    "state": "pending",
    "type": "workflow:wf",
    "namespace": "default",
    "queue": "default",
    "payload": {"workflowId": "wf-1"},
    "observedState": "provisioning",
}


class WaitOptionPolicyTests(unittest.TestCase):
    def test_accepts_positive_seconds_up_to_the_shared_limit(self):
        for value in (1, 0.001, 0.05, 30, MAX_WAIT_SECONDS):
            self.assertEqual(resolve_poll_interval(value), value)
            self.assertEqual(resolve_wait_timeout(value), value)
            self.assertEqual(resolve_wait_timeout(value, 120.0), value)

    def test_an_omitted_timeout_uses_the_call_sites_default(self):
        self.assertIsNone(resolve_wait_timeout(None))
        self.assertEqual(resolve_wait_timeout(None, 120.0), 120.0)

    def test_rejects_values_that_loop_tightly_hang_or_overflow(self):
        for value in INVALID:
            with self.subTest(value=value):
                with self.assertRaisesRegex(ValueError, "poll_interval must be a positive number of seconds"):
                    resolve_poll_interval(value)
                if value is not None:
                    with self.assertRaisesRegex(ValueError, "timeout must be a positive number of seconds"):
                        resolve_wait_timeout(value)

    def test_the_limit_matches_the_typescript_timer_limit(self):
        self.assertEqual(MAX_WAIT_SECONDS * 1000, 2_147_483_647)


class WaitOptionBoundaryTests(unittest.TestCase):
    """Every public wait rejects an invalid option before its first request."""

    def setUp(self):
        self.calls = []
        self._previous_managed_runtime = os.environ.get("POSTGRIP_AGENT_MANAGED_RUNTIME")
        os.environ["POSTGRIP_AGENT_MANAGED_RUNTIME"] = "true"

        def fake_urlopen(request, timeout=None):
            self.calls.append(request.full_url)
            return _Response(_PENDING)

        patcher = patch("postgrip.agent._connection.urlopen", fake_urlopen)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.connection = Connection(address="https://agents.example.com", auth_token="mgmt-token")
        self.client = Client(self.connection)

    def tearDown(self):
        if self._previous_managed_runtime is None:
            os.environ.pop("POSTGRIP_AGENT_MANAGED_RUNTIME", None)
        else:
            os.environ["POSTGRIP_AGENT_MANAGED_RUNTIME"] = self._previous_managed_runtime

    def _handle(self, task_id="task-1"):
        return WorkflowHandle(self.connection, "wf-1", "wf", task_id=task_id)

    def _async_waits(self, **options):
        poll = {"poll_interval": options["poll_interval"]} if "poll_interval" in options else {}
        timeout = {"timeout": options["timeout"]} if "timeout" in options else {}
        waits = [
            lambda: self._handle().result(**options),
            lambda: self._handle(task_id=None).result(**options),
            lambda: WorkflowUpdateHandle(self.connection, "update-1").result(**options),
        ]
        if poll:
            waits += [
                lambda: anext(self._handle(task_id=None).watch_events(**poll)),
                lambda: anext(WorkflowUpdateHandle(self.connection, "update-1").watch_events(**poll)),
                lambda: anext(self.client.task.watch_events("task-1", **poll)),
            ]
        if timeout:
            waits += [
                lambda: self.client.execute_workflow("wf", **timeout),
                lambda: self._handle().query("q", **timeout),
                lambda: self._handle().execute_update("u", **timeout),
            ]
        return waits

    def _sync_waits(self, **options):
        waits = [
            lambda: self._handle().result_sync(**options),
            lambda: self._handle(task_id=None).result_sync(**options),
            lambda: self.client.sandbox.wait_until_running("sbx_1", **options),
        ]
        if "timeout" in options:
            waits.append(lambda: self.client.workflow.execute("wf", **options))
        return waits

    def test_an_invalid_agent_poll_interval_is_rejected_before_the_health_check(self):
        for value in INVALID:
            with self.subTest(value=value):
                with self.assertRaisesRegex(ValueError, "poll_interval must be a positive number"):
                    asyncio.run(Agent.create(connection=self.connection, task_queue="default", workflows={}, poll_interval=value))
        self.assertEqual(self.calls, [])

    def test_an_invalid_poll_interval_is_rejected_before_any_request(self):
        for value in INVALID:
            for index, wait in enumerate(self._async_waits(poll_interval=value)):
                with self.subTest(value=value, wait=index):
                    with self.assertRaisesRegex(ValueError, "poll_interval must be a positive number"):
                        asyncio.run(wait())
            for index, wait in enumerate(self._sync_waits(poll_interval=value)):
                with self.subTest(value=value, sync_wait=index):
                    with self.assertRaisesRegex(ValueError, "poll_interval must be a positive number"):
                        wait()
        self.assertEqual(self.calls, [])

    def test_an_invalid_timeout_is_rejected_before_any_request(self):
        for value in INVALID:
            if value is None:
                continue
            for index, wait in enumerate(self._async_waits(timeout=value)):
                with self.subTest(value=value, wait=index):
                    with self.assertRaisesRegex(ValueError, "timeout must be a positive number"):
                        asyncio.run(wait())
            for index, wait in enumerate(self._sync_waits(timeout=value)):
                with self.subTest(value=value, sync_wait=index):
                    with self.assertRaisesRegex(ValueError, "timeout must be a positive number"):
                        wait()
        # execute and execute_workflow must not start a workflow they cannot
        # wait for, and query and execute_update must not send their task.
        self.assertEqual(self.calls, [])

    def test_valid_options_still_time_out(self):
        with self.assertRaises(TimeoutFailure):
            asyncio.run(self._handle().result(timeout=0.001, poll_interval=0.01))
        with self.assertRaises(TimeoutFailure):
            self._handle().result_sync(timeout=0.001, poll_interval=0.01)
        with self.assertRaises(TimeoutFailure):
            asyncio.run(WorkflowUpdateHandle(self.connection, "update-1").result(timeout=0.001, poll_interval=0.01))
        with self.assertRaisesRegex(TimeoutError, "was not running within 0.001s"):
            self.client.sandbox.wait_until_running("sbx_1", timeout=0.001, poll_interval=0.01)


if __name__ == "__main__":
    unittest.main()
