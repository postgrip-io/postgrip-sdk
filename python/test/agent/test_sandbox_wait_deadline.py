"""Sandbox wait deadlines on a fake clock, the Python counterpart of Go's
synctest cases in sandbox_client_test.go.

The wait's ``time.monotonic``/``time.sleep`` and the request deadline's timer
run on one fake clock. Fake time moves only when the wait sleeps or when the
fake transport delays a response, so a response the transport answers lands at
the instant it was requested, and the deadline fires exactly when the clock
reaches it. A final case checks the same bound against a real stalled socket.
"""

from __future__ import annotations

import io
import json
import socket
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from postgrip._internal.http import REQUEST_CANCEL_EVENT, RequestCancelled, _DeadlineEvent
from postgrip.agent import Client, Connection

TIMEOUT = 0.5
PROVISIONING = {"id": "sbx_1", "observedState": "provisioning", "generation": 1, "observedGeneration": 1}


class _Response(io.BytesIO):
    status = 200
    headers: dict[str, str] = {}

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class FakeClock:
    """A monotonic clock with timers that fire when the clock reaches them."""

    def __init__(self) -> None:
        self.now = 1000.0
        self.timers: list[FakeTimer] = []

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.run_until(lambda: False, seconds)

    def run_until(self, done, seconds: float) -> None:
        """Advance up to ``seconds``, firing timers on the way, and stop early
        once ``done()`` holds, as a blocked read wakes when its socket closes."""
        end = self.now + seconds
        while not done():
            due = [timer for timer in self.timers if timer.due <= end]
            if not due:
                self.now = end
                return
            timer = min(due, key=lambda t: t.due)
            self.now = max(self.now, timer.due)
            self.timers.remove(timer)
            timer.function()

    def timer(self, interval: float, function) -> FakeTimer:
        return FakeTimer(self, interval, function)


class FakeTimer:
    """Stands in for ``threading.Timer`` on the fake clock."""

    def __init__(self, clock: FakeClock, interval: float, function) -> None:
        self.clock = clock
        self.interval = interval
        self.function = function
        self.daemon = False
        self.due = float("inf")

    def start(self) -> None:
        self.due = self.clock.now + self.interval
        self.clock.timers.append(self)

    def cancel(self) -> None:
        if self in self.clock.timers:
            self.clock.timers.remove(self)


