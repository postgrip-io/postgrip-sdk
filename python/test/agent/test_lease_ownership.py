from __future__ import annotations

import asyncio
import os
import time
import unittest

from postgrip.agent import Agent, CancelledFailure, Connection, activity, workflow

# A one-second lease renews after 0.5 s; the work below outlives that renewal.
LEASE_SECONDS = 1
WORK_SECONDS = 0.9


class LostLeaseConnection(Connection):
    """Answers every renewal as PostGrip does once another Agent holds the task."""

    def __init__(self, heartbeat_error: Exception | None = None):
        super().__init__("http://agent.test", insecure_development=True)
        self.heartbeat_error = heartbeat_error or RuntimeError("postgrip-agent: 409: task is not leased by agent")
        self.heartbeats: list[str] = []
        self.events: list[tuple[str, dict]] = []
        self.enqueued: list[dict] = []
        self.completed: list[str] = []
        self.failed: list[str] = []
        self.blocked: list[str] = []

    def heartbeat_task(self, task_id: str, agent_id: str, event: dict | None = None) -> dict:
        self.heartbeats.append(task_id)
        raise self.heartbeat_error

    def append_task_event(self, task_id: str, agent_id: str, event: dict) -> dict:
        self.events.append((task_id, event))
        return {"id": f"event-{len(self.events)}"}

    def get_workflow_history(self, workflow_id_or_run_id: str) -> list[dict]:
        return []

    def enqueue_task(self, request: dict, *, idempotency_key: str | None = None) -> dict:
        self.enqueued.append(request)
        return {"id": f"command-{len(self.enqueued)}", "state": "queued"}

    def complete_task(self, task_id: str, agent_id: str, result: dict) -> dict:
        self.completed.append(task_id)
        return {"id": task_id, "state": "succeeded"}

    def fail_task(self, task_id: str, agent_id: str, error: str, result: dict | None = None) -> dict:
        self.failed.append(task_id)
        return {"id": task_id, "state": "failed"}

    def block_task(self, task_id: str, agent_id: str, reason: str | None = None) -> dict:
        self.blocked.append(task_id)
        return {"id": task_id, "state": "blocked"}


class SlowCompletedEventConnection(LostLeaseConnection):
    """Holds the completed event past the 0.5 s renewal, which loses the lease."""

    def append_task_event(self, task_id: str, agent_id: str, event: dict) -> dict:
        if event.get("kind") == "completed":
            time.sleep(0.65)
        return super().append_task_event(task_id, agent_id, event)


def leased_task(task_type: str, payload: dict, task_id: str = "task-1") -> dict:
    return {
        "id": task_id,
        "namespace": "default",
        "queue": "default",
        "type": task_type,
        "payload": payload,
        "state": "leased",
        "lease_timeout_seconds": LEASE_SECONDS,
    }


