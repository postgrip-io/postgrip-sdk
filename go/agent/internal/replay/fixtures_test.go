package replay

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"testing"
	"time"

	"github.com/postgrip-io/postgrip-agent-sdks/go/protocol"
)

type replayFixture struct {
	History   []protocol.WorkflowHistoryEvent `json:"history"`
	Owners    Owners                          `json:"owners"`
	StartedAt *time.Time                      `json:"started_at"`
	Steps     []struct {
		Command      string `json:"command"`
		Name         string `json:"name"`
		DurationMS   int64  `json:"duration_ms"`
		WorkflowType string `json:"workflow_type"`
		Timer        string `json:"timer"`
		BeforeFire   string `json:"before_fire"`
		Owner        string `json:"owner"`
		Live         bool   `json:"live"`
		Expect       string `json:"expect"`
	} `json:"steps"`
}

// The shared conformance fixtures in test/fixtures/replay run unchanged in
// every SDK language.
func TestSharedReplayConformanceFixtures(t *testing.T) {
	directory := filepath.Join("..", "..", "..", "..", "test", "fixtures", "replay")
	files, err := filepath.Glob(filepath.Join(directory, "*.json"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no replay fixtures in %s: %v", directory, err)
	}
	sort.Strings(files)
	for _, file := range files {
		t.Run(filepath.Base(file), func(t *testing.T) {
			raw, err := os.ReadFile(file)
			if err != nil {
				t.Fatal(err)
			}
			var fixture replayFixture
			if err := json.Unmarshal(raw, &fixture); err != nil {
				t.Fatal(err)
			}
			r := New(fixture.History, fixture.Owners)
			if fixture.StartedAt != nil {
				r.StartClockAt(*fixture.StartedAt)
			}
			expectsViolation := false
			for index, step := range fixture.Steps {
				var event *protocol.WorkflowHistoryEvent
				restore := func() {}
				if step.Owner != "" {
					restore = r.EnterOwner(step.Owner, step.Live)
				}
				checked := false
				observed := ""
				switch step.Command {
				case "now":
					observed = "none"
					if now := r.Now(); !now.IsZero() {
						// The fixtures' clock form, shared with Python and TypeScript.
						observed = now.UTC().Format("2006-01-02T15:04:05.000Z")
					}
				case "timer_fired":
					observed = "not_fired"
					if fired, ok := r.TimerFired(&protocol.WorkflowHistoryEvent{Type: EventTimerStarted, TaskID: step.Timer}); ok {
						r.ObserveTimerFired(fired)
						observed = "fired"
					}
				case "cancellation":
					observed = "not_requested"
					if errors.Is(r.CheckCancellation(), ErrCancellationRequested) {
						observed = "requested"
					}
				case "update":
					observed = applyFixtureUpdate(t, r, index, step.Name, step.BeforeFire)
				case "activity":
					event, err = r.NextActivity(step.Name)
				case "timer":
					event, err = r.NextTimer(step.DurationMS)
				case "child":
					event, err = r.NextChild(step.WorkflowType)
				case "complete":
					err, checked = r.CheckBodyConsumed(), true
				case "handler_done":
					err, checked = r.CheckOwnerConsumed(step.Owner), true
				default:
					t.Fatalf("step %d: unknown command %q", index, step.Command)
				}
				restore()
				outcome := "new"
				if checked {
					outcome = "ok"
				}
				var det *DeterminismError
				switch {
				case observed != "":
					outcome = observed
				case errors.As(err, &det):
					outcome = "nondeterministic"
				case err != nil:
					t.Fatalf("step %d: %v", index, err)
				case event != nil:
					outcome = "replay"
				}
				if outcome != step.Expect {
					t.Fatalf("step %d (%s): outcome %q, want %q", index, step.Command, outcome, step.Expect)
				}
				expectsViolation = expectsViolation || step.Expect == "nondeterministic"
			}
			if (r.DeterminismErr() != nil) != expectsViolation {
				t.Fatalf("recorded determinism error = %v, want recorded=%v", r.DeterminismErr(), expectsViolation)
			}
		})
	}
}

// applyFixtureUpdate runs an update step: it reads the next update boundary
// the replay has reached, before the TimerFired event of the beforeFire timer
// when one is named, and consumes it when it is completed or failed. It
// returns completed, failed, pending or none.
func applyFixtureUpdate(t *testing.T, r *Replay, index int, name, beforeFire string) string {
	t.Helper()
	limit := -1
	if beforeFire != "" {
		fired, ok := r.TimerFired(&protocol.WorkflowHistoryEvent{Type: EventTimerStarted, TaskID: beforeFire})
		if !ok {
			t.Fatalf("step %d: timer %q has no TimerFired event", index, beforeFire)
		}
		limit = fired
	}
	update, ok := r.NextUpdateBefore(limit)
	if !ok {
		return "none"
	}
	if name != "" && update.Name != name {
		t.Fatalf("step %d: update %q, want %q", index, update.Name, name)
	}
	switch {
	case update.Failed:
		r.ConsumeUpdate(update.TaskID)
		return "failed"
	case update.Completed:
		r.ConsumeUpdate(update.TaskID)
		return "completed"
	}
	return "pending"
}
