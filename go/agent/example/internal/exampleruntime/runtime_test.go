package exampleruntime

import (
	"regexp"
	"strings"
	"testing"
)

func TestDefaultsArePinned(t *testing.T) {
	if !regexp.MustCompile(`^[a-z0-9./-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$`).MatchString(Image) {
		t.Fatalf("Image %q is not a digest-qualified reference", Image)
	}
	if !commitPattern.MatchString(SourceRef) {
		t.Fatalf("SourceRef %q is not a full commit hash", SourceRef)
	}
	if !sha256Pattern.MatchString(SourceSHA256) {
		t.Fatalf("SourceSHA256 %q is not a SHA-256", SourceSHA256)
	}
}

func TestArgsVerifyThePinnedSourceAndInstallNothingFloating(t *testing.T) {
	args := Args("greeting")
	if len(args) != 2 || args[0] != "-lc" {
		t.Fatalf("Args = %q", args)
	}
	script := args[1]
	for _, want := range []string{
		"set -eu",
		"/archive/${SDK_EXAMPLE_RUNTIME_REF:?}.tar.gz",
		`echo "${SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256:?}  $archive" | sha256sum -c -`,
		"GOTOOLCHAIN=local GOFLAGS=-mod=readonly exec go run ./agent/example/greeting",
	} {
		if !strings.Contains(script, want) {
			t.Errorf("script lacks %q:\n%s", want, script)
		}
	}
	// The checksum must be verified before the archive is unpacked or run.
	if strings.Index(script, "sha256sum -c") > strings.Index(script, "tar -xzf") {
		t.Errorf("script unpacks the archive before verifying it:\n%s", script)
	}
	for _, floating := range []string{":-main", "@latest", "apt-get", "git clone", "go install", "go get", "POSTGRIP_"} {
		if strings.Contains(script, floating) {
			t.Errorf("script contains %q:\n%s", floating, script)
		}
	}
}

func TestSourceEnv(t *testing.T) {
	const ref = "0123456789abcdef0123456789abcdef01234567"
	const sum = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	cases := []struct {
		name    string
		env     map[string]string
		wantRef string
		wantSum string
		wantErr bool
	}{
		{name: "default", wantRef: SourceRef, wantSum: SourceSHA256},
		{name: "override both", env: map[string]string{"SDK_EXAMPLE_RUNTIME_REF": ref, "SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256": sum}, wantRef: ref, wantSum: sum},
		{name: "legacy names", env: map[string]string{"POSTGRIP_EXAMPLE_RUNTIME_REF": ref, "POSTGRIP_EXAMPLE_RUNTIME_ARCHIVE_SHA256": sum}, wantRef: ref, wantSum: sum},
		{name: "ref without checksum", env: map[string]string{"SDK_EXAMPLE_RUNTIME_REF": ref}, wantErr: true},
		{name: "checksum without ref", env: map[string]string{"SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256": sum}, wantErr: true},
		{name: "branch name", env: map[string]string{"SDK_EXAMPLE_RUNTIME_REF": "main", "SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256": sum}, wantErr: true},
		{name: "short checksum", env: map[string]string{"SDK_EXAMPLE_RUNTIME_REF": ref, "SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256": "abc"}, wantErr: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env, err := SourceEnv(func(key string) string { return tc.env[key] })
			if tc.wantErr {
				if err == nil {
					t.Fatalf("SourceEnv = %v, want error", env)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			want := map[string]string{"SDK_EXAMPLE_RUNTIME_REF": tc.wantRef, "SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256": tc.wantSum}
			if len(env) != len(want) || env["SDK_EXAMPLE_RUNTIME_REF"] != tc.wantRef || env["SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256"] != tc.wantSum {
				t.Fatalf("SourceEnv = %v, want %v", env, want)
			}
		})
	}
}
