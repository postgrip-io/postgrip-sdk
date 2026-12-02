from __future__ import annotations

import json
import unittest
from datetime import datetime
from pathlib import Path

from postgrip.agent._replay import DeterminismError, WorkflowReplay, ownership_candidates

FIXTURES = Path(__file__).resolve().parents[3] / "test" / "fixtures" / "replay"


def _clock_text(value: datetime | None) -> str:
    """The fixtures' clock form, shared with Go and TypeScript: UTC with milliseconds."""
    if value is None:
        return "none"
    return f"{value:%Y-%m-%dT%H:%M:%S}.{value.microsecond // 1000:03d}Z"


def _apply_fixture_update(test: unittest.TestCase, replay: WorkflowReplay, step: dict) -> str:
    """Run an update step.

    It reads the next update boundary the replay has reached, before the
    ``TimerFired`` event of ``before_fire`` when one is named, and consumes it
    when it is completed or failed.
    """
    limit = -1
    if step.get("before_fire"):
        limit = replay.timer_fired_index({"type": "TimerStarted", "task_id": step["before_fire"]})
        test.assertGreaterEqual(limit, 0)
    update = replay.next_update_before(limit)
    if update is None:
        return "none"
    if step.get("name"):
        test.assertEqual(update.name, step["name"])
    if not update.completed and not update.failed:
        return "pending"
    replay.consume_update(update.task_id)
    return "failed" if update.failed else "completed"


class SharedReplayConformanceTests(unittest.TestCase):
    """The shared fixtures in test/fixtures/replay run unchanged in every SDK language."""

    def test_fixtures(self) -> None:
        files = sorted(FIXTURES.glob("*.json"))
        self.assertTrue(files, f"no replay fixtures in {FIXTURES}")
        for path in files:
            with self.subTest(fixture=path.name):
                fixture = json.loads(path.read_text(encoding="utf-8"))
                replay = WorkflowReplay(fixture["history"], fixture.get("owners"), started_at=fixture.get("started_at"))
                for index, step in enumerate(fixture["steps"]):
                    owner = step.get("owner")
                    restore = replay.enter_owner(owner, step.get("live", False)) if owner else (lambda: None)
                    try:
                        if step["command"] == "now":
                            outcome = _clock_text(replay.now())
                        elif step["command"] == "timer_fired":
                            started = {"type": "TimerStarted", "task_id": step["timer"]}
                            outcome = "fired" if replay.is_timer_fired(started) else "not_fired"
                            if outcome == "fired":
                                replay.observe_timer_fired(started)
                        elif step["command"] == "cancellation":
                            outcome = "requested" if replay.is_cancellation_requested() else "not_requested"
                        elif step["command"] == "update":
                            outcome = _apply_fixture_update(self, replay, step)
                        elif step["command"] == "complete":
                            replay.check_body_consumed()
                            outcome = "ok"
                        elif step["command"] == "handler_done":
                            replay.check_owner_consumed(owner)
                            outcome = "ok"
                        else:
                            if step["command"] == "activity":
                                event = replay.next_activity(step["name"])
                            elif step["command"] == "timer":
                                event = replay.next_timer(step["duration_ms"])
                            else:
                                event = replay.next_child(step["workflow_type"])
                            outcome = "replay" if event else "new"
                    except DeterminismError:
                        outcome = "nondeterministic"
                    finally:
                        restore()
                    self.assertEqual((index, outcome), (index, step["expect"]))
                expects_violation = any(step["expect"] == "nondeterministic" for step in fixture["steps"])
                self.assertEqual(replay.determinism_error is not None, expects_violation)


class OwnershipCandidatesTests(unittest.TestCase):
    def test_only_commands_inside_an_update_window(self) -> None:
        def event(type_: str, task_id: str) -> dict:
            return {"type": type_, "task_id": task_id}

        self.assertEqual(
            ownership_candidates([
                event("ActivityTaskScheduled", "before-any-update"),
                event("WorkflowUpdateAccepted", "update-1"),
                event("TimerStarted", "inside-update-1"),
                event("WorkflowUpdateCompleted", "update-1"),
                event("ChildWorkflowExecutionStarted", "between-updates"),
                event("WorkflowUpdateAccepted", "update-2"),
                event("ActivityTaskScheduled", "while-update-2-pending"),
            ]),
            ["inside-update-1", "while-update-2-pending"],
        )
        self.assertEqual(
            ownership_candidates([
                event("ActivityTaskScheduled", "before-legacy"),
                event("WorkflowUpdateCompleted", "legacy-1"),
                event("ActivityTaskScheduled", "after-legacy"),
            ]),
            ["before-legacy"],
        )


if __name__ == "__main__":
    unittest.main()
