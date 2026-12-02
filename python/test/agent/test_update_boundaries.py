"""Completed updates apply at their recorded history position, and the clock steps there."""

from __future__ import annotations

import asyncio
import gc
import unittest
import warnings
from datetime import timedelta
from unittest.mock import patch

from postgrip.agent import Agent, workflow
from postgrip.agent._replay import WorkflowReplay
from .test_python_sdk import FakeConnection

SEEN: list[tuple] = []
set_value = workflow.define_update("set")
status = workflow.define_query("status")


@workflow.defn(name="UpdatedWorkflow")
class UpdatedWorkflow:
    def __init__(self) -> None:
        self.value = "initial"

    def apply(self, value: str) -> str:
        SEEN.append(("handler", value, workflow.now().isoformat()))
        self.value = value
        return value

    @workflow.run
    async def run(self) -> None:
        workflow.set_handler(set_value, self.apply)
        workflow.set_handler(status, lambda: self.value)
        SEEN.append(("before", self.value))
        await workflow.execute_activity("A")
        SEEN.append(("after", self.value, workflow.now().isoformat()))
        # The next command depends on the update's state.
        await workflow.execute_activity("report", self.value)


@workflow.defn(name="RecordingWorkflow")
class RecordingWorkflow:
    """Its handler reads no workflow API, so it also runs as an update task's live handler."""

    @workflow.run
    async def run(self) -> None:
        workflow.set_handler(set_value, lambda value: SEEN.append(("handler", value)) or value)
        await workflow.execute_activity("A")
        await workflow.execute_activity("report")


@workflow.defn(name="TimerUpdatedWorkflow")
class TimerUpdatedWorkflow:
    @workflow.run
    async def run(self) -> None:
        workflow.set_handler(set_value, lambda value: SEEN.append(("handler", value, workflow.now().isoformat())))
        await workflow.sleep(timedelta(seconds=1))
        SEEN.append(("fired", workflow.now().isoformat()))


@workflow.defn(name="UnregisteredWorkflow")
class UnregisteredWorkflow:
    @workflow.run
    async def run(self) -> None:
        await workflow.execute_activity("A")
        await workflow.execute_activity("report")


@workflow.defn(name="AsyncHandlerWorkflow")
class AsyncHandlerWorkflow:
    @workflow.run
    async def run(self) -> None:
        async def apply(value: str) -> None:
            SEEN.append(("async handler ran", value))

        workflow.set_handler(set_value, apply)
        await workflow.execute_activity("A")


def event(kind, task_id=None, created_at=None, **attributes):
    return {"type": kind, "task_id": task_id, "attributes": attributes, "created_at": created_at}


START = event("WorkflowExecutionStarted", "workflow-task", "2026-03-01T10:00:00Z")
ACTIVITY_A = event("ActivityTaskScheduled", "act-a", "2026-03-01T10:00:01Z", activity_type="A")
ACCEPTED = event("WorkflowUpdateAccepted", "update-1", "2026-03-01T10:00:02.500Z", update_name="set", args=["updated"])
COMPLETED = event("WorkflowUpdateCompleted", "update-1", "2026-03-01T10:00:03Z", update_name="set", args=["updated"])


def workflow_task(workflow_type: str) -> dict:
    return {"id": "workflow-task", "namespace": "default", "queue": "default", "type": f"workflow:{workflow_type}",
            "payload": {"workflowType": workflow_type, "workflowId": "workflow-1", "runId": "run-1", "args": []},
            "state": "leased", "lease_timeout_seconds": 30, "created_at": "2026-03-01T09:00:00Z"}


class UpdateBoundaryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.env = patch.dict("os.environ", {"POSTGRIP_AGENT_MANAGED_RUNTIME": "true"})
        self.env.start()
        self.addCleanup(self.env.stop)
        SEEN.clear()

    def dispatch(self, target, history, task=None, *, activity_state="succeeded") -> FakeConnection:
        connection = FakeConnection()
        connection.histories["run-1"] = history
        connection.tasks["act-a"] = {"id": "act-a", "state": activity_state, "result": {"value": None}}
        connection.tasks["workflow-task"] = workflow_task(target.__name__)
        connection.workflows["run-1"] = {"id": "workflow-1", "run_id": "run-1", "task_id": "workflow-task",
                                         "namespace": "default", "queue": "default", "type": target.__name__}
        agent = Agent(connection=connection, task_queue="default", workflows=[target], activities={})
        asyncio.run(agent._execute(task or workflow_task(target.__name__)))
        return connection

    def test_completed_update_applies_after_the_commands_recorded_before_it(self) -> None:
        connection = self.dispatch(UpdatedWorkflow, [START, ACTIVITY_A, ACCEPTED, COMPLETED])

        self.assertEqual(connection.failed, [])
        self.assertEqual(SEEN, [
            ("before", "initial"),
            # The handler observes the clock at its own boundary.
            ("handler", "updated", "2026-03-01T10:00:02.500000+00:00"),
            ("after", "updated", "2026-03-01T10:00:02.500000+00:00"),
        ])
        self.assertEqual([(x["type"], x["payload"]["args"]) for x in connection.enqueued], [("activity:report", ["updated"])])

    def test_update_before_a_timer_fire_observes_the_same_time_fired_or_not(self) -> None:
        timer = event("TimerStarted", "timer-1", "2026-03-01T10:00:01Z", duration_ms=1000)
        accepted = event("WorkflowUpdateAccepted", "update-1", "2026-03-01T10:00:01.400Z", update_name="set", args=["x"])
        completed = event("WorkflowUpdateCompleted", "update-1", "2026-03-01T10:00:01.600Z", update_name="set", args=["x"])
        fired = event("TimerFired", "timer-1", "2026-03-01T10:00:02Z")

        unfired = self.dispatch(TimerUpdatedWorkflow, [START, timer, accepted, completed])
        before_fire = list(SEEN)
        SEEN.clear()
        self.dispatch(TimerUpdatedWorkflow, [START, timer, accepted, completed, fired])

        self.assertEqual(len(unfired.blocked), 1)
        self.assertEqual(before_fire, [("handler", "x", "2026-03-01T10:00:01.400000+00:00")])
        self.assertEqual(SEEN, [
            ("handler", "x", "2026-03-01T10:00:01.400000+00:00"),
            ("fired", "2026-03-01T10:00:02+00:00"),
        ])

    def test_pending_update_suspends_before_the_next_command(self) -> None:
        connection = self.dispatch(UpdatedWorkflow, [START, ACTIVITY_A, ACCEPTED])

        self.assertEqual(connection.enqueued, [])
        self.assertEqual(connection.failed, [])
        self.assertIn("pending update set", connection.blocked[0][1])

    def test_completed_update_without_a_registered_handler_is_a_determinism_violation(self) -> None:
        connection = self.dispatch(UnregisteredWorkflow, [START, ACTIVITY_A, ACCEPTED, COMPLETED])

        self.assertEqual(connection.enqueued, [])
        _, error, result = connection.failed[0]
        self.assertIn("before its handler was registered", error)
        self.assertEqual(result["failure"]["type"], "WorkflowDeterminismViolation")

    def test_query_observes_an_update_recorded_after_a_running_activity(self) -> None:
        connection = self.dispatch(UpdatedWorkflow, [START, ACTIVITY_A, ACCEPTED, COMPLETED], {
            "id": "query-task", "namespace": "default", "queue": "default", "type": "query:UpdatedWorkflow",
            "payload": {"workflowId": "workflow-1", "workflowRunId": "run-1", "workflowType": "UpdatedWorkflow", "queryName": "status", "args": []},
            "lease_timeout_seconds": 30,
        }, activity_state="running")

        self.assertEqual(connection.completed[0][0], "query-task")
        self.assertEqual(connection.completed[0][1]["value"], "updated")

    def test_update_task_replays_earlier_updates_and_stops_at_its_own_boundary(self) -> None:
        second = event("WorkflowUpdateAccepted", "update-2", "2026-03-01T10:00:04Z", update_name="set", args=["second"])
        connection = self.dispatch(RecordingWorkflow, [START, ACTIVITY_A, ACCEPTED, COMPLETED, second], {
            "id": "update-2", "namespace": "default", "queue": "default", "type": "update:RecordingWorkflow",
            "payload": {"workflowId": "workflow-1", "workflowRunId": "run-1", "workflowType": "RecordingWorkflow", "updateName": "set", "args": ["second"]},
            "lease_timeout_seconds": 30,
        })

        self.assertEqual(connection.enqueued, [])
        self.assertEqual(connection.failed, [])
        self.assertEqual(connection.completed[0][0], "update-2")
        self.assertEqual(connection.completed[0][1]["value"], "second")
        # The earlier update replayed at its boundary, then replay stopped at this one.
        self.assertEqual(SEEN, [("handler", "updated"), ("handler", "second")])

    def test_async_handler_of_a_replayed_update_is_closed_without_running(self) -> None:
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            connection = self.dispatch(AsyncHandlerWorkflow, [START, ACTIVITY_A, ACCEPTED, COMPLETED])
            gc.collect()

        self.assertEqual(connection.failed, [])
        self.assertEqual(SEEN, [])
        self.assertFalse([w for w in caught if issubclass(w.category, RuntimeWarning) and "never awaited" in str(w.message)])


class UpdateBoundaryCancellationTests(unittest.TestCase):
    def test_cancellation_is_not_observed_before_an_earlier_update_applies(self) -> None:
        replay = WorkflowReplay([
            START,
            ACCEPTED,
            COMPLETED,
            event("WorkflowCancellationRequested", None, "2026-03-01T10:00:05Z"),
        ])
        self.assertFalse(replay.is_cancellation_requested())
        self.assertTrue(replay.consume_update("update-1"))
        self.assertTrue(replay.is_cancellation_requested())


if __name__ == "__main__":
    unittest.main()
