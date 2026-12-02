"""Durable-history replay for the Agent workflow runtime.

Replay walks the history a workflow task fetched and serves recorded commands
back to the workflow body. It owns ``DeterminismError`` and depends on no SDK
failure type; the Agent translates the error at its runtime boundary.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any


class DeterminismError(Exception):
    """Workflow code disagreed with durable history."""


_COMMAND_TYPES = frozenset({"ActivityTaskScheduled", "TimerStarted", "ChildWorkflowExecutionStarted"})
_UPDATE_ACCEPTED = "WorkflowUpdateAccepted"
_UPDATE_TERMINAL_TYPES = frozenset({"WorkflowUpdateCompleted", "WorkflowUpdateFailed"})
_WORKFLOW_STARTED = "WorkflowExecutionStarted"
_FRACTION = re.compile(r"\.(\d+)")


def logical_time(value: Any) -> datetime | None:
    """The millisecond-precision UTC instant of a history or task timestamp.

    Every SDK exposes the same instant for the same event, so sub-millisecond
    digits are truncated. Unparseable or absent values return ``None``.
    """
    if isinstance(value, datetime):
        parsed = value
    elif isinstance(value, str) and value:
        text = value.strip()
        if text.endswith(("Z", "z")):
            text = text[:-1] + "+00:00"
        # fromisoformat accepts at most microseconds on Python 3.11.
        text = _FRACTION.sub(lambda match: "." + match.group(1)[:3].ljust(3, "0"), text, count=1)
        try:
            parsed = datetime.fromisoformat(text)
        except ValueError:
            return None
    else:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    parsed = parsed.astimezone(timezone.utc)
    return parsed.replace(microsecond=parsed.microsecond // 1000 * 1000)


@dataclass
class _CommandCursor:
    """One owner's ordered position over its command events."""

    events: list[tuple[int, dict[str, Any]]] = field(default_factory=list)
    next: int = 0
    activities: int = 0
    timers: int = 0
    children: int = 0


@dataclass(frozen=True)
class UpdateBoundary:
    """A workflow update at its durable-history position.

    An accepted update sits at its ``WorkflowUpdateAccepted`` event and is
    completed or failed once history records that terminal event for the same
    task; until then it is pending. A legacy entry, a terminal event without an
    accepted event, sits at its earliest owned command event, or at its
    terminal event when it owns none.
    """

    task_id: str
    name: str
    args: list[Any]
    completed: bool
    failed: bool
    # History index of the boundary.
    index: int


def _update_boundary(event: Mapping[str, Any], index: int, completed: bool, failed: bool) -> UpdateBoundary:
    attributes = event.get("attributes") or {}
    name = attributes.get("update_name") or attributes.get("name")
    args = attributes.get("args")
    return UpdateBoundary(
        task_id=event.get("task_id") or "",
        name=name if isinstance(name, str) else "",
        args=list(args) if isinstance(args, list) else [],
        completed=completed,
        failed=failed,
        index=index,
    )


def ownership_candidates(history: Sequence[Mapping[str, Any]]) -> list[str]:
    """Task IDs of the command events that could belong to an update.

    Those are the events between an accepted update event and its terminal
    event, or the end of history while it is pending, and those before the
    terminal event of a legacy entry with no accepted event. The Agent reads
    each one's owner before building a replay.
    """
    accepted_at: dict[str, int] = {}
    terminal_at: dict[str, int] = {}
    for index, event in enumerate(history):
        task_id = event.get("task_id")
        if not task_id:
            continue
        if event.get("type") == _UPDATE_ACCEPTED:
            accepted_at.setdefault(task_id, index)
        elif event.get("type") in _UPDATE_TERMINAL_TYPES:
            terminal_at.setdefault(task_id, index)

    def in_window(index: int) -> bool:
        for task_id, terminal in terminal_at.items():
            if accepted_at.get(task_id, -1) < index < terminal:
                return True
        return any(task_id not in terminal_at and index > start for task_id, start in accepted_at.items())

    candidates: dict[str, None] = {}
    for index, event in enumerate(history):
        task_id = event.get("task_id")
        if event.get("type") in _COMMAND_TYPES and task_id and in_window(index):
            candidates.setdefault(task_id, None)
    return list(candidates)


