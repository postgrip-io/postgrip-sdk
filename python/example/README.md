# example/

Managed-runtime examples intended to exercise the PostGrip Agent Python SDK end-to-end
against a live runtime service. Running an example locally submits a managed
`workflow.runtime` task to an existing agent pool. The SDK runtime worker path
runs only when a PostGrip host agent launches the example and injects
delegated runtime credentials.

## greeting

A managed-runtime demo: the local process submits the runtime command to an
agent pool, and the host-launched runtime registers one activity and one
workflow class.

```sh
pip install -e .

cp example/.env.example .env
# set POSTGRIP_TOKEN to a common tenant management token; remove the old
# POSTGRIP_AGENT_TOKEN placeholder from .env so it cannot override the token
python -m example.greeting
```

The generated `.env` file is ignored by git. The committed
`example/.env.example` contains placeholders only.

Optional overrides:

| Variable                       | Default            |
|:-------------------------------|:-------------------|
| `POSTGRIP_AGENT_TASK_QUEUE`    | `python-example`   |

When a PostGrip host agent launches the example as a `workflow.runtime` task,
it injects delegated session credentials. The SDK does not enroll standalone
agents.

The example launchers still read the legacy `POSTGRIP_AGENT_TOKEN` variable
as an explicit override. Leave it unset/absent; the SDK connection then reads
`POSTGRIP_TOKEN`. This is launcher compatibility, not a separate supported
management credential. See the [authentication owner](../../docs/authentication.md).

The launcher's runtime defaults live in `example/runtime.py`: a digest-qualified
image and one SDK commit (`SDK_EXAMPLE_RUNTIME_REF`) whose GitHub archive the
runtime checks against `SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256` before unpacking.
The SDK dependencies install as hash-checked wheels. The runtime runs that commit's example, not the
source in your checkout. To run another commit, set both variables: a full
commit hash and the SHA-256 of
`https://github.com/postgrip-io/postgrip-sdk/archive/<commit>.tar.gz`.
The task environment holds only `SDK_EXAMPLE_*` settings; the host Agent
injects the delegated runtime session, and no management token reaches the
runtime. `SDK_EXAMPLE_RUNTIME_IMAGE`, `SDK_EXAMPLE_RUNTIME_COMMAND` and
`SDK_EXAMPLE_RUNTIME_ARGS_JSON` replace these defaults; pin a replacement image
by digest. See the [design](../../docs/design/example-runtime-pinning-20261201.md).
These documentation checks do not establish that the default live launcher
succeeds.
