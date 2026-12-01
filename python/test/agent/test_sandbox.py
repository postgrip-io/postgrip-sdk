import io
import json
import sys
import types
import unittest
from unittest.mock import MagicMock, patch

from postgrip.agent import (
    SANDBOX_EXEC_CLOSE_STATUS_BASE,
    SANDBOX_EXEC_DEFAULT_MAX_OUTPUT_BYTES,
    SANDBOX_RELAY_MAX_FRAME_BYTES,
    Client,
    Connection,
    SandboxOutputLimitError,
    SandboxSession,
    sandbox_exec_exit_code,
    sandbox_is_ready,
    sandbox_relay_url,
)
from postgrip.agent.sandbox import _same_origin_websocket_connection_factory


class FakeResponse:
    def __init__(self, payload):
        self._raw = json.dumps(payload).encode()
        self._stream = io.BytesIO(self._raw)

    def read(self, size=-1):
        return self._stream.read(size)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class _FakeConnectionClosed(Exception):
    rcvd = None


def _fake_websockets_modules(connect=None):
    """Stand-ins for the optional ``websockets`` package, which the base test
    install (like CI's wheel install) does not include."""
    exceptions = types.ModuleType("websockets.exceptions")
    exceptions.ConnectionClosed = _FakeConnectionClosed
    client = types.ModuleType("websockets.sync.client")
    client.ClientConnection = object
    client.connect = connect
    uri = types.ModuleType("websockets.uri")
    uri.parse_uri = lambda url: types.SimpleNamespace(secure=True, host="relay.example.com", port=443)
    return {
        "websockets": types.ModuleType("websockets"),
        "websockets.exceptions": exceptions,
        "websockets.sync": types.ModuleType("websockets.sync"),
        "websockets.sync.client": client,
        "websockets.uri": uri,
    }


class _FakeExecRelaySocket:
    """A relay socket for a command writing ``chunk_bytes`` chunks until
    ``limit_bytes`` (forever when ``None``) and then exiting 0."""

    def __init__(self, chunk_bytes, limit_bytes=None):
        self.chunk = b"a" * chunk_bytes
        self.limit_bytes = limit_bytes
        self.sent_bytes = 0
        self.closed = False
        self.close_code = None

    def send(self, _data):
        pass

    def close(self):
        self.closed = True

    def __iter__(self):
        while not self.closed:
            if self.limit_bytes is not None and self.sent_bytes >= self.limit_bytes:
                self.close_code = SANDBOX_EXEC_CLOSE_STATUS_BASE
                return
            chunk = self.chunk
            if self.limit_bytes is not None:
                chunk = chunk[: self.limit_bytes - self.sent_bytes]
            self.sent_bytes += len(chunk)
            yield chunk


def _session_over(socket):
    session = object.__new__(SandboxSession)
    session._socket = socket
    session.exit_code = None
    session._input_closed = False
    return session


