package worker

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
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

// A resend outside the key's idempotency scope meets the server's
// workflow-ID reuse check instead. The derived successor ID names only this
// task's successor, so the worker adopts that run; an explicit ID, or a run
// that does not match the successor, is never adopted.
func TestContinueAsNewAdoptsDerivedSuccessorOnConflict(t *testing.T) {
	digest := sha256.Sum256([]byte("current-task"))
	derivedID := "continue-" + hex.EncodeToString(digest[:])
	for _, scenario := range []struct {
		name         string
		explicitID   string
		conflictCode string
		existingType string
		wantAdopted  bool
	}{
		{name: "derived ID", conflictCode: "CONFLICT", existingType: "Current", wantAdopted: true},
		{name: "derived ID of another type", conflictCode: "CONFLICT", existingType: "Other"},
		{name: "idempotency conflict", conflictCode: "IDEMPOTENCY_CONFLICT", existingType: "Current"},
		{name: "explicit ID", explicitID: "explicit-next", conflictCode: "CONFLICT", existingType: "Current"},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			var completions []client.CompleteTaskRequest
			var lookups []string
			server := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
				rw.Header().Set("Content-Type", "application/json")
				switch {
				case strings.HasSuffix(r.URL.Path, "/history"):
					_, _ = io.WriteString(rw, `{"items":[]}`)
				case strings.HasSuffix(r.URL.Path, "/events"):
					_, _ = io.WriteString(rw, `{}`)
				case r.Method == "POST" && r.URL.Path == "/api/v1/tasks":
					rw.WriteHeader(http.StatusConflict)
					_, _ = io.WriteString(rw, `{"code":"`+scenario.conflictCode+`","message":"conflict"}`)
				case r.Method == "GET" && strings.HasPrefix(r.URL.Path, "/api/v1/workflows/"):
					id := strings.TrimPrefix(r.URL.Path, "/api/v1/workflows/")
					lookups = append(lookups, id)
					_, _ = io.WriteString(rw, `{"id":"`+id+`","run_id":"run-1","namespace":"ns","type":"`+scenario.existingType+`","queue":"queue","task_id":"first-successor-task","state":"running","created_at":"2026-12-01T00:00:00Z","updated_at":"2026-12-01T00:00:00Z"}`)
				case strings.HasSuffix(r.URL.Path, "/complete"):
					var req client.CompleteTaskRequest
					if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
						t.Error(err)
					}
					completions = append(completions, req)
					_, _ = io.WriteString(rw, `{"id":"current-task","state":"succeeded"}`)
				default:
					t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
					rw.WriteHeader(http.StatusBadRequest)
				}
			}))
			defer server.Close()
			conn, err := client.NewConnection(client.ConnectionOptions{Address: server.URL, InsecureDevelopment: true})
			if err != nil {
				t.Fatal(err)
			}
			conn.SeedAgentSession("agent-2", "fixture-token", time.Now().Add(time.Hour))
			opts := workflow.ContinueAsNewOptions{WorkflowID: scenario.explicitID}
			worker, err := New(Options{Connection: conn, AgentID: "agent-2", Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), Workflows: workflow.Registry{
				"Current": func(ctx workflow.Context, _ []any) (any, error) { return nil, ctx.ContinueAsNew(opts) },
			}})
			if err != nil {
				t.Fatal(err)
			}
			worker.handleTask(context.Background(), &client.Task{ID: "current-task", Namespace: "ns", Queue: "queue", Type: "workflow:Current", LeaseTimeoutSeconds: 30, Payload: json.RawMessage(`{"workflowId":"old-workflow","workflowType":"Current","args":[]}`)})
			if !scenario.wantAdopted {
				if len(completions) != 0 {
					t.Fatalf("completed with %+v; want the task left for redelivery", completions)
				}
				if (scenario.explicitID != "" || scenario.conflictCode != "CONFLICT") && len(lookups) != 0 {
					t.Fatalf("looked up %v; want no adoption attempt", lookups)
				}
				return
			}
			if len(lookups) != 1 || lookups[0] != derivedID {
				t.Fatalf("lookups = %v, want [%s]", lookups, derivedID)
			}
			if len(completions) != 1 {
				t.Fatalf("completion count = %d, want 1", len(completions))
			}
			can := completions[0].Result.ContinueAsNew
			if can == nil || can.TaskID != "first-successor-task" || can.WorkflowID != derivedID {
				t.Fatalf("continuation = %+v", can)
			}
		})
	}
}
