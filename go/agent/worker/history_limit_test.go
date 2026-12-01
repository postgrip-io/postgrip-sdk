package worker

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/client"
	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/workflow"
)

// A history that never ends must stop at the connection's page bound and fail
// the run with the documented non-retryable failure instead of blocking it.
func TestWorkflowHistoryLimitFailsRunNonRetryably(t *testing.T) {
	var historyRequests, blocks int
	var failed client.FailTaskRequest
	server := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		rw.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/history"):
			historyRequests++
			_, _ = fmt.Fprintf(rw, `{"items":[],"nextCursor":"cursor-%d"}`, historyRequests)
		case strings.HasSuffix(r.URL.Path, "/events"):
			_, _ = io.WriteString(rw, `{}`)
		case strings.HasSuffix(r.URL.Path, "/block"):
			blocks++
			_, _ = io.WriteString(rw, `{"id":"workflow-task","state":"blocked"}`)
		case strings.HasSuffix(r.URL.Path, "/fail"):
			if err := json.NewDecoder(r.Body).Decode(&failed); err != nil {
				t.Error(err)
			}
			_, _ = io.WriteString(rw, `{"id":"workflow-task","state":"failed"}`)
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			rw.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()
	conn, err := client.NewConnection(client.ConnectionOptions{
		Address:             server.URL,
		InsecureDevelopment: true,
		HistoryLimits:       client.HistoryLimits{MaxPages: 3},
	})
	if err != nil {
		t.Fatal(err)
	}
	conn.SeedAgentSession("agent-1", "fixture-token", time.Now().Add(time.Hour))
	ran := false
	worker, err := New(Options{Connection: conn, AgentID: "agent-1", Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), Workflows: workflow.Registry{
		"Endless": func(workflow.Context, []any) (any, error) { ran = true; return nil, nil },
	}})
	if err != nil {
		t.Fatal(err)
	}
	worker.handleTask(context.Background(), &client.Task{ID: "workflow-task", Namespace: "ns", Queue: "queue", Type: "workflow:Endless", LeaseTimeoutSeconds: 30, Payload: json.RawMessage(`{"workflowId":"wf","workflowType":"Endless","args":[]}`)})

	if historyRequests != 3 {
		t.Fatalf("history requests = %d, want 3 (MaxPages)", historyRequests)
	}
	if ran || blocks != 0 {
		t.Fatalf("ran = %v, blocks = %d; want the run failed before the body", ran, blocks)
	}
	info := failed.Result
	if info == nil || info.Failure == nil || info.Failure.Type != "WorkflowHistoryLimitExceeded" || !info.Failure.NonRetryable {
		t.Fatalf("fail request = %+v, want non-retryable WorkflowHistoryLimitExceeded", failed)
	}
	if !strings.Contains(failed.Error, "limit of 3 pages") {
		t.Fatalf("fail reason = %q", failed.Error)
	}
}