class SandboxClientTests(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.connection = Connection(address="https://agents.example.com", auth_token="mgmt-token")
        self.client = Client(self.connection)

    def _patch(self, payload):
        def fake_urlopen(request, timeout=None):
            self.calls.append(request)
            return FakeResponse(payload)

        return patch("postgrip.agent._connection.urlopen", fake_urlopen)

    # The endpoint returns {"sandboxes": [...]}, not a bare array. Decoding it
    # as an array yields nothing with no error, which reads as "none".
    def test_list_unwraps_the_envelope(self):
        with self._patch({"sandboxes": [{"id": "sbx_1"}, {"id": "sbx_2"}]}):
            got = self.client.sandbox.list()
        self.assertEqual([s["id"] for s in got], ["sbx_1", "sbx_2"])

    # Sandbox endpoints are management-lane; an agent token is rejected.
    def test_sends_the_management_token(self):
        with self._patch({"id": "sbx_1"}):
            self.client.sandbox.get("sbx_1")
        self.assertEqual(self.calls[0].get_header("Authorization"), "Bearer mgmt-token")

    def test_lifecycle_methods_and_paths(self):
        with self._patch({"id": "sbx_1"}):
            self.client.sandbox.start("sbx_1")
            self.client.sandbox.stop("sbx_1")
            self.client.sandbox.delete("sbx_1")
        seen = [(r.get_method(), r.full_url) for r in self.calls]
        self.assertEqual(
            seen,
            [
                ("POST", "https://agents.example.com/api/v1/sandboxes/sbx_1/start"),
                ("POST", "https://agents.example.com/api/v1/sandboxes/sbx_1/stop"),
                ("DELETE", "https://agents.example.com/api/v1/sandboxes/sbx_1"),
            ],
        )

    def test_blank_sandbox_id_is_rejected_before_any_request(self):
        with self._patch({}):
            with self.assertRaises(ValueError):
                self.client.sandbox.get("")
        self.assertEqual(self.calls, [])

    def test_exec_session_requires_a_command(self):
        with self._patch({}):
            with self.assertRaises(ValueError):
                self.client.sandbox.create_session("sbx_1", kind="exec")
            with self.assertRaises(ValueError):
                self.client.sandbox.create_session("sbx_1", kind="port")
        self.assertEqual(self.calls, [])

    # Readiness is state AND generation: a "running" reading at a generation
    # the agent has not observed describes a sandbox about to change again.
    def test_wait_until_running_requires_the_observed_generation(self):
        responses = [
            {"id": "sbx_1", "observedState": "running", "generation": 2, "observedGeneration": 1},
            {"id": "sbx_1", "observedState": "running", "generation": 2, "observedGeneration": 2},
        ]

        def fake_urlopen(request, timeout=None):
            index = min(len(self.calls), len(responses) - 1)
            self.calls.append(request)
            return FakeResponse(responses[index])

        with patch("postgrip.agent._connection.urlopen", fake_urlopen):
            record = self.client.sandbox.wait_until_running("sbx_1", poll_interval=0.001)
        self.assertGreater(len(self.calls), 1)
        self.assertEqual(record["observedGeneration"], 2)

    def test_wait_until_running_fails_fast_with_the_failure_message(self):
        payload = {
            "id": "sbx_1",
            "observedState": "failed",
            "failureCode": "setup_failed",
            "failureMessage": "setup.sh exited 1",
        }
        with self._patch(payload):
            with self.assertRaises(RuntimeError) as ctx:
                self.client.sandbox.wait_until_running("sbx_1", timeout=30, poll_interval=0.001)
        self.assertIn("setup.sh exited 1", str(ctx.exception))

    # A failed reading from the previous generation, as right after start on a
    # failed sandbox, is not this request's failure: keep waiting.
    def test_wait_until_running_ignores_a_failure_from_the_previous_generation(self):
        responses = [
            {"id": "sbx_1", "observedState": "failed", "failureMessage": "old", "generation": 3, "observedGeneration": 2},
            {"id": "sbx_1", "observedState": "running", "generation": 3, "observedGeneration": 3},
        ]

        def fake_urlopen(request, timeout=None):
            index = min(len(self.calls), len(responses) - 1)
            self.calls.append(request)
            return FakeResponse(responses[index])

        with patch("postgrip.agent._connection.urlopen", fake_urlopen):
            record = self.client.sandbox.wait_until_running("sbx_1", timeout=30, poll_interval=0.001)
        self.assertEqual(record["observedState"], "running")
        self.assertEqual(len(self.calls), 2)

    def test_wait_until_running_timeout_names_the_last_state(self):
        payload = {"id": "sbx_1", "observedState": "provisioning", "generation": 1, "observedGeneration": 1}
        with self._patch(payload):
            with self.assertRaises(TimeoutError) as ctx:
                self.client.sandbox.wait_until_running("sbx_1", timeout=0.02, poll_interval=0.001)
        self.assertIn("provisioning", str(ctx.exception))

    # The upload is a raw body with metadata in headers — not multipart.
    def test_upload_workspace_sends_raw_bytes_and_metadata_headers(self):
        captured = {}

        def fake_urlopen(request, timeout=None):
            captured["request"] = request
            return FakeResponse({"id": "wsp_1", "sha256": "abc"})

        with patch("postgrip.agent._sandbox_transport.urlopen", fake_urlopen):
            out = self.client.sandbox.upload_workspace(
                b"GZIPPED", repository_name="my-repo", revision="deadbeef"
            )
        request = captured["request"]
        self.assertEqual(request.full_url, "https://agents.example.com/api/v1/workspaces")
        self.assertEqual(request.data, b"GZIPPED")
        self.assertEqual(request.get_header("Content-type"), "application/gzip")
        self.assertEqual(request.get_header("X-postgrip-repository"), "my-repo")
        self.assertEqual(request.get_header("X-postgrip-revision"), "deadbeef")
        self.assertEqual(request.get_header("Authorization"), "Bearer mgmt-token")
        self.assertEqual(out["id"], "wsp_1")

    def test_upload_workspace_omits_blank_metadata(self):
        captured = {}

        def fake_urlopen(request, timeout=None):
            captured["request"] = request
            return FakeResponse({"id": "wsp_1"})

        with patch("postgrip.agent._sandbox_transport.urlopen", fake_urlopen):
            self.client.sandbox.upload_workspace(b"x")
        request = captured["request"]
        self.assertIsNone(request.get_header("X-postgrip-repository"))
        self.assertIsNone(request.get_header("X-postgrip-revision"))

    def test_plaintext_relay_is_rejected_before_creating_ticket(self):
        with patch.object(self.client.sandbox, "create_session") as create_session:
            with self.assertRaisesRegex(ValueError, "WSS"):
                self.client.sandbox.open_session(
                    "sbx_1",
                    relay_base_url="ws://relay.example.com",
                )
        create_session.assert_not_called()

    def test_upload_workspace_streams_file_like_inputs(self):
        class TrackingArchive(io.BytesIO):
            def __init__(self, value):
                super().__init__(value)
                self.read_calls = 0

            def read(self, size=-1):
                self.read_calls += 1
                return super().read(size)

        archive = TrackingArchive(b"GZIPPED-IN-CHUNKS")
        captured = {}

        def fake_urlopen(request, timeout=None):
            captured["same_object"] = request.data is archive
            captured["reads_before_transport"] = archive.read_calls
            chunks = []
            while chunk := request.data.read(4):
                chunks.append(chunk)
            captured["body"] = b"".join(chunks)
            return FakeResponse({"id": "wsp_1"})

        with patch("postgrip.agent._sandbox_transport.urlopen", fake_urlopen):
            self.client.sandbox.upload_workspace(archive)

        self.assertTrue(captured["same_object"])
        self.assertEqual(captured["reads_before_transport"], 0)
        self.assertEqual(captured["body"], b"GZIPPED-IN-CHUNKS")
        self.assertGreater(archive.read_calls, 1)

    def test_workspace_lifecycle_methods_and_list_envelope(self):
        responses = [
            {"workspaces": [{"id": "wsp_1"}, {"id": "wsp_2"}]},
            {"id": "wsp_1"},
            {},
        ]

        def fake_urlopen(request, timeout=None):
            response = responses[len(self.calls)]
            self.calls.append(request)
            return FakeResponse(response)

        with patch("postgrip.agent._connection.urlopen", fake_urlopen):
            workspaces = self.client.sandbox.list_workspaces()
            workspace = self.client.sandbox.get_workspace("wsp_1")
            self.client.sandbox.delete_workspace("wsp_1")
        self.assertEqual([item["id"] for item in workspaces], ["wsp_1", "wsp_2"])
        self.assertEqual(workspace["id"], "wsp_1")
        self.assertEqual(
            [(request.get_method(), request.full_url) for request in self.calls],
            [
                ("GET", "https://agents.example.com/api/v1/workspaces"),
                ("GET", "https://agents.example.com/api/v1/workspaces/wsp_1"),
                ("DELETE", "https://agents.example.com/api/v1/workspaces/wsp_1"),
            ],
        )

    def test_blank_workspace_id_is_rejected_before_any_request(self):
        with self._patch({}):
            with self.assertRaises(ValueError):
                self.client.sandbox.get_workspace("")
            with self.assertRaises(ValueError):
                self.client.sandbox.delete_workspace("")
        self.assertEqual(self.calls, [])

    def test_exec_sends_stdin_eof_before_reading_output(self):
        class FakeSession:
            def __init__(self):
                self.exit_code = 0
                self.sent = []
                self.input_closed = False

            def send(self, data):
                self.sent.append(data)

            def close_input(self):
                self.input_closed = True

            def read_all(self):
                self.assert_input_closed()
                return [b"cat output"]

            def assert_input_closed(self):
                if not self.input_closed:
                    raise AssertionError("output read before stdin EOF")

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return None

        session = FakeSession()
        with patch.object(self.client.sandbox, "open_session", return_value=session):
            code, output = self.client.sandbox.exec("sbx_1", ["cat"], stdin=b"hello")
        self.assertEqual(session.sent, [b"hello"])
        self.assertTrue(session.input_closed)
        self.assertEqual((code, output), (0, b"cat output"))

    def _exec_over(self, socket, **kwargs):
        with patch.dict(sys.modules, _fake_websockets_modules()), patch.object(
            self.client.sandbox, "open_session", return_value=_session_over(socket)
        ):
            return self.client.sandbox.exec("sbx_1", ["yes"], **kwargs)

    def test_exec_closes_the_session_once_output_exceeds_max_output_bytes(self):
        socket = _FakeExecRelaySocket(4096)
        with self.assertRaises(SandboxOutputLimitError) as caught:
            self._exec_over(socket, max_output_bytes=10_000)
        self.assertEqual(caught.exception.max_output_bytes, 10_000)
        self.assertNotIn("aaaa", str(caught.exception))
        self.assertTrue(socket.closed)
        # Reading stopped at the chunk that crossed the bound.
        self.assertEqual(socket.sent_bytes, 3 * 4096)

    def test_exec_applies_the_default_output_bound(self):
        socket = _FakeExecRelaySocket(SANDBOX_RELAY_MAX_FRAME_BYTES)
        with self.assertRaises(SandboxOutputLimitError) as caught:
            self._exec_over(socket)
        self.assertEqual(SANDBOX_EXEC_DEFAULT_MAX_OUTPUT_BYTES, 64 << 20)
        self.assertEqual(caught.exception.max_output_bytes, SANDBOX_EXEC_DEFAULT_MAX_OUTPUT_BYTES)
        self.assertTrue(socket.closed)
        self.assertEqual(socket.sent_bytes, SANDBOX_EXEC_DEFAULT_MAX_OUTPUT_BYTES + SANDBOX_RELAY_MAX_FRAME_BYTES)

    def test_exec_returns_output_that_exactly_fills_max_output_bytes(self):
        socket = _FakeExecRelaySocket(4096, limit_bytes=10_000)
        code, output = self._exec_over(socket, max_output_bytes=10_000)
        self.assertEqual((code, len(output)), (0, 10_000))

    def test_exec_rejects_an_invalid_bound_before_opening_a_session(self):
        open_session = MagicMock()
        with patch.object(self.client.sandbox, "open_session", open_session):
            for bound in (-1, 1.5, True, "1024"):
                with self.assertRaisesRegex(ValueError, "max_output_bytes must be a non-negative integer"):
                    self.client.sandbox.exec("sbx_1", ["true"], max_output_bytes=bound)
        open_session.assert_not_called()

    def test_relay_messages_are_bounded_by_the_frame_limit(self):
        captured = {}

        def connect(url, **kwargs):
            captured.update(kwargs)
            return object()

        with patch.dict(sys.modules, _fake_websockets_modules(connect)):
            SandboxSession("wss://relay.example.com/x", {})
        self.assertEqual(captured["max_size"], SANDBOX_RELAY_MAX_FRAME_BYTES)


class SandboxRelayContractTests(unittest.TestCase):
    def test_relay_url_scheme_and_escaping(self):
        self.assertEqual(
            sandbox_relay_url("https://agents.example.com", "ses_1", "pgss_t"),
            "wss://agents.example.com/api/v1/sandbox-sessions/ses_1/connect?ticket=pgss_t",
        )
        self.assertEqual(
            sandbox_relay_url(
                "http://127.0.0.1:4100/",
                "ses_1",
                "pgss_t",
                insecure_development=True,
            ),
            "ws://127.0.0.1:4100/api/v1/sandbox-sessions/ses_1/connect?ticket=pgss_t",
        )
        with self.assertRaisesRegex(ValueError, "WSS"):
            sandbox_relay_url("ws://relay.example.com", "ses_1", "pgss_t")
        escaped = sandbox_relay_url("https://x.example", "ses/1", "a b&c=d")
        self.assertIn("ses%2F1", escaped)
        self.assertNotIn("a b&c=d", escaped)
        with self.assertRaises(ValueError):
            sandbox_relay_url("ftp://nope", "ses_1", "t")

    # Exit codes ride in the close status. Reading a transport close as an exit
    # code would report a network fault as a successful run.
    def test_exit_codes_decode_only_inside_the_reserved_range(self):
        self.assertEqual(sandbox_exec_exit_code(SANDBOX_EXEC_CLOSE_STATUS_BASE), 0)
        self.assertEqual(sandbox_exec_exit_code(SANDBOX_EXEC_CLOSE_STATUS_BASE + 3), 3)
        self.assertEqual(sandbox_exec_exit_code(SANDBOX_EXEC_CLOSE_STATUS_BASE + 255), 255)
        self.assertIsNone(sandbox_exec_exit_code(SANDBOX_EXEC_CLOSE_STATUS_BASE + 256))
        self.assertIsNone(sandbox_exec_exit_code(1000))  # normal closure
        self.assertIsNone(sandbox_exec_exit_code(1008))  # policy violation / expiry

    def test_readiness_requires_both_state_and_generation(self):
        self.assertFalse(
            sandbox_is_ready({"observedState": "running", "generation": 2, "observedGeneration": 1})
        )
        self.assertTrue(
            sandbox_is_ready({"observedState": "running", "generation": 2, "observedGeneration": 2})
        )
        self.assertFalse(
            sandbox_is_ready({"observedState": "stopped", "generation": 1, "observedGeneration": 1})
        )

    def test_relay_frame_bound_is_stated(self):
        self.assertEqual(SANDBOX_RELAY_MAX_FRAME_BYTES, 1 << 20)

    def test_relay_connection_factory_rejects_redirected_origin_before_handshake(self):
        class FakeURI:
            def __init__(self, secure, host, port):
                self.secure = secure
                self.host = host
                self.port = port

        trusted = FakeURI(True, "relay.example.com", 443)

        class FakeConnection:
            def __init__(self, _sock, protocol, **_kwargs):
                self.protocol = protocol

        factory = _same_origin_websocket_connection_factory(
            "wss://relay.example.com/session",
            FakeConnection,
            lambda _url: trusted,
        )
        same_origin_protocol = type("Protocol", (), {"uri": trusted})()
        self.assertIsInstance(factory(object(), same_origin_protocol), FakeConnection)

        legacy_protocol = type("Protocol", (), {"wsuri": trusted})()
        self.assertIsInstance(factory(object(), legacy_protocol), FakeConnection)

        redirected = FakeURI(True, "attacker.example.com", 443)
        redirected_protocol = type("Protocol", (), {"uri": redirected})()
        with self.assertRaisesRegex(RuntimeError, "cross-origin sandbox relay redirect"):
            factory(object(), redirected_protocol)

    def test_empty_binary_message_is_reserved_for_close_input(self):
        class FakeSocket:
            def __init__(self):
                self.sent = []

            def send(self, data):
                self.sent.append(data)

        session = object.__new__(SandboxSession)
        session._socket = FakeSocket()
        session.exit_code = None
        session._input_closed = False

        session.send("hello")
        session.send(b"")
        session.close_input()
        session.close_input()

        self.assertEqual(session._socket.sent, [b"hello", b""])
        with self.assertRaisesRegex(RuntimeError, "input is closed"):
            session.send(b"late")

    def test_close_input_preserves_an_exit_that_wins_the_eof_race(self):
        class ProcessClosed(Exception):
            def __init__(self):
                self.rcvd = type("CloseFrame", (), {"code": SANDBOX_EXEC_CLOSE_STATUS_BASE + 7})()

        class FakeSocket:
            close_code = SANDBOX_EXEC_CLOSE_STATUS_BASE + 7

            def send(self, _data):
                raise ProcessClosed()

        session = object.__new__(SandboxSession)
        session._socket = FakeSocket()
        session.exit_code = None
        session._input_closed = False

        session.close_input()

        self.assertTrue(session._input_closed)
        self.assertEqual(session.exit_code, 7)

    def test_close_input_does_not_hide_a_transport_close(self):
        class TransportClosed(Exception):
            def __init__(self):
                self.rcvd = type("CloseFrame", (), {"code": 1000})()

        class FakeSocket:
            close_code = 1000

            def send(self, _data):
                raise TransportClosed()

        session = object.__new__(SandboxSession)
        session._socket = FakeSocket()
        session.exit_code = None
        session._input_closed = False

        with self.assertRaises(TransportClosed):
            session.close_input()

        self.assertFalse(session._input_closed)
        self.assertIsNone(session.exit_code)


if __name__ == "__main__":
    unittest.main()
