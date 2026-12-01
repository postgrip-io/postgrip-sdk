from __future__ import annotations

import asyncio
import time
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from postgrip.agent import Agent, workflow
from postgrip.agent._replay import WorkflowReplay
from .test_python_sdk import FakeConnection

SEEN: list[str] = []


@workflow.defn(name="ClockWorkflow")
class ClockWorkflow:
    @workflow.run
    async def run(self):
        def record() -> str:
            value = workflow.now().isoformat()
            SEEN.append(value)
            return value

        record()
        await workflow.execute_activity("prepare")
        record()
        await workflow.sleep(timedelta(hours=1))
        # The next command depends on logical time.
        await workflow.execute_activity("report", record())


def event(kind, task_id=None, created_at=None, **attributes):
    return {"type": kind, "task_id": task_id, "attributes": attributes, "created_at": created_at}


HISTORY = [
    event("WorkflowExecutionStarted", "workflow-task", "2026-03-01T10:00:00.123456789Z"),
    event("ActivityTaskScheduled", "act-1", "2026-03-01T10:00:01.5Z", activity_type="prepare"),
    event("WorkflowSignaled", None, "2026-03-01T10:00:30Z", signal_name="ignored"),
    event("TimerStarted", "tmr-1", "2026-03-01T10:00:02Z", duration_ms=3_600_000),
    event("TimerFired", "tmr-1", "2026-03-01T11:00:02.250+00:00"),
]


def task(created_at="2026-03-01T09:00:00Z"):
    return {"id": "workflow-task", "namespace": "default", "queue": "default", "type": "workflow:ClockWorkflow",
            "payload": {"workflowType": "ClockWorkflow", "workflowId": "workflow-1", "runId": "run-1", "args": []},
            "state": "leased", "lease_timeout_seconds": 30, "created_at": created_at}


class WorkflowLogicalTimeTests(unittest.TestCase):
    def setUp(self):
        self.env = patch.dict("os.environ", {"POSTGRIP_AGENT_MANAGED_RUNTIME": "true"})
        self.env.start()
        self.addCleanup(self.env.stop)

    def dispatch(self, history, t=None):
        SEEN.clear()
        c = FakeConnection()
        c.histories["run-1"] = history
        c.tasks["act-1"] = {"id": "act-1", "state": "succeeded", "result": {"value": None}}
        agent = Agent(connection=c, task_queue="default", workflows=[ClockWorkflow], activities={})
        asyncio.run(agent._execute(t or task()))
        commands = [{"type": x["type"], "args": (x.get("payload") or {}).get("args")} for x in c.enqueued]
        return list(SEEN), commands

    def test_same_history_yields_same_time_and_commands(self):
        first_seen, first_commands = self.dispatch(HISTORY)
        time.sleep(0.005)  # a later redelivery
        second_seen, second_commands = self.dispatch(HISTORY)
        self.assertEqual(first_seen, [
            "2026-03-01T10:00:00.123000+00:00",
            "2026-03-01T10:00:01.500000+00:00",
            "2026-03-01T11:00:02.250000+00:00",
        ])
        self.assertEqual(second_seen, first_seen)
        self.assertEqual(first_commands, [{"type": "activity:report", "args": ["2026-03-01T11:00:02.250000+00:00"]}])
        self.assertEqual(second_commands, first_commands)

    def test_falls_back_to_workflow_task_creation(self):
        seen, _ = self.dispatch([], task("2026-03-01T10:30:00.987654+01:00"))
        self.assertEqual(seen, ["2026-03-01T09:30:00.987000+00:00"])


class ReplayClockTests(unittest.TestCase):
    def test_clock_follows_consumed_history(self):
        replay = WorkflowReplay([
            event("WorkflowExecutionStarted", None, "2026-03-01T08:00:10Z"),
            event("ActivityTaskScheduled", "act-1", "2026-03-01T08:00:05Z", activity_type="A"),
            event("ActivityTaskCompleted", "act-1", "2026-03-01T08:00:20Z"),
            event("TimerStarted", "tmr-1", "2026-03-01T08:00:21Z", duration_ms=1),
            event("TimerFired", "tmr-1", "2026-03-01T08:00:22.0019Z"),
            event("WorkflowCancellationRequested", None, "2026-03-01T08:00:30Z"),
        ], started_at="2020-01-01T00:00:00Z")
        clock = lambda: replay.now().isoformat()  # noqa: E731
        self.assertEqual(clock(), "2026-03-01T08:00:10+00:00")
        replay.next_activity("A")
        # Never backwards; activity completion does not move it.
        self.assertEqual(clock(), "2026-03-01T08:00:10+00:00")
        started = replay.next_timer(1)
        self.assertEqual(clock(), "2026-03-01T08:00:21+00:00")
        self.assertTrue(replay.is_timer_fired(started))
        replay.observe_timer_fired(started)
        self.assertEqual(clock(), "2026-03-01T08:00:22.001000+00:00")
        self.assertTrue(replay.is_cancellation_requested())
        self.assertEqual(clock(), "2026-03-01T08:00:30+00:00")

    def test_equal_histories_yield_equal_values(self):
        def read():
            replay = WorkflowReplay(HISTORY)
            values = [replay.now()]
            replay.next_activity("prepare")
            values.append(replay.now())
            started = replay.next_timer(3_600_000)
            replay.observe_timer_fired(started)
            return values + [replay.now()]

        self.assertEqual(read(), read())
        self.assertEqual(read()[0], datetime(2026, 3, 1, 10, 0, 0, 123000, tzinfo=timezone.utc))


if __name__ == "__main__":
    unittest.main()