class WorkflowReplay:
    def __init__(self, history: list[dict[str, Any]], owners: Mapping[str, str] | None = None, *, started_at: Any = None):
        """Build replay state from history and the command owners the Agent read.

        *owners* maps a command event's ``task_id`` to the task that issued it;
        a command missing from it belongs to the body. *started_at* is the
        source workflow task's creation time, the logical clock's start when
        history has no ``WorkflowExecutionStarted`` event.
        """
        self.history = history
        owners = owners or {}
        update_tasks = {
            event.get("task_id")
            for event in history
            if event.get("task_id") and (event.get("type") == _UPDATE_ACCEPTED or event.get("type") in _UPDATE_TERMINAL_TYPES)
        }
        # Body-owned command events in history order; the body must consume them in this order.
        self._body = _CommandCursor()
        # Command events each update task owns, in history order.
        self._owned: dict[str, _CommandCursor] = {}
        for index, event in enumerate(history):
            if event.get("type") not in _COMMAND_TYPES:
                continue
            owner = owners.get(event.get("task_id") or "")
            if owner and owner in update_tasks:
                self._owned.setdefault(owner, _CommandCursor()).events.append((index, event))
            else:
                self._body.events.append((index, event))
        # The executing update task, or None while the body runs.
        self._owner: str | None = None
        self._owner_live = False
        self.signals = [event for event in history if event.get("type") == "WorkflowSignaled"]

        def task_ids(type_: str) -> set[str]:
            return {event["task_id"] for event in history if event.get("task_id") and event.get("type") == type_}

        completed, failed, accepted = task_ids("WorkflowUpdateCompleted"), task_ids("WorkflowUpdateFailed"), task_ids(_UPDATE_ACCEPTED)
        # Update boundaries in history order; they apply in this order.
        self._updates: list[UpdateBoundary] = []
        self._update_cursor = 0
        for index, event in enumerate(history):
            task_id = event.get("task_id") or ""
            if event.get("type") == _UPDATE_ACCEPTED:
                self._updates.append(_update_boundary(event, index, task_id in completed, task_id in failed))
            elif event.get("type") in _UPDATE_TERMINAL_TYPES and not (task_id and task_id in accepted):
                # Older runtimes did not always record the accepted event. Such a
                # legacy entry sits at its earliest owned command, so its handler
                # replays through the commands it issued, or else at its terminal event.
                owned = self._owned.get(task_id) if task_id else None
                position = owned.events[0][0] if owned and owned.events and owned.events[0][0] < index else index
                is_completed = event.get("type") == "WorkflowUpdateCompleted"
                self._updates.append(_update_boundary(event, position, is_completed, not is_completed))
        # sort is stable, so entries at equal positions keep history order.
        self._updates.sort(key=lambda update: update.index)
        self._cancellation_index = next((index for index, event in enumerate(history) if event.get("type") == "WorkflowCancellationRequested"), -1)
        self.cancellation = history[self._cancellation_index] if self._cancellation_index >= 0 else None
        # The first determinism error raised; a caught one still fails the task.
        self.determinism_error: DeterminismError | None = None
        # The workflow's logical time. It starts at the workflow start event and
        # moves forward only to the times of history events the replay consumes,
        # so every replay of the same history observes the same values.
        start = next((event for event in history if event.get("type") == _WORKFLOW_STARTED), None)
        self._clock = logical_time(start.get("created_at")) if start is not None else logical_time(started_at)

    def now(self) -> datetime | None:
        """The logical time in UTC milliseconds, or ``None`` without a start time.

        Wall time, live task state and history events the replay has not
        consumed never change it.
        """
        return self._clock

    def observe_timer_fired(self, timer_started: dict[str, Any]) -> None:
        """Move the clock to the fire time when the workflow resolves a fired timer."""
        self._advance(self.timer_fired_index(timer_started))

    def timer_fired_index(self, timer_started: Mapping[str, Any]) -> int:
        """History index of the ``TimerFired`` event for a recorded ``TimerStarted``, or -1 when none is recorded."""
        task_id = timer_started.get("task_id")
        if not task_id:
            return -1
        return next((index for index, event in enumerate(self.history)
                     if event.get("type") == "TimerFired" and event.get("task_id") == task_id), -1)

    def _advance(self, index: int) -> None:
        if index < 0:
            return
        value = logical_time(self.history[index].get("created_at"))
        if value is not None and (self._clock is None or value > self._clock):
            self._clock = value

    def next_activity(self, activity_type: str) -> dict[str, Any] | None:
        cursor = self._current()
        event = self._next_command("ActivityTaskScheduled")
        if event and (event.get("attributes") or {}).get("activity_type") != activity_type:
            raise self._fail(f"activity command changed at index {cursor.activities + 1}: history={(event.get('attributes') or {}).get('activity_type')} replay={activity_type}")
        if event:
            self._advance(cursor.events[cursor.next][0])
            cursor.activities += 1
            cursor.next += 1
        return event

    def next_timer(self, duration_ms: int | None = None) -> dict[str, Any] | None:
        cursor = self._current()
        event = self._next_command("TimerStarted")
        history_duration = (event.get("attributes") or {}).get("duration_ms") if event else None
        if event and duration_ms is not None and history_duration is not None and round(duration_ms) != history_duration:
            raise self._fail(f"timer command changed at index {cursor.timers + 1}: history={history_duration} replay={round(duration_ms)}")
        if event:
            self._advance(cursor.events[cursor.next][0])
            cursor.timers += 1
            cursor.next += 1
        return event

    def next_child(self, workflow_type: str) -> dict[str, Any] | None:
        cursor = self._current()
        event = self._next_command("ChildWorkflowExecutionStarted")
        if event and (event.get("attributes") or {}).get("workflow_type") != workflow_type:
            raise self._fail(f"child workflow command changed at index {cursor.children + 1}: history={(event.get('attributes') or {}).get('workflow_type')} replay={workflow_type}")
        if event:
            self._advance(cursor.events[cursor.next][0])
            cursor.children += 1
            cursor.next += 1
        return event

    def enter_owner(self, task_id: str, live: bool) -> Callable[[], None]:
        """Make the update task the executing owner until the returned callable restores the previous one.

        A live owner schedules new commands once its recorded ones are consumed;
        a replayed owner already finished, so a further command is a
        determinism error.
        """
        previous, previous_live = self._owner, self._owner_live
        self._owner, self._owner_live = task_id, live

        def restore() -> None:
            self._owner, self._owner_live = previous, previous_live

        return restore

    def check_body_consumed(self) -> None:
        """The completion check's leftover test.

        A body-owned command event left unconsumed when the workflow completes,
        continues as new or, in query replay, returns, is a recorded
        determinism error.
        """
        self._check_consumed(self._body, "workflow")

    def check_owner_consumed(self, task_id: str) -> None:
        """Fail a replayed update handler that returned or raised with its own command events left unconsumed."""
        cursor = self._owned.get(task_id)
        if cursor is not None:
            self._check_consumed(cursor, f"update {task_id} handler")

    def _check_consumed(self, cursor: _CommandCursor, who: str) -> None:
        if cursor.next < len(cursor.events):
            index, event = cursor.events[cursor.next]
            raise self._fail(f"{who} finished before replaying recorded command at history index {index}: history={event.get('type')}")

    def _current(self) -> _CommandCursor:
        if self._owner is None:
            return self._body
        return self._owned.setdefault(self._owner, _CommandCursor())

    def _next_command(self, kind: str) -> dict[str, Any] | None:
        """The executing owner's earliest unconsumed command event, without consuming it.

        ``None`` when none remains (the command is new). A different kind is a
        determinism error, covering reordering and a kind whose events ran out
        while others remain. A replayed update handler with no recorded command
        left has already finished, so a further command is a determinism error.
        """
        cursor = self._current()
        if cursor.next >= len(cursor.events):
            if self._owner is not None and not self._owner_live:
                raise self._fail(f"update {self._owner} handler issued {kind} after its recorded commands")
            return None
        index, event = cursor.events[cursor.next]
        if event.get("type") != kind:
            raise self._fail(f"command changed at history index {index}: history={event.get('type')} replay={kind}")
        return event

    def _fail(self, message: str) -> DeterminismError:
        error = DeterminismError(message)
        if self.determinism_error is None:
            self.determinism_error = error
        return error

    def is_timer_fired(self, timer_started: dict[str, Any]) -> bool:
        return any(event.get("type") == "TimerFired" and event.get("task_id") == timer_started.get("task_id") for event in self.history)

    def is_activity_canceled(self, activity_scheduled: dict[str, Any]) -> bool:
        return any(event.get("type") == "ActivityTaskCanceled" and event.get("task_id") == activity_scheduled.get("task_id") for event in self.history)

    def has_activity_retry_scheduled(self, activity_scheduled: dict[str, Any]) -> bool:
        return any(event.get("type") == "ActivityTaskRetryScheduled" and (event.get("attributes") or {}).get("previous_task") == activity_scheduled.get("task_id") for event in self.history)

    def activity_cancellation_reason(self, activity_scheduled: dict[str, Any]) -> str:
        event = next((candidate for candidate in self.history if candidate.get("type") == "ActivityTaskCanceled" and candidate.get("task_id") == activity_scheduled.get("task_id")), None)
        reason = (event.get("attributes") or {}).get("reason") if event else None
        return reason if isinstance(reason, str) and reason else "activity cancellation requested"

    def signal_args(self, name: str) -> list[list[Any]]:
        """Recorded arguments of every signal with this name, in history order."""
        return [
            (event.get("attributes") or {}).get("args") or []
            for event in self.signals
            if (event.get("attributes") or {}).get("signal_name") == name
        ]

    def next_update_before(self, limit: int = -1) -> UpdateBoundary | None:
        """The next update boundary when it precedes the earliest unconsumed body-owned command event, or when none remains.

        A non-negative *limit* also requires the boundary to precede that
        history index: a fired timer applies the boundaries recorded before
        its ``TimerFired`` event this way before the clock moves to the fire
        time. The caller consumes the boundary with ``consume_update`` before
        running its handler.
        """
        if self._update_cursor >= len(self._updates):
            return None
        update = self._updates[self._update_cursor]
        body = self._body
        if body.next < len(body.events) and update.index > body.events[body.next][0]:
            return None
        if limit >= 0 and update.index >= limit:
            return None
        return update

    def consume_update(self, task_id: str) -> bool:
        """Consume the next update boundary and move the clock to its time.

        Returns ``False``, consuming nothing, when *task_id* does not name that
        boundary.
        """
        if self._update_cursor >= len(self._updates) or self._updates[self._update_cursor].task_id != task_id:
            return False
        self._advance(self._updates[self._update_cursor].index)
        self._update_cursor += 1
        return True

    def missing_update_handler(self, update: UpdateBoundary) -> DeterminismError:
        """Record the determinism error for a completed update reached at a strict point before its handler was registered."""
        return self._fail(f"update {update.name} was accepted before its handler was registered during replay")

    def handler_active(self) -> bool:
        """Whether an update handler is the executing owner; boundaries apply only from the body."""
        return self._owner is not None

    def is_cancellation_requested(self) -> bool:
        if self._cancellation_index < 0:
            return False
        # A completed owner cannot observe a request made after it returned.
        if self._owner is not None and not self._owner_live:
            terminal = next((index for index, event in enumerate(self.history)
                             if event.get("task_id") == self._owner and event.get("type") in _UPDATE_TERMINAL_TYPES), -1)
            if 0 <= terminal < self._cancellation_index:
                return False
        # An update applied before the request replays first, so its handler and
        # the code after it see the state the request originally found.
        if self._update_cursor < len(self._updates) and self._updates[self._update_cursor].index < self._cancellation_index:
            return False
        cursor = self._current()
        # Match pre-cancellation commands before entering cleanup; recorded
        # cleanup commands after cancellation must not hide that request.
        observed = cursor.next >= len(cursor.events) or cursor.events[cursor.next][0] > self._cancellation_index
        if observed:
            # Observing the request moves the clock to its time.
            self._advance(self._cancellation_index)
        return observed

    def cancellation_reason(self) -> str:
        reason = (self.cancellation.get("attributes") or {}).get("reason") if self.cancellation else None
        return reason if isinstance(reason, str) and reason else "workflow cancellation requested"
