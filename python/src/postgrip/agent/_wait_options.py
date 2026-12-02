"""Wait option policy: pure validation of a caller's ``poll_interval`` and
wait ``timeout``, in seconds, and the managed Agent's long-poll wait derived
from its poll interval. The managed Agent's poll loop and the client and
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

#: The managed Agent's shortest long-poll ``wait_seconds``. The contract allows
#: 0, but an immediate answer would turn the idle loop into one request per
#: ``poll_interval``.
MIN_POLL_WAIT_SECONDS = 1

#: The Agent contract's ``pollAgentTask`` ``wait_seconds`` maximum.
MAX_POLL_WAIT_SECONDS = 30


def resolve_poll_interval(value: object) -> float:
    """Return ``value`` as the seconds to wait between polls.

    Zero and negative values make ``asyncio.sleep`` return at once, so polling
    loops tightly; NaN makes it wait forever. Those, infinite or larger
    values and non-numbers raise ``ValueError``.
    """
    return _positive_seconds("poll_interval", value)


def long_poll_wait_seconds(poll_interval: float) -> int:
    """Return the ``wait_seconds`` the managed Agent's long poll asks for.

    The server holds an idle poll for this long, so it follows the validated
    ``poll_interval`` in whole seconds, within ``MIN_POLL_WAIT_SECONDS`` and the
    contract's ``MAX_POLL_WAIT_SECONDS``. A longer poll interval still waits
    its full length between polls; only the server's hold is bounded.
    """
    return min(MAX_POLL_WAIT_SECONDS, max(MIN_POLL_WAIT_SECONDS, int(poll_interval)))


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
