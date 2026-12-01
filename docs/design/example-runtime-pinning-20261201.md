# Pinned managed-runtime example artifacts

Implements SDK issue #161. Status: implemented.

## Problem and scope

Each runnable example (`greeting`, `longrun` in Go, TypeScript and Python)
submits a `workflow.runtime` task whose default image, command and arguments
fetch and run the SDK example inside a host-launched container. The example
READMEs called these "pinned runtime image/command defaults", but:

- Images were floating tags: `oven/bun:1`, `python:3.13-slim`,
  `golang:1.25-bookworm`.
- TypeScript cloned the default branch (`git clone --depth 1`) after an
  unpinned `apt-get install git`, so it ran whatever `main` held.
- Python ran an unpinned `pip install cryptography`, downloaded a commit
  archive without verifying it, and fell back to `main` when the ref was
  missing. It also expected the former `postgrip-sdks-*` archive directory, so
  the default bootstrap no longer found the source.
- Go fetched a pinned commit with git, but fell back to `main` when the ref was
  missing.

Delegated credentials were checked and are already scoped. The task
environment the launchers send contains only `SDK_EXAMPLE_*` values (greeting
name, run label/counts, source ref). The host Agent
(`postgrip-agent/internal/agentlifecyclemodel/runtime_env_model.go` and
`agentshellexecmodel/environment_model.go` in web) forwards no task variable
with a `POSTGRIP_` prefix except its own delegated session keys, which it
injects itself. No management token reaches the runtime. This slice keeps that
property and adds regression coverage for it. It does not change runtime-mode
connection code, which executes from the pinned commit, not from the local
checkout.

## Invariant

With no overrides, an example's runtime task names a digest-qualified image
and runs exactly one SDK commit, whose archive is verified against a recorded
SHA-256 before it is unpacked. Every dependency install is locked (bun lockfile,
`go.sum`, hash-checked Python wheels). Nothing resolves a branch, a floating
tag or the newest package version. The task environment contains only
non-secret `SDK_EXAMPLE_*` settings.

## Chosen behavior

One shared module per language owns the defaults:
`typescript/example/runtime.ts`, `python/example/runtime.py` and
`go/agent/example/internal/exampleruntime`. Each example takes its image,
command and argument defaults and its source environment from that module.

| Pin | Value | How it was verified |
| --- | --- | --- |
| TypeScript image | `oven/bun:1.4.5@sha256:3aa040e5…b2ee18` | `docker buildx imagetools inspect` and the Docker Hub registry API `Docker-Content-Digest` agree; equal to the digest `oven/bun:1` resolved to on 2026-12-01. |
| Python image | `python:3.13.18-slim-trixie@sha256:168d3a5d…4e82a7` | Same two checks; equal to `python:3.13-slim` on 2026-12-01. |
| Go image | `golang:1.25.14-bookworm@sha256:3b4a1151…b36437` | Same two checks; equal to `golang:1.25-bookworm` on 2026-12-01. Go 1.25.14 satisfies `go 1.25.0` in `go.mod`. |
| SDK source | commit `fb503efa22fb18a4b524af2c6fcacedfdd1c97a0` (the #162 merge) | Its GitHub `archive/<commit>.tar.gz`, downloaded twice through `github.com` and `codeload.github.com`, hashed to `4c6d73a1…00c42fcb`, and its unpacked tree is byte-identical (`diff -r`) to `git archive` of that commit. |
| Python dependencies | `cryptography==50.0.2`, `cffi==2.1.1`, `pycparser==3.12` | Hashes of every CPython 3.13 glibc x86_64/aarch64 wheel from the PyPI JSON API; installed with `--only-binary=:all: --require-hashes`, which also rejects any unpinned transitive dependency. |

The runtime script, run with `sh -lc` and `set -eu`, downloads
`https://github.com/postgrip-io/postgrip-sdk/archive/${SDK_EXAMPLE_RUNTIME_REF}.tar.gz`
with the image's own tool (Bun `fetch`, Python `urllib`, Go image `curl`). It
checks the file with `sha256sum -c` against `SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256`
and only then unpacks it. It then installs the locked dependencies and `exec`s
the example. TypeScript uses `bun install --frozen-lockfile`. Python uses the
hash-checked requirements above. Go uses `GOTOOLCHAIN=local GOFLAGS=-mod=readonly`,
so modules must match `go.sum` and the image's toolchain is not replaced. Both
variables are required (`${VAR:?}`); there is no `main` fallback.

The launcher sends the ref and checksum as task variables. An override must set
both `SDK_EXAMPLE_RUNTIME_REF` (40-character commit) and
`SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256` (64-character SHA-256), or the legacy
`POSTGRIP_EXAMPLE_*` names. A partial or malformed override fails before
submission. The image, command and argument overrides still replace the
defaults wholesale, as before; the READMEs ask for digest-pinned replacements.

Advancing the defaults is a deliberate change: resolve new digests, choose a
commit on `main`, record its archive SHA-256 and update the module and this
table together.

## Tests

- Go `exampleruntime`: the image is digest-qualified, and the ref and checksum
  are well-formed. The script verifies before it unpacks and has no `main`
  fallback, `apt-get`, `git clone`, `go install`/`go get`, `@latest` or
  `POSTGRIP_` reference. Override validation is table-tested.
- Go `greeting`/`longrun`: `workflowRuntimeInput` with management and
  delegated credentials in the process environment yields the pinned
  image/args and exactly the expected `SDK_EXAMPLE_*` environment, and carries
  no credential value.
- Python `test_example_runtime.py`: the same pin, script and override checks.
  Requirement lines must be exact versions with hashes over the full
  dependency closure. Each example's `submit_managed_runtime` runs against a
  fake client with credentials in the environment and is checked the same way.
- TypeScript `runtime-pinning.test.ts`: the same pin, script and override
  checks. Each runnable example runs in a `bun` subprocess whose preloaded
  `fetch` records the submitted task. The test asserts the payload image, args
  and source env, that env keys are only `SDK_EXAMPLE_*`, and that no
  credential value from the environment appears in the request body.

Against the previous examples the submission tests fail in every language: the
TypeScript and Python payload images are floating tags, and the Go builders
did not exist.

## Evidence limits

Each default bootstrap ran locally in its digest-pinned `linux/amd64` image,
with the task variables the launcher sends and an unreachable orchestrator. The
archive verified (`OK`), dependencies installed (Python:
`Successfully installed cffi-2.1.1 cryptography-50.0.2 pycparser-3.12`), and
the example started and failed only at the orchestrator connection. With a
wrong checksum each run stopped at `sha256sum` before unpacking. No managed
runtime ran on stage or production. `linux/arm64` was not executed; its wheel
hashes and image index entries were checked statically. This design does not
rely on GitHub keeping generated archive bytes stable. If they change, the
bootstrap fails closed; record a new checksum only after confirming the
unpacked tree matches the commit. Debian packages inside the base images
are fixed by the image digest, not re-resolved at run time.
