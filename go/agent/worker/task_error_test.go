package worker

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/activity"
	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/client"
	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/failure"
	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/internal/taskerror"
	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/workflow"
)

// leakyText embeds a bearer credential and a server response body, as a
// handler that wraps an HTTP failure might.
const leakyText = "upstream failed: Authorization: Bearer sk-live-123\nresponseBody={\"access_token\":\"tok-456\"}"

const sanitizedLeakyText = "upstream failed: Authorization: [REDACTED] responseBody={\"access_token\":\"[REDACTED]\"}"

// reportServer records the fail and block reports the Worker publishes.
type reportServer struct {
	mu      sync.Mutex
	reports map[string]json.RawMessage
}

func (s *reportServer) start(t *testing.T) *client.Connection {
	t.Helper()
	s.reports = map[string]json.RawMessage{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		body, _ := io.ReadAll(r.Body)
		switch {
		case strings.HasSuffix(r.URL.Path, "/fail"), strings.HasSuffix(r.URL.Path, "/block"):
			s.mu.Lock()
			s.reports[r.URL.Path] = body
			s.mu.Unlock()
			_, _ = w.Write([]byte(`{"id":"task","namespace":"default","queue":"default","type":"x","state":"failed","attempt":1,"lease_timeout_seconds":30,"created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z"}`))
		case strings.HasSuffix(r.URL.Path, "/events"), strings.HasSuffix(r.URL.Path, "/heartbeat"):
			_, _ = w.Write([]byte(`{}`))
		case r.URL.Path == "/api/v1/workflows/run-1":
			_, _ = w.Write([]byte(`{"id":"workflow-1","run_id":"run-1","namespace":"default","type":"Leaky","queue":"default","task_id":"workflow-task-1","state":"running","created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z"}`))
		case r.URL.Path == "/api/v1/tasks/workflow-task-1":
			_, _ = w.Write([]byte(`{"id":"workflow-task-1","namespace":"default","queue":"default","type":"workflow:Leaky","state":"blocked","attempt":1,"lease_timeout_seconds":30,"payload":{"workflowType":"Leaky","workflowId":"workflow-1","runId":"run-1","args":[]},"created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z"}`))
		case strings.HasSuffix(r.URL.Path, "/history"):
			_, _ = w.Write([]byte(`{"items":[]}`))
		default:
			http.Error(w, "unexpected request "+r.URL.Path, http.StatusBadRequest)
		}
	}))
	t.Cleanup(server.Close)
	conn, err := client.NewConnection(client.ConnectionOptions{Address: server.URL, InsecureDevelopment: true})
	if err != nil {
		t.Fatal(err)
	}
	conn.SeedAgentSession("agent-1", "agent-token", time.Now().Add(time.Hour))
	return conn
}

func (s *reportServer) report(t *testing.T, path string) map[string]any {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	raw, ok := s.reports[path]
	if !ok {
		t.Fatalf("no report at %s (have %v)", path, s.reports)
	}
	var report map[string]any
	if err := json.Unmarshal(raw, &report); err != nil {
		t.Fatal(err)
	}
	return report
}

func leakyWorker(t *testing.T, conn *client.Connection, err error) *Worker {
	t.Helper()
	fail := func() error { return err }
	w, newErr := New(Options{
		Connection: conn,
		AgentID:    "agent-1",
		Logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
		Activities: activity.Registry{"Leaky": func(context.Context, []any) (any, error) { return nil, fail() }},
		Workflows: workflow.Registry{"Leaky": func(ctx workflow.Context, args []any) (any, error) {
			// The workflow task itself fails; the query and update tasks replay
			// it without arguments and fail in their handler.
			if len(args) > 0 {
				return nil, fail()
			}
			handler := func([]any) (any, error) { return nil, fail() }
			if err := ctx.SetQueryHandler("q", handler); err != nil {
				return nil, err
			}
			if err := ctx.SetUpdateHandler("u", handler); err != nil {
				return nil, err
			}
			return nil, ctx.Sleep(time.Hour)
		}},
	})
	if newErr != nil {
		t.Fatal(newErr)
	}
	return w
}

