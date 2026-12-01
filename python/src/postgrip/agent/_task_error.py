"""Sanitize error text before the Agent publishes it to a PostGrip task.

This covers a failed event message, a fail reason, a failure message and a
block reason. The rules are identical in every SDK language and are checked
against the shared vectors in test/fixtures/task-error-sanitization. See
docs/design/task-error-sanitization-20261201.md.
"""

from __future__ import annotations

import re
from typing import Any

from .errors import ApplicationFailure, CancelledFailure

MAX_TASK_ERROR_CODE_POINTS = 2048
"""Bounds sanitized text, truncation marker included, in Unicode code points."""
TASK_ERROR_TRUNCATION_MARKER = "... [truncated]"
"""Ends text that exceeded the bound."""
_REDACTED = "[REDACTED]"


def _caseless(word: str) -> str:
    """Match an ASCII word in any letter case, without Unicode case folding."""
    return "".join(f"[{char.upper()}{char.lower()}]" if char.upper() != char.lower() else re.escape(char) for char in word)


def _redaction_pattern() -> str:
    """Build the shared alternation.

    Leftmost-first matching picks, at the earliest position, a private key
    block, a key/value pair, an authorization scheme with its credential, or a
    PostGrip credential.
    """
    pem = r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|[\s\S]*)"
    scheme = f"(?:{_caseless('bearer')}|{_caseless('basic')})"
    credential = r"[A-Za-z0-9._~+/=-]+"
    keyword = "(?:" + "|".join([
        _caseless("token"), _caseless("secret"), _caseless("passwd"), _caseless("password"),
        _caseless("api") + "[_-]?" + _caseless("key"), _caseless("credential"),
        _caseless("authorization"), _caseless("cookie"),
    ]) + ")"
    key = keyword + r"""[A-Za-z0-9_-]*["']?[ ]*[:=][ ]*"""
    value = r"""(?:"(?:[^"\\]|\\[\s\S])*"?|'(?:[^'\\]|\\[\s\S])*'?|""" + f"{pem}|{scheme} +{credential}|" + r"""[^ "'`,;&<>(){}\[\]]+)"""
    return f"({pem})|({key})({value})|\\b({scheme})( +){credential}|(?:pgt|pgss|pgsvc)_[A-Za-z0-9_-]+"


# ASCII keeps \b an ASCII word boundary, as in Go and JavaScript.
_PATTERN = re.compile(_redaction_pattern(), re.ASCII)


def sanitize_task_error_text(text: str) -> str:
    """Return text safe to publish as task error text.

    It keeps at most MAX_TASK_ERROR_CODE_POINTS code points of the input
    (surrogate code points read as U+FFFD), replaces each control character with
    a space, redacts recognized credentials in one pass, and bounds the result
    including the truncation marker.
    """
    kept: list[str] = []
    truncated = False
    for char in text:
        if len(kept) == MAX_TASK_ERROR_CODE_POINTS:
            truncated = True
            break
        code_point = ord(char)
        if 0xD800 <= code_point <= 0xDFFF:
            char = "�"
        elif code_point < 0x20 or 0x7F <= code_point <= 0x9F:
            char = " "
        kept.append(char)
    out = _PATTERN.sub(_replace, "".join(kept))
    if truncated or len(out) > MAX_TASK_ERROR_CODE_POINTS:
        out = out[: MAX_TASK_ERROR_CODE_POINTS - len(TASK_ERROR_TRUNCATION_MARKER)] + TASK_ERROR_TRUNCATION_MARKER
    return out


def task_failure_report(exc: BaseException) -> tuple[str, dict[str, Any]]:
    """Return the sanitized fail reason and failure record published for a task error."""
    info = failure_info(exc)
    info["message"] = sanitize_task_error_text(info["message"])
    return sanitize_task_error_text(str(exc)), info


def failure_info(exc: BaseException) -> dict[str, Any]:
    """Return the unsanitized wire failure record for an exception."""
    if isinstance(exc, ApplicationFailure):
        return {
            "message": str(exc),
            "type": exc.type,
            "non_retryable": exc.non_retryable,
            "details": exc.details,
        }
    if isinstance(exc, CancelledFailure):
        return {"message": str(exc), "type": "CancelledFailure", "non_retryable": True}
    return {"message": str(exc), "type": exc.__class__.__name__}


def _replace(match: re.Match[str]) -> str:
    pem, key, value, scheme, spaces = match.group(1, 2, 3, 4, 5)
    if pem is not None:
        return _REDACTED
    if key is not None:
        # Keep the quotes of a quoted value.
        if value.startswith('"'):
            return f'{key}"{_REDACTED}"'
        if value.startswith("'"):
            return f"{key}'{_REDACTED}'"
        return key + _REDACTED
    if scheme is not None:
        return scheme + spaces + _REDACTED
    return _REDACTED