class SandboxWaitDeadlineTests(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock()
        self.reads = 0
        for target, value in (
            ("postgrip.agent.sandbox.time", SimpleNamespace(monotonic=self.clock.monotonic, sleep=self.clock.sleep)),
            ("postgrip._internal.http.Timer", self.clock.timer),
        ):
            patcher = patch(target, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.client = Client(Connection(address="https://agents.example.com", auth_token="mgmt-token"))

    def serve(self, reply) -> None:
        """Answer read n with ``reply(n)``."""

        def fake_urlopen(request, timeout=None):
            self.reads += 1
            return reply(self.reads)

        patcher = patch("postgrip.agent._connection.urlopen", fake_urlopen)
        patcher.start()
        self.addCleanup(patcher.stop)

    def answer(self, payload=PROVISIONING) -> _Response:
        return _Response(json.dumps(payload).encode())

    def delayed(self, seconds: float = 60.0) -> _Response:
        """A response that arrives ``seconds`` later, unless the request is
        cancelled first, which closes its socket as the real adapter does."""
        cancel = REQUEST_CANCEL_EVENT.get()
        self.clock.run_until(lambda: cancel is not None and cancel.is_set(), seconds)
        if cancel is not None and cancel.is_set():
            raise OSError("connection closed by cancellation")
        return self.answer()

    def expire(self, **options):
        started = self.clock.now
        with self.assertRaises(Exception) as raised:
            self.client.sandbox.wait_until_running("sbx_1", **options)
        return raised.exception, self.clock.now - started

    def message(self, state: str) -> str:
        return f"postgrip-agent: sandbox sbx_1 was not running within {TIMEOUT}s (last observed state: {state})"

    def test_deadline_between_polls_names_the_last_state(self):
        self.serve(lambda read: self.answer())
        error, elapsed = self.expire(timeout=TIMEOUT, poll_interval=0.125)
        self.assertIsInstance(error, TimeoutError)
        self.assertEqual(str(error), self.message("provisioning"))
        self.assertIsNone(error.__cause__)
        self.assertGreater(self.reads, 1)
        self.assertEqual(elapsed, TIMEOUT)

    def test_deadline_during_a_later_poll_names_the_last_state_and_keeps_the_cause(self):
        self.serve(lambda read: self.answer() if read == 1 else self.delayed())
        error, elapsed = self.expire(timeout=TIMEOUT, poll_interval=0.125)
        self.assertIsInstance(error, TimeoutError)
        self.assertEqual(str(error), self.message("provisioning"))
        self.assertIsInstance(error.__cause__, RequestCancelled)
        self.assertEqual(self.reads, 2)
        self.assertEqual(elapsed, TIMEOUT)

    def test_deadline_before_the_first_observation_reports_unknown(self):
        self.serve(lambda read: self.delayed())
        error, elapsed = self.expire(timeout=TIMEOUT, poll_interval=0.125)
        self.assertIsInstance(error, TimeoutError)
        self.assertEqual(str(error), self.message("unknown"))
        self.assertIsInstance(error.__cause__, RequestCancelled)
        self.assertEqual(self.reads, 1)
        self.assertEqual(elapsed, TIMEOUT)

    def test_a_state_the_agent_has_not_observed_is_noted(self):
        self.serve(lambda read: self.answer({"id": "sbx_1", "observedState": "running", "generation": 2, "observedGeneration": 1}))
        error, _ = self.expire(timeout=TIMEOUT, poll_interval=0.125)
        self.assertEqual(str(error), self.message("running (agent has not observed the latest request)"))

    def test_a_poll_interval_longer_than_the_timeout_returns_at_the_deadline(self):
        self.serve(lambda read: self.answer())
        error, elapsed = self.expire(timeout=TIMEOUT, poll_interval=60)
        self.assertEqual(str(error), self.message("provisioning"))
        self.assertEqual(self.reads, 1)
        self.assertEqual(elapsed, TIMEOUT)

    def test_a_transport_failure_before_the_deadline_is_raised_as_is(self):
        failure = ConnectionRefusedError("refused")

        def refuse(read):
            raise failure

        self.serve(refuse)
        error, _ = self.expire(timeout=TIMEOUT, poll_interval=0.125)
        self.assertIs(error, failure)

    def test_an_enclosing_cancellation_is_not_reported_as_the_deadline(self):
        outer = threading.Event()

        def cancel_mid_request(read):
            if read == 1:
                return self.answer()
            outer.set()
            return self.delayed()

        self.serve(cancel_mid_request)
        token = REQUEST_CANCEL_EVENT.set(outer)
        try:
            error, elapsed = self.expire(timeout=TIMEOUT, poll_interval=0.125)
        finally:
            REQUEST_CANCEL_EVENT.reset(token)
        self.assertIsInstance(error, RequestCancelled)
        self.assertLess(elapsed, TIMEOUT)


class StalledSocketTests(unittest.TestCase):
    """The deadline closes a real socket whose server never answers."""

    def test_a_stalled_read_ends_at_the_deadline(self):
        server = socket.socket()
        server.bind(("127.0.0.1", 0))
        server.listen()
        accepted: list[socket.socket] = []
        stop = threading.Event()

        def hold_connections():
            server.settimeout(0.05)
            while not stop.is_set():
                try:
                    connection, _ = server.accept()
                except OSError:
                    continue
                accepted.append(connection)

        holder = threading.Thread(target=hold_connections, daemon=True)
        holder.start()
        try:
            port = server.getsockname()[1]
            client = Client(Connection(
                address=f"http://127.0.0.1:{port}", auth_token="mgmt-token", insecure_development=True, timeout=10,
            ))
            started = time.monotonic()
            with self.assertRaises(TimeoutError) as raised:
                client.sandbox.wait_until_running("sbx_1", timeout=0.2, poll_interval=0.05)
            elapsed = time.monotonic() - started
        finally:
            stop.set()
            holder.join()
            for connection in accepted:
                connection.close()
            server.close()
        self.assertIn("(last observed state: unknown)", str(raised.exception))
        self.assertIsInstance(raised.exception.__cause__, RequestCancelled)
        # The server never answers, so only the deadline can end the read;
        # without it the read lasts the 10-second socket timeout.
        self.assertLess(elapsed, 5)

    def test_a_stalled_name_resolution_ends_at_the_deadline(self):
        # Resolution cannot be interrupted by closing a socket, since there is
        # none yet; the wait must still return at its deadline.
        release = threading.Event()
        self.addCleanup(release.set)

        def stalled_getaddrinfo(*args, **kwargs):
            release.wait(30)
            raise socket.gaierror("resolution released by the test")

        client = Client(Connection(
            address="http://sandbox-api.invalid", auth_token="mgmt-token", insecure_development=True, timeout=10,
        ))
        started = time.monotonic()
        with patch("socket.getaddrinfo", stalled_getaddrinfo):
            with self.assertRaises(TimeoutError) as raised:
                client.sandbox.wait_until_running("sbx_1", timeout=0.2, poll_interval=0.05)
        elapsed = time.monotonic() - started
        self.assertIn("(last observed state: unknown)", str(raised.exception))
        self.assertIsInstance(raised.exception.__cause__, RequestCancelled)
        self.assertLess(elapsed, 5)


class DeadlineEventTests(unittest.TestCase):
    def test_a_blocking_wait_observes_an_enclosing_cancellation(self):
        # The executor's retry backoff blocks in the event's wait(), so an
        # enclosing cancellation must end it, not only is_set().
        outer = threading.Event()
        outer.set()
        event = _DeadlineEvent(outer)
        started = time.monotonic()
        self.assertTrue(event.wait(5))
        self.assertLess(time.monotonic() - started, 1)
        self.assertFalse(event.fired())

    def test_a_blocking_wait_without_cancellation_waits_out_its_timeout(self):
        event = _DeadlineEvent(threading.Event())
        self.assertFalse(event.wait(0.02))


if __name__ == "__main__":
    unittest.main()
