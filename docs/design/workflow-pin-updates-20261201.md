# Keep workflow pins current

Implements SDK issue #185. Status: implemented; the first Dependabot run
happens after merge. Follows the
[workflow dependency pins design](workflow-dependency-pins-20261201.md), which
owns the pin forms that `scripts/workflow_pins.py` enforces.

## Problem and scope

#157 pinned every remote action to a commit SHA with a `# vX.Y.Z` comment, and
every Python tool to a hash lock in `.github/requirements/`. Nothing moved those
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
- **`uv`, directory `/.github/requirements`.** The locks are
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
`.github/requirements/*.{in,txt}`. Neither ends in `.md`, so `ci_policy.py`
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
  `.github/requirements/build.txt`.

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

## Manual refresh

To refresh a lock outside the Dependabot schedule, for example for an urgent
security release, rerun the command recorded in the lock's header from
`.github/requirements/`, adding `--upgrade-package <name>` (or `--upgrade` for
all packages):

```sh
cd .github/requirements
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
  dependabot-core source and a local run of the same command, not from a
  Dependabot run in this repository. The first scheduled run after merge is
  the evidence. If it edits the locks incorrectly, remove the `uv` entry and
  use the manual refresh above.
- Dependabot for the SDK packages' own dependencies (Go modules, Bun, Python
  project metadata) is a separate decision and is out of scope.
