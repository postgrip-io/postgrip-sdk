from __future__ import annotations

import asyncio
import unittest
from datetime import timedelta
from unittest.mock import patch

from postgrip.agent import Agent, CancelledFailure, workflow
from postgrip.agent.workflow import _WorkflowRuntime, run_in_workflow_runtime
from .test_python_sdk import FakeConnection


@workflow.defn(name="ConcurrentScopesWorkflow")
class ConcurrentScopesWorkflow:
    @workflow.run
    async def run(self):
        # A shielded branch and a cancellable sibling run concurrently after cancellation.
        async def cleanup():
            await workflow.execute_activity("cleanup")

        async def sibling():
            try:
                await workflow.sleep(timedelta(days=1))
            except CancelledFailure:
                pass

        await asyncio.gather(workflow.CancellationScope.non_cancellable(cleanup), sibling())
        return "done"


def fake_runtime(cancelled=False):
    async def noop(*_args):
        return None

    return _WorkflowRuntime(
        workflow_id="workflow-1", workflow_run_id="run-1", task_queue="default", workflow_type="Test",
        execute_activity=noop, execute_child=noop, continue_as_new=lambda *_: None, sleep=noop, condition=noop,
        cancellation_requested=lambda: cancelled, set_handler=lambda *_: None, emit=noop,
    )


class CancellationScopeIsolationTests(unittest.TestCase):
    def run_workflow(self, body, cancelled=False):
        return asyncio.run(run_in_workflow_runtime(fake_runtime(cancelled), body))

    def test_shielded_scope_does_not_leak_into_sibling(self):
        seen = {}

        async def body():
            gate = asyncio.Event()

            async def shielded():
                await gate.wait()
                seen["shielded"] = workflow.CancellationScope.current()

            async def sibling():
                seen["sibling"] = workflow.CancellationScope.current()
                seen["sibling_cancelled"] = workflow.cancellation_requested()
                gate.set()

            await asyncio.gather(workflow.CancellationScope.non_cancellable(shielded), sibling())
            seen["after"] = workflow.CancellationScope.current()

        self.run_workflow(body, cancelled=True)
        self.assertEqual(seen, {"shielded": "non_cancellable", "sibling": "cancellable", "sibling_cancelled": True, "after": "cancellable"})

    def test_overlapping_scopes_exit_out_of_order(self):
        seen = []

        async def body():
            shielded_done = asyncio.Event()

            async def shielded():
                await asyncio.sleep(0)
                seen.append(workflow.CancellationScope.current())

            async def run_shielded():
                await workflow.CancellationScope.non_cancellable(shielded)
                shielded_done.set()

            async def cancellable():
                await shielded_done.wait()
                seen.append(workflow.CancellationScope.current())

            # The shielded scope is entered first but exits before its sibling.
            await asyncio.gather(run_shielded(), workflow.CancellationScope.cancellable(cancellable))

        self.run_workflow(body)
        self.assertEqual(seen, ["non_cancellable", "cancellable"])

    def test_branches_started_inside_a_scope_inherit_it(self):
        seen = []

        async def body():
            async def inherited():
                await asyncio.sleep(0)
                seen.append(workflow.CancellationScope.current())

            async def nested():
                seen.append(workflow.CancellationScope.current())

            async def shielded():
                await asyncio.gather(inherited(), workflow.CancellationScope.cancellable(nested))

            await workflow.CancellationScope.non_cancellable(shielded)

        self.run_workflow(body)
        self.assertEqual(seen, ["cancellable", "non_cancellable"])


class CancellationScopeIsolationDispatchTests(unittest.TestCase):
    def setUp(self):
        self.env = patch.dict("os.environ", {"POSTGRIP_AGENT_MANAGED_RUNTIME": "true"})
        self.env.start()
        self.addCleanup(self.env.stop)

    def test_cancellable_sibling_of_shielded_cleanup_is_cancelled(self):
        c = FakeConnection()
        c.histories["run-1"] = [{"type": "WorkflowCancellationRequested", "task_id": None, "attributes": {"reason": "operator cancelled"}}]
        task = {"id": "workflow-task", "namespace": "default", "queue": "default", "type": "workflow:ConcurrentScopesWorkflow",
                "payload": {"workflowType": "ConcurrentScopesWorkflow", "workflowId": "workflow-1", "runId": "run-1", "args": []},
                "state": "leased", "lease_timeout_seconds": 30}
        agent = Agent(connection=c, task_queue="default", workflows=[ConcurrentScopesWorkflow], activities={})
        asyncio.run(agent._execute(task))
        # Only the shielded cleanup is scheduled; the sibling timer observes cancellation.
        self.assertEqual([x["type"] for x in c.enqueued], ["activity:cleanup"])
        self.assertEqual(c.failed, [])
        self.assertEqual(c.completed, [])
        self.assertEqual(len(c.blocked), 1)


if __name__ == "__main__":
    unittest.main()
