"""Multi-page history walking over the Agent's task-event and workflow-history
page operations. The walker validates cursors and enforces the connection's
history limits; the page source performs I/O."""

from __future__ import annotations

from collections.abc import Callable, Iterator, Mapping
from typing import Any, NamedTuple, Protocol

from .types import HistoryLimits, TaskEvent, TaskEventPage, WorkflowHistoryEvent, WorkflowHistoryPage

_HISTORY_PAGE_MAXIMUM_LIMIT = 500
_DEFAULT_HISTORY_MAX_EVENTS = 100_000
_DEFAULT_HISTORY_MAX_PAGES = 1_000


class HistoryLimitError(RuntimeError):
    """Following a task-event or workflow-history cursor chain would exceed the
    connection's ``history_limits``. No item past the bound is returned or
    yielded. ``limit`` is ``"events"`` or ``"pages"``; ``maximum`` is the
    configured bound that would have been exceeded. It is a ``RuntimeError``
    like the walker's other cursor-chain errors."""

    def __init__(self, limit: str, maximum: int):
        super().__init__(f"postgrip-agent: history exceeds the limit of {maximum} {limit}")
        self.limit = limit
        self.maximum = maximum


class ResolvedHistoryLimits(NamedTuple):
    max_events: int
    max_pages: int


def resolve_limits(limits: HistoryLimits | None) -> ResolvedHistoryLimits:
    limits = limits or {}
    unknown = set(limits) - {"max_events", "max_pages"}
    if unknown:
        raise ValueError(f"postgrip-agent: unknown history_limits keys: {sorted(unknown)}")
    return ResolvedHistoryLimits(
        max_events=_positive_limit("max_events", limits.get("max_events"), _DEFAULT_HISTORY_MAX_EVENTS),
        max_pages=_positive_limit("max_pages", limits.get("max_pages"), _DEFAULT_HISTORY_MAX_PAGES),
    )


def _positive_limit(name: str, value: object, default: int) -> int:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValueError(f"postgrip-agent: history_limits.{name} must be a positive integer")
    return value


class TaskEventPages(Protocol):
    def get_task_events_page(self, task_id: str, *, cursor: str | None = None, limit: int | None = None) -> TaskEventPage: ...


class WorkflowHistoryPages(Protocol):
    def get_workflow_history_page(
        self, workflow_id_or_run_id: str, *, cursor: str | None = None, limit: int | None = None
    ) -> WorkflowHistoryPage: ...


def _iter_history_pages(
    fetch_page: Callable[[str | None], Mapping[str, Any]],
    limits: ResolvedHistoryLimits,
) -> Iterator[Any]:
    """Follows one cursor chain within ``limits``. It rejects an empty or
    repeated next cursor, refuses to request a page past ``max_pages`` and
    refuses a page whose items would take the walk past ``max_events``."""
    cursor: str | None = None
    seen: set[str] = set()
    pages = 0
    events = 0
    while True:
        if pages >= limits.max_pages:
            raise HistoryLimitError("pages", limits.max_pages)
        pages += 1
        page = fetch_page(cursor)
        items = page.get("items")
        if not isinstance(items, list):
            raise RuntimeError("postgrip-agent: history page is missing its items array")
        if len(items) > limits.max_events - events:
            raise HistoryLimitError("events", limits.max_events)
        events += len(items)
        yield from items
        next_cursor = page.get("nextCursor")
        if next_cursor is None:
            return
        if not isinstance(next_cursor, str) or not next_cursor.strip():
            raise RuntimeError("postgrip-agent: history page returned an empty next cursor")
        cursor = next_cursor.strip()
        if cursor in seen:
            raise RuntimeError("postgrip-agent: history page repeated its next cursor")
        seen.add(cursor)


def iter_task_events(source: TaskEventPages, task_id: str, limits: ResolvedHistoryLimits) -> Iterator[TaskEvent]:
    return _iter_history_pages(
        lambda cursor: source.get_task_events_page(
            task_id,
            cursor=cursor,
            limit=_HISTORY_PAGE_MAXIMUM_LIMIT,
        ),
        limits,
    )


def iter_workflow_history(
    source: WorkflowHistoryPages, workflow_id_or_run_id: str, limits: ResolvedHistoryLimits
) -> Iterator[WorkflowHistoryEvent]:
    return _iter_history_pages(
        lambda cursor: source.get_workflow_history_page(
            workflow_id_or_run_id,
            cursor=cursor,
            limit=_HISTORY_PAGE_MAXIMUM_LIMIT,
        ),
        limits,
    )
