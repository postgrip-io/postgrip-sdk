package worker

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/client"
	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/internal/replay"
	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/workflow"
)

// clockServer serves one fixed workflow history and records enqueued commands.
type clockServer struct {
	mu       sync.Mutex
	history  string
	enqueued []map[string]any
}

func (s *clockServer) handler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	switch {
	case strings.Contains(r.URL.Path, "/history"):
		_, _ = w.Write([]byte(`{"items":` + s.history + `}`))
	case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/tasks"):
		var req client.EnqueueTaskRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		var payload map[string]any
		_ = json.Unmarshal(req.Payload, &payload)
		delete(payload, "timerId") // random per scheduling
		delete(payload, "fireAt")  // a new timer's wall-clock deadline
		s.mu.Lock()
		s.enqueued = append(s.enqueued, map[string]any{"type": req.Type, "payload": payload})
		s.mu.Unlock()
		_, _ = w.Write([]byte(`{"id":"new-task","namespace":"default","queue":"default","type":"` + req.Type + `","state":"queued","attempt":0,"lease_timeout_seconds":0,"created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z"}`))
	case strings.Contains(r.URL.Path, "/block"):
		_, _ = w.Write([]byte(`{"id":"wf-task","namespace":"default","queue":"default","type":"workflow:Clock","state":"blocked","attempt":1,"lease_timeout_seconds":0,"created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z"}`))
	case strings.Contains(r.URL.Path, "/tasks/act-1"):
		_, _ = w.Write([]byte(`{"id":"act-1","namespace":"default","queue":"default","type":"activity:Prepare","state":"succeeded","attempt":1,"lease_timeout_seconds":0,"created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z","result":{"value":null}}`))
	default:
		http.Error(w, "unexpected request "+r.Method+" "+r.URL.Path, http.StatusBadRequest)
	}
}

