// Package exampleruntime holds the pinned managed-runtime defaults shared by
// the runnable Go examples.
//
// The image is digest-qualified, the SDK source is one commit whose GitHub
// archive is checked against a SHA-256 before it is unpacked, and modules are
// verified against go.sum at that commit with the image's own toolchain. The
// task environment carries only these non-secret example settings; the host
// Agent injects the delegated runtime session itself. See
// docs/design/example-runtime-pinning-20261201.md.
package exampleruntime

import (
	"errors"
	"regexp"
	"strings"
)

const (
	// Image is golang:1.25.14-bookworm, resolved to its multi-platform index digest.
	Image = "golang:1.25.14-bookworm@sha256:3b4a11519ad929d1e1d261a12cff056f0c85b735253d7d861346b9c6f8b36437"
	// Command runs Args.
	Command = "sh"
	// SourceRef is the commit of github.com/postgrip-io/postgrip-sdk whose
	// example the runtime runs.
	SourceRef = "fb503efa22fb18a4b524af2c6fcacedfdd1c97a0"
	// SourceSHA256 is the SHA-256 of
	// https://github.com/postgrip-io/postgrip-sdk/archive/<SourceRef>.tar.gz.
	SourceSHA256 = "4c6d73a1981c2cac9b24ea19ba7a9275114334fc3863c1981bca930100c42fcb"
)

var (
	commitPattern = regexp.MustCompile(`^[0-9a-f]{40}$`)
	sha256Pattern = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// SourceEnv returns the source pin sent to the runtime. An override must set
// both SDK_EXAMPLE_RUNTIME_REF (a full commit hash) and
// SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256 (the SHA-256 of that commit's archive).
func SourceEnv(getenv func(string) string) (map[string]string, error) {
	ref := first(getenv, "POSTGRIP_EXAMPLE_RUNTIME_REF", "SDK_EXAMPLE_RUNTIME_REF")
	sum := first(getenv, "POSTGRIP_EXAMPLE_RUNTIME_ARCHIVE_SHA256", "SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256")
	if ref == "" && sum == "" {
		ref, sum = SourceRef, SourceSHA256
	} else if !commitPattern.MatchString(ref) || !sha256Pattern.MatchString(sum) {
		return nil, errors.New("SDK_EXAMPLE_RUNTIME_REF must be a 40-character commit hash and SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256 the SHA-256 of its archive; set both or neither")
	}
	return map[string]string{
		"SDK_EXAMPLE_RUNTIME_REF":            ref,
		"SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256": sum,
	}, nil
}

// Args returns the default runtime arguments that fetch, verify and run
// ./agent/example/<example>.
func Args(example string) []string {
	return []string{"-lc", strings.Join([]string{
		"set -eu",
		"archive=/tmp/postgrip-sdk.tar.gz",
		`curl -fsSL -o "$archive" "https://github.com/postgrip-io/postgrip-sdk/archive/${SDK_EXAMPLE_RUNTIME_REF:?}.tar.gz"`,
		`echo "${SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256:?}  $archive" | sha256sum -c -`,
		"mkdir /tmp/postgrip-sdk",
		`tar -xzf "$archive" -C /tmp/postgrip-sdk --strip-components=1`,
		"cd /tmp/postgrip-sdk/go",
		"PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local GOFLAGS=-mod=readonly exec go run ./agent/example/" + example,
	}, "\n")}
}

func first(getenv func(string) string, keys ...string) string {
	for _, key := range keys {
		if value := getenv(key); value != "" {
			return value
		}
	}
	return ""
}
