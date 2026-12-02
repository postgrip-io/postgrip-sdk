# Keep workflow pins current

Implements SDK issue #185. Status: implemented. The `github-actions` entry
has opened PRs since 2026-12-02. The `uv` entry failed in its first runs, so
the second slice moved the locks out of `.github/`
([lock location](#lock-location)). The first `uv` run after that move
(Dependabot Updates run 46801576509, 2026-12-02) succeeded and opened #206,
which changes only `ci/requirements/ci.in` and `ci.txt`. Follows the
[workflow dependency pins design](workflow-dependency-pins-20261201.md), which
owns the pin forms that `scripts/workflow_pins.py` enforces.

## Problem and scope

#157 pinned every remote action to a commit SHA with a `# vX.Y.Z` comment, and
every Python tool to a hash lock, then in `.github/requirements/`. Nothing moved those
pins, so they kept missing security releases. On 2026-12-01 the pinned
`actions/checkout` and `actions/setup-python` were already two majors behind
(`v4.4.0` against `v7.0.1`, and `v5.6.0` against `v7.1.0`). The issue also
listed what #157 left unpinned: the Node and Python setup versions, the runner
image, and the container images of `jekyll-build-pages` and the PyPI publish
action.

This slice adds automated updates for the pins that Dependabot can maintain.
It pins the runner label, and it records why the remaining items stay as they
are. It does not change any action or tool version. Dependabot proposes those
changes as separate PRs, and each one is reviewed like any other change.

## Decisions

### Dependabot configuration

`.github/dependabot.yml` defines two update entries. Both run weekly with a
seven-day cooldown and use the `chore(deps)` commit prefix. Each groups minor
and patch updates into one PR. Major updates arrive as one PR per dependency,
because a new major can change runtime behavior, such as an action's Node
version.

- **`github-actions`, directory `/`.** Dependabot scans `.github/workflows`. For
  a SHA pin it proposes the commit of the newest release tag. It rewrites a
  same-line comment that ends with the old version to the most specific tag at
  the new commit, so `# v4.4.0` becomes `# v7.0.1`. Local `./` workflow calls
  are ignored, which matches the checker. `docker://` references are not
  supported; this repository has none.
- **`uv`, directory `/ci/requirements`.** The locks are
  `uv pip compile --universal --python-version 3.11 --generate-hashes` output.
  The `uv` ecosystem treats a `.txt` with a same-named `.in` as compiled. It
  reruns `uv pip compile -P <name>==<version>` on the `.in` file. It derives
  `--generate-hashes`, `--universal` and `--python-version` from the existing
  lock, then restores the original header. This is Dependabot's
  `CompileFileUpdater` in `dependabot-core/uv`, checked on 2026-12-01. The
  GitHub documentation lists the `uv` ecosystem but does not describe this
  behavior. The `pip` ecosystem is not used. It recognizes only pip-tools
  headers, so it would edit each `.txt` entry and its hashes separately,
  without resolving the set again.
- **Cooldown.** Version updates wait seven days after a release, so a
  compromised release that is yanked within days is never proposed. Security
  updates are not affected; GitHub's documentation states that cooldown applies
  only to version updates.

### Dependabot PRs and the checker

A Dependabot PR changes `.github/workflows/*.yml` or
`ci/requirements/*.{in,txt}`. Neither ends in `.md`, so `ci_policy.py`
selects the full suite, and the `changes` job runs `workflow_pins.py` as it
does on every PR. `ci.yml` uses no secrets, so CI works with the read-only
token and no secrets, which is how Dependabot PRs run.
`test_ci_policy.py` covers these paths and `.github/dependabot.yml`.

`test/fixtures/workflow-pins/` holds Dependabot-shaped updates that
`test_workflow_pins.py` checks:

- `dependabot-github-actions.{before,after}.yml` moves `actions/checkout` and
  `actions/setup-python` from the current pins to the real `v7.0.1` and
  `v7.1.0` release commits, with comments rewritten as Dependabot's
  `VersionCommenter` does. Both files pass, and only the SHA and the comment
  version change on each line. A bump that drops the comment still fails.
- `dependabot-uv.{before,after}.txt` is a `build` lock with setuptools 84.1.0.
  The second file is the output of Dependabot's command
  (`uv pip compile --no-build-isolation --output-file=build.txt
  --generate-hashes --universal --python-version=3.11 -P setuptools==84.2.1
  build.in`) with the header restored. Both pass `check_lock`, and the header
  is unchanged. That output is byte-identical to the current
  `ci/requirements/build.txt`.

A test also checks that the configuration covers both directories and that
every lock has the `.in` file and header that the `uv` updater needs.

### Remaining unpinned items

| Item | Decision | Why |
| --- | --- | --- |
| Runner image | **Pinned** to the `ubuntu-26.04` label in every job. `workflow_pins.py` refuses `ubuntu-`, `windows-` and `macos-latest` anywhere outside a comment line, including matrix values and expressions. | `ubuntu-latest` already ran `ubuntu-26.04` in every job of the 2026-12-01 `main` runs, so the change does not alter behavior. It stops a silent OS major change when GitHub moves `latest`. The image's weekly software updates cannot be pinned on GitHub-hosted runners. Dependabot does not update runner labels. Move the label by hand when GitHub announces the image's retirement; a retired label fails loudly. |
| Python `3.11`–`3.13` and `3.12`; Node `24` | **Not pinned** to a patch release. | Dependabot does not update setup action inputs. An exact patch would stop interpreter security fixes and need a manual refresh for every release. The CI matrix also exists to test current patches. `setup-python` and `setup-node` resolve from the runner tool cache or GitHub's version manifests, which come from the same platform that supplies the runner image. Patch pins would therefore add little integrity for their cost. Go is already exact through `go-version-file: go/go.mod`. |
| `pip` bundled with setup-python | **Not pinned.** | It only installs hash locks with `--require-hashes`, so it verifies every artifact against the lock. |
| `jekyll-build-pages` image | **Pinned through the action.** | The action at its pinned SHA declares `docker://ghcr.io/actions/jekyll-build-pages:v1.0.13`, a tag. A digest would require replacing the action with our own `docker://…@sha256:` step and passing its inputs by hand. Dependabot does not update `docker://` references, so that digest would go stale silently, and `docs.yml` cannot be exercised from a PR. When Dependabot bumps the action, the image tag moves with it. |
| PyPI publish image | **Pinned through the action.** | `pypa/gh-action-pypi-publish` builds a trampoline action at run time that runs `ghcr.io/pypa/gh-action-pypi-publish:<action ref>`, the image upstream publishes for the pinned commit. A digest is not configurable, and running the image directly would mean reimplementing the trusted-publishing token exchange in a tag-only workflow. Dependabot bumps of the action move the image. |
| Bun `1.4.0`, npm `11.21.3`, `ws@8.21.3` smoke dependency | **Exact pins, refreshed by hand.** | Dependabot does not read versions inside workflow `with:` inputs or `run:` scripts. Change them in a reviewed PR when the toolchain changes. |

## Lock location

The first `uv` runs after #190 merged (Dependabot Updates runs 46782062621 and
46782063891, 2026-12-02) failed before opening a PR. Each one found the
`coverage` 7.15.0 → 7.17.5 update, set `ci.in` to the new pin, and recompiled
`ci.txt` with `uv pip compile --build-isolation --output-file=ci.txt
--generate-hashes --universal --python-version=3.11 -P coverage==7.17.5 ci.in`.
The compile succeeded. The updater then sent the changed files to Dependabot's
service with `POST /update_jobs/<id>/create_pull_request`, and the service
answered `400 {"detail":"The request contains invalid or unauthorized
changes"}`. The updater maps a 400 with that detail to
`dependency_file_not_supported` (`updater/lib/dependabot/api_client.rb`), so
the error type does not mean that the files failed to parse. The service is not open source, and
the response names no file or rule, so the cause comes from the following
evidence rather than from documentation:

- `pyca/cryptography` runs the `uv` ecosystem on `/` and on
  `/.github/requirements/`. Its `.github/requirements/` holds a
  `build-requirements.{in,txt}` pair with the same `uv pip compile --universal
  --generate-hashes` header as ours. From 2025-12 to 2026-05 Dependabot opened
  12–17 `dependabot/uv/dot-github/requirements/*` PRs each month; the last one
  is #14879 on 2026-05-19. Since then it has opened none, while `uv` PRs for
  `/` continued at 30–64 a month through 2026-11. Its configuration did not
  change in that period, apart from cooldown exclusions on 2026-07-14.
- Other repositories show the same cutoff. GitHub search on 2026-12-02 finds
  71 Dependabot PRs from `dependabot/uv/dot-github/*` branches created in
  2026-04, the last on 2026-05-21, and none created after it. Two
  dependabot-core issues (#15237 and #15721) report the same 400 for npm
  directories under `.github/` that had worked until about 2026-05-18.
- The service still accepts the same kind of change outside `.github/`. On
  2026-11-05 `vlasky/gridhour-au` received a `uv` PR for `requirements/dev.txt`.
  That repository has `{dev,docs,release}.{in,txt}` pairs with our header
  (`--universal --python-version 3.11 --generate-hashes`). On 2026-12-02
  `andrewRCr/CineXplorer` received one that changed both `req.dev.in` and
  `req.dev.txt`. So the service accepts a `dev.txt` lock in a `requirements/`
  directory, and a change to the `.in` file beside a lock.
- The rule is not "only `github-actions` may write under `.github/`". On
  2026-12-01, `pip` ecosystem PRs still changed `.github/requirements/*.txt` in
  other repositories, for example `thiebes/curved-text` #92. The `pip`
  ecosystem stays unsuitable for these locks, for the reason given above.

The locks therefore moved to `ci/requirements/`, outside `.github/`, with no
content change. `ci/` holds CI tool inputs that are not part of an SDK package,
and the `requirements/` directory name matches the accepted layout above.
The `uv` entry, every workflow install, `workflow_pins.py` (`LOCK_DIR`, the
accepted `-r` path and the referenced-lock check), its tests and fixtures, and
the current guides moved with them. `test_workflow_pins.py` now fails if any
entry other than `github-actions` targets a directory under `.github/`, or if
the lock directory is under `.github/`.

## Manual refresh

To refresh a lock outside the Dependabot schedule, for example for an urgent
security release, rerun the command recorded in the lock's header from
`ci/requirements/`, adding `--upgrade-package <name>` (or `--upgrade` for
all packages):

```sh
cd ci/requirements
uv pip compile --universal --python-version 3.11 --generate-hashes --upgrade-package <name> docs.in -o docs.txt
```

For an action, resolve the release tag to its commit SHA with
`gh api repos/<owner>/<repo>/git/ref/tags/<tag>`. Dereference an annotated tag
through `git/tags/<sha>`. Write the commit SHA with a `# <tag>` comment.
`python3 -m unittest discover -s scripts -p test_workflow_pins.py` must pass.

## Limits

- The checker still cannot prove that a SHA matches its comment, or that a lock
  matches its `.in` file. Review each Dependabot PR against its release notes
  and linked commits. A comment that does not end with the old version is
  not rewritten by Dependabot. The pin then still passes, but the comment is
  stale. Every current pin uses the exact `# vX.Y.Z` form that Dependabot
  rewrites.
- The Dependabot behavior for `uv pip compile` locks comes from the
  dependabot-core source, a local run of the same command and the two failed
  runs in [Lock location](#lock-location). The first run after the move
  (46801576509) produced #206, which kept the lock header and passed
  `test_workflow_pins.py` in CI. That is one run, not a guarantee. If a later
  run fails, or edits the locks incorrectly, remove the `uv` entry and use the
  manual refresh above.
- The rejection of `uv` changes under `.github/` is inferred from public
  repositories and dependabot-core issues. GitHub does not document it, and
  the service's response names no file or rule. It could also change.
- Dependabot for the SDK packages' own dependencies (Go modules, Bun, Python
  project metadata) is a separate decision and is out of scope.