// runClockWorkflow dispatches the workflow task once against history and
// returns the workflow's observed clock values and the commands it scheduled.
func runClockWorkflow(t *testing.T, history string, taskCreatedAt time.Time) ([]string, []map[string]any) {
	t.Helper()
	srv := &clockServer{history: history}
	server := httptest.NewServer(http.HandlerFunc(srv.handler))
	defer server.Close()
	conn, _ := client.NewConnection(client.ConnectionOptions{Address: server.URL, InsecureDevelopment: true})
	conn.SeedAgentSession("agent-1", "tok", time.Now().Add(time.Hour))
	var seen []string
	w, err := New(Options{
		Connection: conn,
		AgentID:    "agent-1",
		Workflows: workflow.Registry{"Clock": func(ctx workflow.Context, _ []any) (any, error) {
			record := func() string {
				value := ctx.Now().Format(time.RFC3339Nano)
				seen = append(seen, value)
				return value
			}
			record()
			if err := ctx.ExecuteActivity("Prepare", nil, nil, nil); err != nil {
				return nil, err
			}
			record()
			if err := ctx.Sleep(time.Hour); err != nil {
				return nil, err
			}
			// The next command depends on logical time.
			return nil, ctx.ExecuteActivity("Report", []any{record()}, nil, nil)
		}},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	_, err = w.runWorkflow(context.Background(), &client.Task{
		ID: "wf-task", Namespace: "default", Queue: "default",
		Type: client.TaskTypePrefixWorkflow + "Clock", CreatedAt: taskCreatedAt,
	})
	if err != nil && err != errWorkflowAlreadyBlocked {
		t.Fatalf("runWorkflow: %v", err)
	}
	return seen, srv.enqueued
}

const clockHistory = `[
	{"id":"e1","workflow_id":"wf-task","type":"WorkflowExecutionStarted","task_id":"wf-task","created_at":"2026-03-01T10:00:00.123456789Z"},
	{"id":"e2","workflow_id":"wf-task","type":"ActivityTaskScheduled","task_id":"act-1","attributes":{"activity_type":"Prepare"},"created_at":"2026-03-01T10:00:01.5Z"},
	{"id":"e3","workflow_id":"wf-task","type":"WorkflowSignaled","attributes":{"name":"ignored"},"created_at":"2026-03-01T10:00:30Z"},
	{"id":"e4","workflow_id":"wf-task","type":"TimerStarted","task_id":"tmr-1","attributes":{"duration_ms":3600000},"created_at":"2026-03-01T10:00:02Z"},
	{"id":"e5","workflow_id":"wf-task","type":"TimerFired","task_id":"tmr-1","created_at":"2026-03-01T11:00:02.250Z"}
]`

// The same history yields the same clock values and commands on every
// dispatch, independent of wall time.
func TestWorkflowNowIsReplayStableLogicalTime(t *testing.T) {
	t.Parallel()
	firstSeen, firstCommands := runClockWorkflow(t, clockHistory, time.Date(2026, 3, 1, 9, 0, 0, 0, time.UTC))
	time.Sleep(5 * time.Millisecond) // a later redelivery
	secondSeen, secondCommands := runClockWorkflow(t, clockHistory, time.Date(2026, 3, 1, 9, 0, 0, 0, time.UTC))

	want := []string{"2026-03-01T10:00:00.123Z", "2026-03-01T10:00:01.5Z", "2026-03-01T11:00:02.25Z"}
	if !reflect.DeepEqual(firstSeen, want) {
		t.Fatalf("clock values = %v, want %v", firstSeen, want)
	}
	if !reflect.DeepEqual(secondSeen, firstSeen) {
		t.Fatalf("redelivery clock values = %v, first run %v", secondSeen, firstSeen)
	}
	if len(firstCommands) != 1 || firstCommands[0]["type"] != "activity:Report" {
		t.Fatalf("commands = %v, want only activity:Report", firstCommands)
	}
	if !reflect.DeepEqual(secondCommands, firstCommands) {
		t.Fatalf("redelivery commands = %v, first run %v", secondCommands, firstCommands)
	}
}

// Without a WorkflowExecutionStarted event the clock starts at the workflow
// task's creation time.
func TestWorkflowNowFallsBackToWorkflowTaskCreation(t *testing.T) {
	t.Parallel()
	created := time.Date(2026, 3, 1, 9, 30, 0, 987654321, time.FixedZone("x", 3600))
	seen, _ := runClockWorkflow(t, `[]`, created)
	if len(seen) != 1 || seen[0] != "2026-03-01T08:30:00.987Z" {
		t.Fatalf("clock values = %v, want the task creation time in UTC milliseconds", seen)
	}
}

// A completed update recorded between TimerStarted and TimerFired observes
// the same clock value whether or not the fire was recorded when it replayed.
func TestUpdateBeforeTimerFireObservesSameClock(t *testing.T) {
	t.Parallel()
	base := []client.WorkflowHistoryEvent{
		{Type: replay.EventWorkflowExecutionStarted, CreatedAt: time.Date(2026, 3, 1, 8, 0, 0, 0, time.UTC)},
		{Type: replay.EventTimerStarted, TaskID: "tmr-1", Attributes: map[string]any{"duration_ms": float64(60000)}, CreatedAt: time.Date(2026, 3, 1, 8, 0, 1, 0, time.UTC)},
		{Type: replay.EventWorkflowUpdateAccepted, TaskID: "update-1", Attributes: map[string]any{"update_name": "stamp"}, CreatedAt: time.Date(2026, 3, 1, 8, 0, 20, 0, time.UTC)},
		{Type: replay.EventWorkflowUpdateCompleted, TaskID: "update-1", Attributes: map[string]any{"update_name": "stamp"}, CreatedAt: time.Date(2026, 3, 1, 8, 0, 21, 0, time.UTC)},
	}
	fired := append(append([]client.WorkflowHistoryEvent{}, base...),
		client.WorkflowHistoryEvent{Type: replay.EventTimerFired, TaskID: "tmr-1", CreatedAt: time.Date(2026, 3, 1, 8, 1, 1, 0, time.UTC)})
	observe := func(history []client.WorkflowHistoryEvent) (time.Time, time.Time) {
		wfctx := newReplayCtx(t, history)
		var stamped time.Time
		if err := wfctx.SetUpdateHandler("stamp", func([]any) (any, error) {
			stamped = wfctx.Now()
			return nil, nil
		}); err != nil {
			t.Fatalf("SetUpdateHandler: %v", err)
		}
		_ = wfctx.Sleep(time.Minute)
		return stamped, wfctx.Now()
	}
	pendingStamp, pendingNow := observe(base)
	firedStamp, firedNow := observe(fired)
	want := time.Date(2026, 3, 1, 8, 0, 20, 0, time.UTC)
	if !pendingStamp.Equal(want) || !firedStamp.Equal(want) {
		t.Fatalf("update clock = %v pending, %v fired; want %v both", pendingStamp, firedStamp, want)
	}
	if !pendingNow.Equal(want) || !firedNow.Equal(time.Date(2026, 3, 1, 8, 1, 1, 0, time.UTC)) {
		t.Fatalf("body clock after sleep = %v pending, %v fired", pendingNow, firedNow)
	}
}
