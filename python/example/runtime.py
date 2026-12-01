"""Pinned managed-runtime defaults shared by the runnable examples.

The image is digest-qualified, the SDK source is one commit whose GitHub
archive is checked against a SHA-256 before it is unpacked, and the SDK's
dependencies install as hash-checked wheels. The task environment carries only
these non-secret example settings; the host Agent injects the delegated
runtime session itself. See docs/design/example-runtime-pinning-20261201.md.
"""

from __future__ import annotations

import os
import re
from collections.abc import Mapping

#: ``python:3.13.18-slim-trixie``, resolved to its multi-platform index digest.
RUNTIME_IMAGE = "python:3.13.18-slim-trixie@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7"
RUNTIME_COMMAND = "sh"
#: Commit of github.com/postgrip-io/postgrip-sdk whose example the runtime runs.
RUNTIME_SOURCE_REF = "fb503efa22fb18a4b524af2c6fcacedfdd1c97a0"
#: SHA-256 of ``https://github.com/postgrip-io/postgrip-sdk/archive/<RUNTIME_SOURCE_REF>.tar.gz``.
RUNTIME_SOURCE_SHA256 = "4c6d73a1981c2cac9b24ea19ba7a9275114334fc3863c1981bca930100c42fcb"

#: The SDK's runtime dependency closure for CPython 3.13 on glibc x86_64 and
#: aarch64, with the SHA-256 of every wheel PyPI publishes for those targets.
RUNTIME_REQUIREMENTS = (
    "cryptography==50.0.2"
    " --hash=sha256:0ddc924c04591c2811ca024d62ecad4f7f6f08af8939c211438f48a16bd23602"
    " --hash=sha256:1981f1db4630889b9ef7803fadef12b056f428cb6b85c27ba57b774793b6093c"
    " --hash=sha256:4061c0079120205fb760c58acab6443e217307dcf05e3702cf970e0689972856"
    " --hash=sha256:630ebfea3bf689d075f82316324ff7433dc447fe6bc1bfc76524b74b4a9567d2"
    " --hash=sha256:79def8d059362e7831389ed3be0ecdf58a89386e1271e35dd9f5af84e81bffd0"
    " --hash=sha256:87e9ce85beb6b328ba370cc6e6aea483c92617b4c95b1d33a49297eb662bfb04"
    " --hash=sha256:9dab55f57c74c3cad24c323bacbbd04be4705ba6eb0d92e920b1fc4837ed5079"
    " --hash=sha256:c5e67125c7dca78d199ec4e116aa93dbb83494808ecbb8211a2cb09b1bf41dbd"
    " --hash=sha256:dfe9763530994147d9af1def057a5b9658b00e8f8fe8743d144d1e0911c2e454"
    " --hash=sha256:ee247f5c245c9a2fe7c8e2214e295918838e44e00a45a6718451e4004219e767"
    " --hash=sha256:f21e8a22c8605750c7af886bab299a363721264061b4ac0a30efb73cfd58efc5"
    " --hash=sha256:f9f6143a8c75945eb960d9eb98905a441394abfa24afaae239d514ffb2586480",
    "cffi==2.1.1"
    " --hash=sha256:a931079504ecc49efed7744c476a5c343a92fabf66dec2db95edb1b2fdc770e2"
    " --hash=sha256:f16c709686a78c727bbbf059f92b0bf41c6fc60deec706d2dc19f529175a6125",
    "pycparser==3.12 --hash=sha256:a076f3f489b39b43ed13563a1dafe42447445bec2e294154ec5c57fcdda4c85e",
)

_COMMIT = re.compile(r"[0-9a-f]{40}")
_SHA256 = re.compile(r"[0-9a-f]{64}")


def runtime_source_env(env: Mapping[str, str] | None = None) -> dict[str, str]:
    """The source pin sent to the runtime.

    An override must set both ``SDK_EXAMPLE_RUNTIME_REF`` (a full commit hash)
    and ``SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256`` (the SHA-256 of that commit's
    archive).
    """
    env = os.environ if env is None else env
    ref = _first(env, "POSTGRIP_EXAMPLE_RUNTIME_REF", "SDK_EXAMPLE_RUNTIME_REF")
    sha256 = _first(env, "POSTGRIP_EXAMPLE_RUNTIME_ARCHIVE_SHA256", "SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256")
    if ref is None and sha256 is None:
        ref, sha256 = RUNTIME_SOURCE_REF, RUNTIME_SOURCE_SHA256
    elif ref is None or not _COMMIT.fullmatch(ref) or sha256 is None or not _SHA256.fullmatch(sha256):
        raise RuntimeError(
            "SDK_EXAMPLE_RUNTIME_REF must be a 40-character commit hash and "
            "SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256 the SHA-256 of its archive; set both or neither"
        )
    return {"SDK_EXAMPLE_RUNTIME_REF": ref, "SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256": sha256}


def runtime_args(module: str) -> list[str]:
    """The default runtime arguments that fetch, verify and run ``example.<module>``."""
    requirements = " ".join(f"'{line}'" for line in RUNTIME_REQUIREMENTS)
    script = "\n".join(
        [
            "set -eu",
            "archive=/tmp/postgrip-sdk.tar.gz",
            "python -c 'import sys, urllib.request; urllib.request.urlretrieve(sys.argv[1], sys.argv[2])'"
            ' "https://github.com/postgrip-io/postgrip-sdk/archive/${SDK_EXAMPLE_RUNTIME_REF:?}.tar.gz" "$archive"',
            'echo "${SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256:?}  $archive" | sha256sum -c -',
            "mkdir /tmp/postgrip-sdk",
            'tar -xzf "$archive" -C /tmp/postgrip-sdk --strip-components=1',
            f"printf '%s\\n' {requirements} > /tmp/postgrip-requirements.txt",
            "python -m pip install --disable-pip-version-check --no-cache-dir --root-user-action=ignore"
            " --only-binary=:all: --require-hashes -r /tmp/postgrip-requirements.txt",
            "cd /tmp/postgrip-sdk/python",
            f"PYTHONPATH=src exec python -m example.{module}",
        ]
    )
    return ["-lc", script]


def _first(env: Mapping[str, str], *names: str) -> str | None:
    for name in names:
        value = env.get(name)
        if value:
            return value
    return None
