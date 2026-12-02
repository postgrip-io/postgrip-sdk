# Pin workflow actions and tools

Implements SDK issue #157. Status: implemented. It closes the CI gap listed in
[SDK CI](../development/testing.md#executable-ci-owners) as "tag-based action
references". Other gaps listed there are still open.

## Problem and scope

The publishing workflows ran actions by moving tags, such as
`actions/checkout@v4` and `pypa/gh-action-pypi-publish@release/v1`. They also
installed tools by open ranges: `pip install --upgrade build`,
`npm install --global "npm@^11.5.1"`. `python -m build` added a third input,
because build isolation resolves the newest `setuptools>=68` on every run.
Each run therefore executed whatever those refs and indexes served at that
moment. The npm and PyPI jobs hold trusted-publishing OIDC identities, and
`publish-go.yml` holds `contents: write`. A repointed tag or a new release on
the index would run in those jobs with no change in this repository.

Scope covers every workflow in `.github/workflows`, not only the three
`publish-*.yml` files:

- The publishing workflows call `ci.yml` and `live-pre-release-gate.yml`, so
  both run on the publishing path.
- `docs.yml` deploys GitHub Pages with `pages: write` and `id-token: write`,
  which makes it a publishing workflow too.
- `live-production-smoke.yml` holds a production token. Its separate
  credential exposure is issue #164. This slice pins only its actions and
  installs.

One rule for all workflows is simpler to review and enforce than per-file
exceptions. Local `./` workflow calls are files in the same commit and need no
pin.

## Decisions

- **Actions.** Each remote `uses:` names a full 40-character commit SHA and
  ends with a `# vX.Y.Z` comment. The SHA is the commit that the existing major
  tag pointed to on 2026-12-01. It was resolved with
  `gh api repos/<owner>/<repo>/git/ref/tags/<tag>`, with annotated tags
  dereferenced through `git/tags/<sha>`. The comment names the exact release tag
  at that same commit. Majors are unchanged, so behavior is the same as the
  last tag-based run. `pypa/gh-action-pypi-publish` followed the `release/v1`
  branch; it is now pinned to `v1.14.3`. That action runs the container image
  `ghcr.io/pypa/gh-action-pypi-publish:<sha>`, which upstream publishes for
  each commit. On 2026-12-01, that image had the same digest as `release-v1`.
- **Python tools.** Python tools come only from hash-locked files in
  `ci/requirements/`. They were first in `.github/requirements/`; #185 moved
  them so that Dependabot can update them
  ([lock location](workflow-pin-updates-20261201.md#lock-location)).
  Each `.txt` is compiled from the `.in` file beside
  it, and its header records the exact `uv pip compile --universal
  --python-version 3.11 --generate-hashes` command:
  - `build`: `build` and `setuptools`, the build frontend and backend.
  - `runtime`: the SDK's runtime dependency, `cryptography`.
  - `ci`: `coverage` and `jsonschema` for tests.
  - `docs`: `mkdocs-material`.

  Workflows install these files with `--require-hashes`. They install the
  built wheel with `--no-deps`, so its dependencies also come from the
  `runtime` lock. `python -m build` runs with `--no-isolation`.
  `check_release_artifacts.py` gains `--no-build-isolation` for the same
  reason. The default stays isolated, so local runs do not need `setuptools`.
  Universal locks cover the 3.11–3.13 CI matrix.
- **npm.** The trusted-publishing job installs `npm@11.21.3`, an exact version
  that satisfies the previous `^11.5.1` floor. The packed-package smoke test
  installs with `--ignore-scripts`. It names each direct runtime dependency at
  the version that `bun install --frozen-lockfile` installed, which is
  currently `ws@8.21.3`. Registry versions are immutable once published. The
  registry verifies tarball integrity.
- **Already locked.** `bun install --frozen-lockfile` and Go modules, which are
  verified by `go.sum`, need no change. The checker requires
  `--frozen-lockfile`.

## Enforcement

`scripts/workflow_pins.py` checks every workflow and lock file. It runs as
`scripts/test_workflow_pins.py`, alongside the CI policy tests in the `changes`
job, so it also runs on Markdown-only PRs. The checker refuses the following:

- A remote `uses:` that is not a SHA, or a SHA without a release comment.
- A `docker://` image without a digest.
- A `uses:` value it cannot read.
- A `pip install` of anything other than a `ci/requirements/*.txt` file
  with `--require-hashes`, or a local wheel with `--no-deps`.
- `python -m build` without `--no-isolation`.
- Python artifact inspection without `--no-build-isolation`.
- `npm install --global` without an exact version.
- A local `npm install` without `--ignore-scripts`, or with a registry range.
- `bun install` without `--frozen-lockfile`.
- Installers with no reviewed pin form: `npx`, `bunx`, `pipx`, `uvx`,
  `uv pip|tool`, `go install`, `go run …@` and `gem` or `cargo install`.
- A lock entry that is not `name==version` with `sha256` hashes.
- A lock file that a workflow references but that does not exist.
- An `ubuntu-`, `windows-` or `macos-latest` runner label outside a comment line.
  #185 added this rule ([pin update design](workflow-pin-updates-20261201.md)).

The scanner reads lines and joins shell continuations. It fails closed: an
installer line that it cannot tokenize is a finding.

## Limits and follow-ups

- Hosted runtimes are not pinned. Node `24` and Python `3.12` follow the
  version lines from the pinned setup actions, and setup-python's bundled
  `pip` is not pinned. The runner image's contents and its preinstalled `gh`
  CLI are not pinned either. Since #185, jobs name the `ubuntu-26.04` label
  instead of `ubuntu-latest`.
- Two pinned actions run container images by tag, not by digest.
  `actions/jekyll-build-pages` uses `jekyll-build-pages:v1.0.13`, and the PyPI
  publish action uses its image tagged with the commit SHA. The
  [pin update design](workflow-pin-updates-20261201.md) explains why each of
  these items stays as it is.
- In the npm smoke test, transitive dependencies of future runtime
  dependencies would still resolve from ranges. `ws` has none.
- The checker cannot prove that a lock matches its `.in` file, or that a SHA
  still exists upstream. Regenerate locks with the recorded command and verify
  SHAs with the `gh api` lookups above during review.
- Pins do not update themselves. Issue #185 added a Dependabot configuration
  for `github-actions` and for the locks through the `uv` ecosystem, not `pip`.
  The [pin update design](workflow-pin-updates-20261201.md) owns that policy.
- A hosted run must confirm that the reusable and publishing workflows still
  pass. Tag-triggered publishing cannot run from a PR.
