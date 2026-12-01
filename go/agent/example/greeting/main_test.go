package main

import (
	"reflect"
	"strings"
	"testing"

	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/example/internal/exampleruntime"
)

func TestWorkflowRuntimeInputIsPinnedAndCarriesNoCredential(t *testing.T) {
	for _, key := range []string{
		"SDK_EXAMPLE_RUNTIME_IMAGE", "POSTGRIP_EXAMPLE_RUNTIME_IMAGE",
		"SDK_EXAMPLE_RUNTIME_COMMAND", "POSTGRIP_EXAMPLE_RUNTIME_COMMAND",
		"SDK_EXAMPLE_RUNTIME_ARGS_JSON", "POSTGRIP_EXAMPLE_RUNTIME_ARGS_JSON",
		"SDK_EXAMPLE_RUNTIME_REF", "POSTGRIP_EXAMPLE_RUNTIME_REF",
		"SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256", "POSTGRIP_EXAMPLE_RUNTIME_ARCHIVE_SHA256",
		"SDK_EXAMPLE_GREETING_NAME",
	} {
		t.Setenv(key, "")
	}
	secrets := map[string]string{
		"POSTGRIP_TOKEN":                     "management-secret",
		"POSTGRIP_AGENT_TOKEN":               "legacy-management-secret",
		"POSTGRIP_AGENT_ACCESS_TOKEN":        "delegated-access-secret",
		"POSTGRIP_AGENT_REFRESH_TOKEN":       "delegated-refresh-secret",
		"POSTGRIP_AGENT_SIGNING_PRIVATE_KEY": "delegated-signing-secret",
	}
	for key, value := range secrets {
		t.Setenv(key, value)
	}

	input, err := workflowRuntimeInput()
	if err != nil {
		t.Fatal(err)
	}
	if input.Image != exampleruntime.Image || input.Command != exampleruntime.Command {
		t.Fatalf("image/command = %q %q, want the pinned defaults", input.Image, input.Command)
	}
	if !reflect.DeepEqual(input.Args, exampleruntime.Args("greeting")) {
		t.Fatalf("args = %q", input.Args)
	}
	want := map[string]string{
		"SDK_EXAMPLE_GREETING_NAME":          "PostGrip",
		"SDK_EXAMPLE_RUNTIME_REF":            exampleruntime.SourceRef,
		"SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256": exampleruntime.SourceSHA256,
	}
	if !reflect.DeepEqual(input.Env, want) {
		t.Fatalf("env = %v, want %v", input.Env, want)
	}
	all := strings.Join(append(append([]string{input.Image, input.Command}, input.Args...), envValues(input.Env)...), "\n")
	for key, secret := range secrets {
		if strings.Contains(all, secret) {
			t.Errorf("runtime task carries %s", key)
		}
	}
}

func envValues(env map[string]string) []string {
	values := make([]string, 0, len(env))
	for _, value := range env {
		values = append(values, value)
	}
	return values
}
