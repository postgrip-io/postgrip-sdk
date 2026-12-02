"""Wait option policy: pure validation of a caller's ``poll_interval`` and
wait ``timeout``, in seconds. The managed Agent's poll loop and the client and
sandbox waits consume it.

The accepted range matches TypeScript's ``resolvePollIntervalMs`` and
``resolveWaitTimeoutMs``: a positive, finite number no greater than
TypeScript's 2_147_483_647 ms timer limit, so one value means the same wait in
both SDKs.
"""

from __future__ import annotations

import math
from numbers import Real
from typing import overload

#: Longest poll interval or wait timeout accepted, in seconds.
MAX_WAIT_SECONDS = 2_147_483.647


def resolve_poll_interval(value: object) -> float:
    """Return ``value`` as the seconds to wait between polls.

    Zero and negative values make ``asyncio.sleep`` return at once, so polling
    loops tightly; NaN makes it wait forever. Those, infinite or larger
    values and non-numbers raise ``ValueError``.
    """
    return _positive_seconds("poll_interval", value)


@overload
def resolve_wait_timeout(value: object, default: float) -> float: ...
@overload
def resolve_wait_timeout(value: object, default: None = None) -> float | None: ...
def resolve_wait_timeout(value: object, default: float | None = None) -> float | None:
    """Return the seconds that bound a wait, or ``default`` when ``value`` is
    ``None``. A ``None`` default means the wait has no deadline.

    NaN and infinity never expire, and zero or negative values have already
    passed, so those, larger values and non-numbers raise ``ValueError``.
    """
    if value is None:
        if default is None:
            return None
        value = default
    return _positive_seconds("timeout", value)


def _positive_seconds(name: str, value: object) -> float:
    if (
        isinstance(value, bool)
        or not isinstance(value, Real)
        or not math.isfinite(value)
        or value <= 0
        or value > MAX_WAIT_SECONDS
    ):
        raise ValueError(
            f"postgrip-agent: {name} must be a positive number of seconds no greater than {MAX_WAIT_SECONDS}"
        )
    return float(value)
