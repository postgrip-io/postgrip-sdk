package main

import (
	"reflect"
	"strings"
	"testing"

	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/example/internal/exampleruntime"
)

func TestWorkflowRuntimeInputIsPinnedAndCarriesNoCredential(t *testing.T) {
	for _, prefix := range []string{"SDK_EXAMPLE_", "POSTGRIP_EXAMPLE_"} {
		for _, name := range []string{
			"RUNTIME_IMAGE", "RUNTIME_COMMAND", "RUNTIME_ARGS_JSON", "RUNTIME_REF", "RUNTIME_ARCHIVE_SHA256",
			"RUN_LABEL", "WORKFLOW_RUNS", "STEPS", "STEP_SLEEP_SECONDS", "WORKFLOW_TIMEOUT_SECONDS",
		} {
			t.Setenv(prefix+name, "")
		}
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
	if !reflect.DeepEqual(input.Args, exampleruntime.Args("longrun")) {
		t.Fatalf("args = %q", input.Args)
	}
	want := map[string]string{
		"SDK_EXAMPLE_RUN_LABEL":                "PostGrip",
		"SDK_EXAMPLE_WORKFLOW_RUNS":            "5",
		"SDK_EXAMPLE_STEPS":                    "5",
		"SDK_EXAMPLE_STEP_SLEEP_SECONDS":       "13",
		"SDK_EXAMPLE_WORKFLOW_TIMEOUT_SECONDS": "300",
		"SDK_EXAMPLE_RUNTIME_REF":              exampleruntime.SourceRef,
		"SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256":   exampleruntime.SourceSHA256,
	}
	if !reflect.DeepEqual(input.Env, want) {
		t.Fatalf("env = %v, want %v", input.Env, want)
	}
	all := strings.Join(append([]string{input.Image, input.Command}, input.Args...), "\n")
	for _, value := range input.Env {
		all += "\n" + value
	}
	for key, secret := range secrets {
		if strings.Contains(all, secret) {
			t.Errorf("runtime task carries %s", key)
		}
	}
}