class LeaseOwnershipTests(unittest.TestCase):
    def setUp(self) -> None:
        self._previous_managed_runtime = os.environ.get("POSTGRIP_AGENT_MANAGED_RUNTIME")
        os.environ["POSTGRIP_AGENT_MANAGED_RUNTIME"] = "true"

    def tearDown(self) -> None:
        if self._previous_managed_runtime is None:
            os.environ.pop("POSTGRIP_AGENT_MANAGED_RUNTIME", None)
        else:
            os.environ["POSTGRIP_AGENT_MANAGED_RUNTIME"] = self._previous_managed_runtime

    def test_cancels_an_activity_and_reports_nothing_once_its_lease_is_lost(self) -> None:
        connection = LostLeaseConnection()
        outcome: dict[str, object] = {}

        @activity.defn(name="work")
        async def work() -> str:
            try:
                await asyncio.sleep(WORK_SECONDS)
            except asyncio.CancelledError:
                outcome["cancelled"] = True
                raise
            outcome["cancelled"] = False
            return "done"

        agent = Agent(connection=connection, task_queue="default", workflows={}, activities=[work])
        asyncio.run(agent._execute(leased_task("activity:work", {"activityType": "work", "args": []})))

        self.assertIs(outcome.get("cancelled"), True)
        self.assertEqual(connection.heartbeats, ["task-1"])
        self.assertEqual(connection.completed, [])
        self.assertEqual(connection.failed, [])
        self.assertNotIn("completed", [event.get("kind") for _, event in connection.events])

    def test_reports_nothing_when_an_activity_swallows_the_cancellation(self) -> None:
        connection = LostLeaseConnection()

        @activity.defn(name="work")
        async def work() -> str:
            try:
                await asyncio.sleep(WORK_SECONDS)
            except asyncio.CancelledError:
                pass
            with self.assertRaises(CancelledFailure):
                await activity.heartbeat()
            return "done"

        agent = Agent(connection=connection, task_queue="default", workflows={}, activities=[work])
        asyncio.run(agent._execute(leased_task("activity:work", {"activityType": "work", "args": []})))

        # The lost lease answers the heartbeat locally; no further request is sent.
        self.assertEqual(connection.heartbeats, ["task-1"])
        self.assertEqual(connection.completed, [])
        self.assertEqual(connection.failed, [])

    def test_stops_a_workflow_from_scheduling_commands_or_reporting_once_its_lease_is_lost(self) -> None:
        connection = LostLeaseConnection()

        @workflow.defn(name="Example")
        class Example:
            @workflow.run
            async def run(self) -> str:
                try:
                    await pause()
                except asyncio.CancelledError:
                    pass
                return await workflow.execute_activity("work")

        agent = Agent(connection=connection, task_queue="default", workflows=[Example])
        asyncio.run(agent._execute(leased_task(
            "workflow:Example",
            {"workflowType": "Example", "workflowId": "workflow-1", "runId": "run-1", "args": []},
            task_id="workflow-task-1",
        )))

        self.assertEqual(connection.heartbeats, ["workflow-task-1"])
        self.assertEqual(connection.enqueued, [])
        self.assertEqual(connection.blocked, [])
        self.assertEqual(connection.completed, [])
        self.assertEqual(connection.failed, [])

    def test_sends_no_activity_output_once_the_lease_is_lost(self) -> None:
        connection = LostLeaseConnection()

        @activity.defn(name="work")
        async def work() -> str:
            try:
                await asyncio.sleep(WORK_SECONDS)
            except asyncio.CancelledError:
                await activity.stdout("cleaning up\n")
                await activity.milestone("cleanup")
                raise
            return "done"

        agent = Agent(connection=connection, task_queue="default", workflows={}, activities=[work])
        asyncio.run(agent._execute(leased_task("activity:work", {"activityType": "work", "args": []})))

        self.assertEqual([event.get("kind") for _, event in connection.events], ["started"])

    def test_cancels_activity_work_when_a_background_heartbeat_loses_the_lease(self) -> None:
        connection = LostLeaseConnection()
        outcome: dict[str, object] = {}

        @activity.defn(name="work")
        async def work() -> str:
            async def beat() -> None:
                try:
                    await activity.heartbeat()
                except CancelledFailure:
                    outcome["heartbeat_cancelled"] = True

            background = asyncio.create_task(beat())
            try:
                await asyncio.sleep(WORK_SECONDS)
            except asyncio.CancelledError:
                outcome["cancelled"] = True
                raise
            finally:
                await background
            outcome["cancelled"] = False
            return "done"

        agent = Agent(connection=connection, task_queue="default", workflows={}, activities=[work])
        asyncio.run(agent._execute(leased_task("activity:work", {"activityType": "work", "args": []})))

        self.assertIs(outcome.get("heartbeat_cancelled"), True)
        self.assertIs(outcome.get("cancelled"), True)
        self.assertEqual(connection.heartbeats, ["task-1"])
        self.assertEqual(connection.completed, [])

    def test_does_not_complete_after_a_lease_lost_while_the_completed_event_is_in_flight(self) -> None:
        connection = SlowCompletedEventConnection()

        @activity.defn(name="work")
        async def work() -> str:
            await asyncio.sleep(0.4)
            return "done"

        agent = Agent(connection=connection, task_queue="default", workflows={}, activities=[work])
        asyncio.run(agent._execute(leased_task("activity:work", {"activityType": "work", "args": []})))

        self.assertEqual(connection.heartbeats, ["task-1"])
        self.assertEqual(connection.completed, [])
        self.assertEqual(connection.failed, [])

    def test_a_second_loss_notification_does_not_interrupt_cleanup(self) -> None:
        from postgrip.agent.agent import _TaskLease

        async def scenario() -> list[str]:
            steps: list[str] = []

            async def work() -> None:
                try:
                    await asyncio.sleep(WORK_SECONDS)
                except asyncio.CancelledError:
                    steps.append("cancelled")
                    await asyncio.sleep(0.05)  # cleanup
                    steps.append("cleaned up")
                    raise

            lease = _TaskLease("task-1")
            lease.work = asyncio.ensure_future(work())
            await asyncio.sleep(0)
            lease.lose()  # an activity heartbeat answered 409
            await asyncio.sleep(0.01)
            lease.lose()  # the renewal answered 409 during cleanup
            with self.assertRaises(asyncio.CancelledError):
                await lease.work
            return steps

        self.assertEqual(asyncio.run(scenario()), ["cancelled", "cleaned up"])

    def test_keeps_running_and_reporting_when_a_renewal_fails_transiently(self) -> None:
        connection = LostLeaseConnection(heartbeat_error=ConnectionResetError("connection reset"))

        @activity.defn(name="work")
        async def work() -> str:
            await asyncio.sleep(WORK_SECONDS)
            return "done"

        agent = Agent(connection=connection, task_queue="default", workflows={}, activities=[work])
        asyncio.run(agent._execute(leased_task("activity:work", {"activityType": "work", "args": []})))

        self.assertEqual(connection.heartbeats, ["task-1"])
        self.assertEqual(connection.completed, ["task-1"])
        self.assertEqual(connection.failed, [])


async def pause() -> None:
    await asyncio.sleep(WORK_SECONDS)


if __name__ == "__main__":
    unittest.main()
