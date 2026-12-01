# Isolate production smoke credentials

Implements SDK issue #164. Status: implemented. It builds on the
[workflow dependency pins](workflow-dependency-pins-20261201.md) from #157.

## Problem and scope

`live-production-smoke.yml` set `POSTGRIP_TOKEN` in job-level `env:`. Every
step in the job had the production management token in its environment,
including `pip install`, `python -m build` and the wheel install. Any code those
steps ran, such as a build backend or a package install hook, could read the
token. Only the read-only smoke step needs it.

This slice changes that workflow and adds a repository-wide regression check.
The smoke scenario, its allowlist, the environment and its secret names stay
unchanged. No other workflow currently places a secret at job or workflow
level. `live-pre-release-gate.yml` passes `SDK_LIVE_DISPATCH_TOKEN` only to the
step that runs `scripts/sdk_live_gate.py`.

## Decisions

- **Build job.** A `build` job has no `environment:` and no secret. It uses
  `persist-credentials: false`. It installs the hash-locked build tooling and
  builds the wheel with `--no-isolation`. It uploads only
  `python/dist/postgrip-*.whl`, with one-day retention.
- **Smoke job.** The `live` job needs `build` and keeps the
  `sdk-live-production-smoke` environment. It checks out with
  `persist-credentials: false` and downloads the wheel. Without any secret in
  its environment, it installs the hash-locked `runtime` lock and then the wheel
  with `--no-deps`.
- **Credentials.** Only the "Run hard-coded public read-only smoke allowlist"
  step gets the endpoint variables, `POSTGRIP_TOKEN` and
  `POSTGRIP_LIVE_DISPOSABLE`, as step `env:`. The ledger upload is unchanged.
- **What still runs with the token.** The SDK and its locked runtime
  dependencies still run with the token, because they are the code under test.
  Hash locks constrain that code to reviewed versions. Build tooling no longer
  runs in a job that can read the secret.

## Enforcement

`scripts/workflow_secrets.py` runs as `scripts/test_workflow_secrets.py` in the
CI `changes` job. It tracks YAML block-mapping indentation in every workflow.
A `${{ secrets.* }}` expression is allowed only under a step's `env:` or
`with:`, or a reusable-workflow call's `secrets:`. `secrets: inherit` passes
secrets to a workflow that this same check also covers. The check rejects:

- secrets in workflow-level `env:`, job-level `env:`, containers or any other
  path;
- secrets interpolated into a `run:` script;
- install or build commands in a step that receives a secret. These include
  `pip install|wheel|download`, `python -m build|pip`,
  `npm install|ci|pack`, `bun install|add|build`, `go build|install|get`,
  `uv`, `npx` and artifact inspection.

A secret in a path the parser cannot place is a finding.

## Limits

- The check covers this repository's workflow files. The private
  `postgrip-sdk-live` stage workflows are outside it.
- The check reads the YAML block style these workflows use. It does not
  evaluate expressions. It also does not detect a step that leaks a secret it
  legitimately receives.
- A hosted run on `main` (hourly or `workflow_dispatch`) must confirm the
  artifact handoff and the smoke. A PR cannot run the protected environment,
  and this slice ran no live call.