// Every Worker fail path publishes the sanitized reason and failure message.
func TestFailPathsPublishSanitizedErrorText(t *testing.T) {
	t.Parallel()
	queryPayload, _ := json.Marshal(client.WorkflowQueryPayload{
		WorkflowID: "workflow-1", WorkflowRunID: "run-1", WorkflowType: "Leaky", QueryName: "q", Args: json.RawMessage(`[]`),
	})
	updatePayload, _ := json.Marshal(client.WorkflowUpdatePayload{
		WorkflowID: "workflow-1", WorkflowRunID: "run-1", WorkflowType: "Leaky", UpdateName: "u", Args: json.RawMessage(`[]`),
	})
	tasks := []client.Task{
		{ID: "activity-task", Type: "activity:Leaky"},
		{ID: "workflow-task", Type: "workflow:Leaky", Payload: json.RawMessage(`{"workflowType":"Leaky","workflowId":"workflow-task","args":["fail"]}`)},
		{ID: "query-task", Type: "query:Leaky", Payload: queryPayload},
		{ID: "update-task", Type: "update:Leaky", Payload: updatePayload},
	}
	for _, tc := range []struct {
		name        string
		err         error
		wantReason  string
		wantMessage string
	}{
		{"plain error", errors.New(leakyText), sanitizedLeakyText, sanitizedLeakyText},
		{"application failure", failure.NewNonRetryable(leakyText, "Upstream"), "Upstream: " + sanitizedLeakyText, sanitizedLeakyText},
	} {
		for _, task := range tasks {
			t.Run(tc.name+"/"+task.Type, func(t *testing.T) {
				t.Parallel()
				server := &reportServer{}
				w := leakyWorker(t, server.start(t), tc.err)
				task := task
				task.Namespace, task.Queue, task.LeaseTimeoutSeconds = "default", "default", 30
				w.handleTask(context.Background(), &task)
				report := server.report(t, "/api/v1/agent/tasks/"+task.ID+"/fail")
				result, _ := report["result"].(map[string]any)
				info, _ := result["failure"].(map[string]any)
				if report["error"] != tc.wantReason || info["message"] != tc.wantMessage {
					t.Fatalf("fail report = %v, want reason %q and failure message %q", report, tc.wantReason, tc.wantMessage)
				}
			})
		}
	}
}

func TestFailPathBoundsOversizedErrorText(t *testing.T) {
	t.Parallel()
	server := &reportServer{}
	w := leakyWorker(t, server.start(t), errors.New(strings.Repeat("x", 1<<20)))
	w.handleTask(context.Background(), &client.Task{ID: "activity-task", Type: "activity:Leaky", LeaseTimeoutSeconds: 30})
	report := server.report(t, "/api/v1/agent/tasks/activity-task/fail")
	reason, _ := report["error"].(string)
	info, _ := report["result"].(map[string]any)["failure"].(map[string]any)
	message, _ := info["message"].(string)
	for _, text := range []string{reason, message} {
		if utf8.RuneCountInString(text) != taskerror.MaxRunes || !strings.HasSuffix(text, taskerror.TruncationMarker) {
			t.Fatalf("published %d code points ending %q", utf8.RuneCountInString(text), text[len(text)-20:])
		}
	}
}

// Every block path publishes its reason through blockTask.
func TestBlockPathPublishesSanitizedReason(t *testing.T) {
	t.Parallel()
	server := &reportServer{}
	w := leakyWorker(t, server.start(t), nil)
	if _, err := w.blockTask(context.Background(), "workflow-task-1", "workflow history fetch failed: "+leakyText); err != nil {
		t.Fatal(err)
	}
	report := server.report(t, "/api/v1/agent/tasks/workflow-task-1/block")
	if want := "workflow history fetch failed: " + sanitizedLeakyText; report["reason"] != want {
		t.Fatalf("block reason = %q, want %q", report["reason"], want)
	}
}
