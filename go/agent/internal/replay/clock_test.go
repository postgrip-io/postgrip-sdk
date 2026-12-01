package replay

import (
	"testing"
	"time"

	"github.com/postgrip-io/postgrip-agent-sdks/go/protocol"
)

func at(value string) time.Time {
	t, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		panic(err)
	}
	return t
}

func assertClock(t *testing.T, r *Replay, want string) {
	t.Helper()
	if got := r.Now().Format(time.RFC3339Nano); got != want {
		t.Fatalf("clock = %s, want %s", got, want)
	}
}

func clockHistory() []protocol.WorkflowHistoryEvent {
	return []protocol.WorkflowHistoryEvent{
		{Type: EventWorkflowExecutionStarted, CreatedAt: at("2026-03-01T10:00:00.000999999+02:00")},
		{Type: EventActivityTaskScheduled, TaskID: "act-1", Attributes: map[string]any{"activity_type": "A"}, CreatedAt: at("2026-03-01T08:00:01Z")},
		{Type: "ActivityTaskCompleted", TaskID: "act-1", CreatedAt: at("2026-03-01T08:00:05Z")},
		{Type: EventWorkflowSignaled, Attributes: map[string]any{"name": "s"}, CreatedAt: at("2026-03-01T08:00:06Z")},
		{Type: EventTimerStarted, TaskID: "tmr-1", Attributes: map[string]any{"duration_ms": float64(1000)}, CreatedAt: at("2026-03-01T08:00:02Z")},
		{Type: EventWorkflowUpdateAccepted, TaskID: "update-1", Attributes: map[string]any{"update_name": "u"}, CreatedAt: at("2026-03-01T08:00:02.5Z")},
		{Type: EventWorkflowUpdateCompleted, TaskID: "update-1", Attributes: map[string]any{"update_name": "u"}, CreatedAt: at("2026-03-01T08:00:02.6Z")},
		{Type: EventTimerFired, TaskID: "tmr-1", CreatedAt: at("2026-03-01T08:00:03Z")},
		{Type: EventWorkflowCancellationRequest, CreatedAt: at("2026-03-01T08:00:09Z")},
	}
}

// The clock starts at the start event in UTC milliseconds and moves only to
// consumed commands, applied update boundaries, resolved timer fires and the
// observed cancellation request.
func TestClockFollowsConsumedHistory(t *testing.T) {
	t.Parallel()
	r := newBody(clockHistory())
	r.StartClockAt(at("2020-01-01T00:00:00Z")) // ignored: history has a start event
	assertClock(t, r, "2026-03-01T08:00:00Z")
	if _, err := r.NextActivity("A"); err != nil {
		t.Fatal(err)
	}
	// Activity completion and signal events do not move the clock.
	assertClock(t, r, "2026-03-01T08:00:01Z")
	started, err := r.NextTimer(1000)
	if err != nil {
		t.Fatal(err)
	}
	assertClock(t, r, "2026-03-01T08:00:02Z")
	firedIndex, fired := r.TimerFired(started)
	if !fired {
		t.Fatal("timer not fired")
	}
	update, ok := r.NextUpdateBefore(firedIndex)
	if !ok || update.TaskID != "update-1" || !r.ConsumeUpdate("update-1") {
		t.Fatalf("update before fire = %#v, ok=%v", update, ok)
	}
	assertClock(t, r, "2026-03-01T08:00:02.5Z")
	r.ObserveTimerFired(firedIndex)
	assertClock(t, r, "2026-03-01T08:00:03Z")
	if r.CheckCancellation() == nil {
		t.Fatal("cancellation not observed")
	}
	assertClock(t, r, "2026-03-01T08:00:09Z")
}

func TestClockNeverMovesBackwards(t *testing.T) {
	t.Parallel()
	r := newBody([]protocol.WorkflowHistoryEvent{
		{Type: EventWorkflowExecutionStarted, CreatedAt: at("2026-03-01T08:00:10Z")},
		{Type: EventTimerStarted, TaskID: "tmr-1", Attributes: map[string]any{"duration_ms": float64(1)}, CreatedAt: at("2026-03-01T08:00:05Z")},
	})
	if _, err := r.NextTimer(1); err != nil {
		t.Fatal(err)
	}
	assertClock(t, r, "2026-03-01T08:00:10Z")
}

func TestClockFallsBackToWorkflowTaskCreation(t *testing.T) {
	t.Parallel()
	r := newBody(nil)
	r.StartClockAt(at("2026-03-01T10:00:00.123456+02:00"))
	assertClock(t, r, "2026-03-01T08:00:00.123Z")
	r.StartClockAt(at("2027-01-01T00:00:00Z")) // the start is fixed once set
	assertClock(t, r, "2026-03-01T08:00:00.123Z")
}

// Equal histories yield equal values on independent replays.
func TestClockIsEqualAcrossReplays(t *testing.T) {
	t.Parallel()
	read := func() []time.Time {
		r := newBody(clockHistory())
		values := []time.Time{r.Now()}
		_, _ = r.NextActivity("A")
		values = append(values, r.Now())
		_, _ = r.NextTimer(1000)
		return append(values, r.Now())
	}
	first, second := read(), read()
	for i := range first {
		if !first[i].Equal(second[i]) {
			t.Fatalf("replay %d clock = %v, first replay %v", i, second[i], first[i])
		}
	}
}
