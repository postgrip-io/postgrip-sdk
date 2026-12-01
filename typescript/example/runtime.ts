// Pinned managed-runtime defaults shared by the runnable examples.
//
// The image is digest-qualified, the SDK source is one commit whose GitHub
// archive is checked against a SHA-256 before it is unpacked, and dependencies
// install from the lockfile at that commit. The task environment carries only
// these non-secret example settings; the host Agent injects the delegated
// runtime session itself. See docs/design/example-runtime-pinning-20261201.md.

/** `oven/bun:1.4.5`, resolved to its multi-platform index digest. */
export const RUNTIME_IMAGE = 'oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18';
export const RUNTIME_COMMAND = 'sh';
/** Commit of github.com/postgrip-io/postgrip-sdk whose example the runtime runs. */
export const RUNTIME_SOURCE_REF = 'fb503efa22fb18a4b524af2c6fcacedfdd1c97a0';
/** SHA-256 of `https://github.com/postgrip-io/postgrip-sdk/archive/<RUNTIME_SOURCE_REF>.tar.gz`. */
export const RUNTIME_SOURCE_SHA256 = '4c6d73a1981c2cac9b24ea19ba7a9275114334fc3863c1981bca930100c42fcb';

const COMMIT = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;

/**
 * The source pin sent to the runtime as `SDK_EXAMPLE_RUNTIME_REF` and
 * `SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256`. An override must set both, as a full
 * commit hash and the SHA-256 of that commit's archive.
 */
export function runtimeSourceEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const ref = first(env, ['POSTGRIP_EXAMPLE_RUNTIME_REF', 'SDK_EXAMPLE_RUNTIME_REF']);
  const sha256 = first(env, ['POSTGRIP_EXAMPLE_RUNTIME_ARCHIVE_SHA256', 'SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256']);
  if (ref === undefined && sha256 === undefined) {
    return { SDK_EXAMPLE_RUNTIME_REF: RUNTIME_SOURCE_REF, SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256: RUNTIME_SOURCE_SHA256 };
  }
  if (ref === undefined || !COMMIT.test(ref) || sha256 === undefined || !SHA256.test(sha256)) {
    throw new Error('SDK_EXAMPLE_RUNTIME_REF must be a 40-character commit hash and SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256 the SHA-256 of its archive; set both or neither');
  }
  return { SDK_EXAMPLE_RUNTIME_REF: ref, SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256: sha256 };
}

/** The default runtime arguments that fetch, verify and run `example/<name>.ts`. */
export function runtimeArgs(name: string): string[] {
  return [
    '-lc',
    [
      'set -eu',
      'archive=/tmp/postgrip-sdk.tar.gz',
      `bun -e 'const r = await fetch(process.argv[1]); if (!r.ok) throw new Error("download failed: HTTP " + r.status); await Bun.write(process.argv[2], r);' "https://github.com/postgrip-io/postgrip-sdk/archive/\${SDK_EXAMPLE_RUNTIME_REF:?}.tar.gz" "$archive"`,
      'echo "${SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256:?}  $archive" | sha256sum -c -',
      'mkdir /tmp/postgrip-sdk',
      'tar -xzf "$archive" -C /tmp/postgrip-sdk --strip-components=1',
      'cd /tmp/postgrip-sdk/typescript',
      'bun install --frozen-lockfile',
      'bun run build',
      `exec bun run example/${name}.ts`,
    ].join('\n'),
  ];
}

function first(env: NodeJS.ProcessEnv, names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name];
    if (value) return value;
  }
  return undefined;
}
