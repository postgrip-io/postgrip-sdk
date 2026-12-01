from __future__ import annotations

import asyncio
import unittest
from unittest.mock import patch

from postgrip.agent import Agent, Connection, HistoryLimitError, workflow

from .test_python_sdk import FakeConnection


class EndlessHistory:
    """A cursor chain that never ends: every page has ``events_per_page``
    events and a fresh cursor."""

    def __init__(self, events_per_page: int):
        self.events_per_page = events_per_page
        self.requests: list[str | None] = []

    def page(self, cursor: str | None) -> dict:
        self.requests.append(cursor)
        number = len(self.requests)
        items = [{"id": f"event-{number}-{i}"} for i in range(self.events_per_page)]
        return {"items": items, "nextCursor": f"cursor-{number}"}


class EndlessConnection(Connection):
    def __init__(self, source: EndlessHistory, **options):
        super().__init__("http://agent.test", insecure_development=True, **options)
        self.source = source

    def get_workflow_history_page(self, workflow_id_or_run_id, *, cursor=None, limit=None):
        return self.source.page(cursor)

    def get_task_events_page(self, task_id, *, cursor=None, limit=None):
        return self.source.page(cursor)


class HistoryLimitTests(unittest.TestCase):
    def test_walk_stops_at_the_page_limit_with_a_typed_error(self):
        source = EndlessHistory(0)
        connection = EndlessConnection(source, history_limits={"max_pages": 4})

        with self.assertRaises(HistoryLimitError) as raised:
            connection.get_workflow_history("workflow-1")
        self.assertEqual((raised.exception.limit, raised.exception.maximum), ("pages", 4))
        self.assertEqual(len(source.requests), 4)

    def test_walk_stops_at_the_event_limit_before_yielding_the_page_past_it(self):
        source = EndlessHistory(3)
        connection = EndlessConnection(source, history_limits={"max_events": 7})
        visited = []

        with self.assertRaises(HistoryLimitError) as raised:
            for event in connection.iter_task_events("task-1"):
                visited.append(event)
        self.assertEqual((raised.exception.limit, raised.exception.maximum), ("events", 7))
        self.assertEqual(len(visited), 6)
        self.assertEqual(len(source.requests), 3)
        with self.assertRaises(HistoryLimitError):
            connection.get_task_events("task-1")

    def test_chain_exactly_at_the_limits_is_accepted(self):
        class TwoPages(Connection):
            def get_workflow_history_page(self, workflow_id_or_run_id, *, cursor=None, limit=None):
                if cursor is None:
                    return {"items": [{"id": "a"}, {"id": "b"}], "nextCursor": "cursor-1"}
                return {"items": [{"id": "c"}, {"id": "d"}]}

        connection = TwoPages("http://agent.test", insecure_development=True, history_limits={"max_events": 4, "max_pages": 2})
        self.assertEqual(len(connection.get_workflow_history("workflow-1")), 4)

    def test_repeated_cursor_is_still_rejected(self):
        class Repeating(Connection):
            def get_workflow_history_page(self, workflow_id_or_run_id, *, cursor=None, limit=None):
                return {"items": [], "nextCursor": "same"}

        connection = Repeating("http://agent.test", insecure_development=True)
        with self.assertRaisesRegex(RuntimeError, "repeated its next cursor"):
            connection.get_workflow_history("workflow-1")

    def test_limits_must_be_positive_integers(self):
        for limits in ({"max_events": 0}, {"max_pages": -1}, {"max_events": 1.5}, {"max_pages": True}, {"max_event": 5}):
            with self.subTest(limits=limits), self.assertRaises(ValueError):
                Connection("http://agent.test", insecure_development=True, history_limits=limits)

    def test_workflow_run_past_the_limit_fails_non_retryably_instead_of_blocking(self):
        source = EndlessHistory(0)
        ran = []

        @workflow.defn(name="Endless")
        class Endless:
            @workflow.run
            async def run(self) -> str:
                ran.append(True)
                return "never"

        class LimitedFake(FakeConnection):
            def __init__(self):
                super().__init__()
                self._history_connection = EndlessConnection(source, history_limits={"max_pages": 3})

            def get_workflow_history(self, workflow_id_or_run_id):
                return self._history_connection.get_workflow_history(workflow_id_or_run_id)

        connection = LimitedFake()
        with patch.dict("os.environ", {"POSTGRIP_AGENT_MANAGED_RUNTIME": "true"}):
            agent = Agent(connection=connection, task_queue="default", workflows=[Endless], activities={})
        asyncio.run(agent._execute({
            "id": "workflow-task",
            "namespace": "default",
            "queue": "default",
            "type": "workflow:Endless",
            "payload": {"workflowType": "Endless", "workflowId": "workflow-1", "runId": "run-1", "args": []},
            "lease_timeout_seconds": 30,
        }))

        self.assertEqual(len(source.requests), 3)
        self.assertEqual(ran, [])
        self.assertEqual(connection.blocked, [])
        self.assertEqual(len(connection.failed), 1)
        task_id, error, result = connection.failed[0]
        self.assertEqual(task_id, "workflow-task")
        self.assertIn("limit of 3 pages", error)
        self.assertEqual(result["failure"]["type"], "WorkflowHistoryLimitExceeded")
        self.assertTrue(result["failure"]["non_retryable"])


if __name__ == "__main__":
    unittest.main()
