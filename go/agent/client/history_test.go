package client

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
)

// endlessHistoryServer serves a cursor chain that never ends: every page has
// eventsPerPage events and a fresh next cursor.
func endlessHistoryServer(t *testing.T, eventsPerPage int, requests *atomic.Int64) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		page := requests.Add(1)
		items := make([]string, eventsPerPage)
		for i := range items {
			items[i] = fmt.Sprintf(`{"id":"event-%d-%d","workflow_id":"wf","task_id":"task-1","type":"Progress","created_at":"2026-01-01T00:00:00Z"}`, page, i)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"items":[%s],"nextCursor":"cursor-%d"}`, strings.Join(items, ","), page)
	}))
	t.Cleanup(server.Close)
	return server
}

func historyLimitConnection(t *testing.T, server *httptest.Server, limits HistoryLimits) *Connection {
	t.Helper()
	conn, err := NewConnection(ConnectionOptions{Address: server.URL, InsecureDevelopment: true, HistoryLimits: limits})
	if err != nil {
		t.Fatalf("NewConnection: %v", err)
	}
	return conn
}

func TestHistoryWalksStopAtPageLimit(t *testing.T) {
	t.Parallel()
	var requests atomic.Int64
	conn := historyLimitConnection(t, endlessHistoryServer(t, 0, &requests), HistoryLimits{MaxPages: 4})
	_, err := conn.GetWorkflowHistory(context.Background(), "wf")
	var limitErr *HistoryLimitError
	if !errors.As(err, &limitErr) || limitErr.Limit != HistoryLimitPages || limitErr.Maximum != 4 {
		t.Fatalf("GetWorkflowHistory error = %v, want pages HistoryLimitError", err)
	}
	if !errors.Is(err, ErrHistoryLimitExceeded) {
		t.Fatalf("errors.Is(%v, ErrHistoryLimitExceeded) = false", err)
	}
	if requests.Load() != 4 {
		t.Fatalf("requests = %d, want 4", requests.Load())
	}
}

func TestHistoryWalksStopAtEventLimitBeforeVisitingThePage(t *testing.T) {
	t.Parallel()
	var requests atomic.Int64
	conn := historyLimitConnection(t, endlessHistoryServer(t, 3, &requests), HistoryLimits{MaxEvents: 7})
	visited := 0
	err := conn.WalkTaskEvents(context.Background(), "task-1", func(TaskEvent) error { visited++; return nil })
	var limitErr *HistoryLimitError
	if !errors.As(err, &limitErr) || limitErr.Limit != HistoryLimitEvents || limitErr.Maximum != 7 {
		t.Fatalf("WalkTaskEvents error = %v, want events HistoryLimitError", err)
	}
	if visited != 6 || requests.Load() != 3 {
		t.Fatalf("visited = %d, requests = %d, want 6/3", visited, requests.Load())
	}
	if _, err := conn.GetTaskEvents(context.Background(), "task-1"); !errors.Is(err, ErrHistoryLimitExceeded) {
		t.Fatalf("GetTaskEvents error = %v, want ErrHistoryLimitExceeded", err)
	}
}

func TestHistoryWalksAcceptChainsExactlyAtTheLimits(t *testing.T) {
	t.Parallel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		page, _ := strconv.Atoi(strings.TrimPrefix(r.URL.Query().Get("cursor"), "cursor-"))
		next := ""
		if page < 1 {
			next = `,"nextCursor":"cursor-1"`
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"items":[{"id":"event-%d-a","workflow_id":"wf","type":"Started","created_at":"2026-01-01T00:00:00Z"},{"id":"event-%d-b","workflow_id":"wf","type":"Started","created_at":"2026-01-01T00:00:00Z"}]%s}`, page, page, next)
	}))
	defer server.Close()
	conn := historyLimitConnection(t, server, HistoryLimits{MaxEvents: 4, MaxPages: 2})
	history, err := conn.GetWorkflowHistory(context.Background(), "wf")
	if err != nil || len(history) != 4 {
		t.Fatalf("GetWorkflowHistory = %d events, %v; want 4 events", len(history), err)
	}
}

func TestHistoryWalkStillRejectsARepeatedCursor(t *testing.T) {
	t.Parallel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprint(w, `{"items":[],"nextCursor":"same"}`)
	}))
	defer server.Close()
	conn := historyLimitConnection(t, server, HistoryLimits{})
	_, err := conn.GetWorkflowHistory(context.Background(), "wf")
	if err == nil || !strings.Contains(err.Error(), "repeated its next cursor") {
		t.Fatalf("GetWorkflowHistory error = %v, want repeated-cursor error", err)
	}
}

func TestHistoryLimitsDefaultsAndValidation(t *testing.T) {
	t.Parallel()
	if got := (HistoryLimits{}).resolved(); got.MaxEvents != DefaultHistoryMaxEvents || got.MaxPages != DefaultHistoryMaxPages {
		t.Fatalf("resolved defaults = %+v", got)
	}
	for _, limits := range []HistoryLimits{{MaxEvents: -1}, {MaxPages: -1}} {
		if _, err := NewConnection(ConnectionOptions{Address: "https://agent.example.test", HistoryLimits: limits}); err == nil {
			t.Fatalf("NewConnection accepted negative limits %+v", limits)
		}
	}
}
