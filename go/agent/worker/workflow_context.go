package worker

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/client"
	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/failure"
	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/internal/replay"
	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/workflow"
)

// workflowContext is the live workflow.Context implementation. The Worker
// creates one per workflow task and passes it to the registered workflow.Func.
type workflowContext struct {
	context.Context

	logger *slog.Logger

	conn         *client.Connection
	agentID      string
	namespace    string
	queue        string
	taskID       string
	workflowID   string
	workflowType string

	// replay drives deterministic re-execution against durable history and
	// is REQUIRED. runWorkflow always builds one before constructing the
	// context. Sleep / ExecuteActivity / ExecuteChildWorkflow do not fall
	// back to in-process polling when it is nil — they would unconditionally
	// suspend, which is a bug at the Worker layer rather than a supported
	// "one-shot" mode. Workflow bodies must run in a single goroutine;
	// signalChannels / queryHandlers / updateHandlers are not synchronized.
	replay *replay.Replay
	// replayOnly is set while rebuilding workflow state for a query or update
	// task. Durable commands may consume recorded results, but history
	// exhaustion must stop replay without scheduling new work.
	replayOnly bool

	signalChannels map[string]*workflow.SignalChannel
	queryHandlers  map[string]func(args []any) (any, error)
	updateHandlers map[string]func(args []any) (any, error)
}

func newWorkflowContext(ctx context.Context, w *Worker, task *client.Task, workflowID, workflowType string, rp *replay.Replay) *workflowContext {
	// History without a start event falls back to the source workflow task's
	// creation time, never to wall time.
	rp.StartClockAt(task.CreatedAt)
	return &workflowContext{
		Context:      ctx,
		logger:       w.logger.With("workflow_id", workflowID, "workflow_type", workflowType),
		conn:         w.opts.Connection,
		agentID:      w.opts.AgentID,
		namespace:    task.Namespace,
		queue:        task.Queue,
		taskID:       task.ID,
		workflowID:   workflowID,
		workflowType: workflowType,
		replay:       rp,
	}
}

// Now returns the replay's logical time, so every replay of the same history
// observes the same values at the same points.
func (w *workflowContext) Now() time.Time { return w.replay.Now() }

func (w *workflowContext) Logger() *slog.Logger { return w.logger }

// checkReplayCancellation translates the replay package's cancellation
// sentinel into the SDK's public failure.Cancelled. Returns nil when the
// replay reports no cancellation.
func (w *workflowContext) checkReplayCancellation() error {
	if err := w.replay.CheckCancellation(); err != nil {
		if w.replayOnly {
			return workflow.NewSuspended("workflow cancellation state reached")
		}
		return &failure.Cancelled{Message: "workflow cancellation requested"}
	}
	return nil
}

// translateReplayError converts replay sentinels (DeterminismError) into
// the SDK's public failure types so workflow bodies and operators see
// consistent errors regardless of where the failure originated.
func translateReplayError(err error) error {
	if err == nil {
		return nil
	}
	var det *replay.DeterminismError
	if errors.As(err, &det) {
		return failure.NewNonRetryable(det.Message, "WorkflowDeterminismViolation")
	}
	return err
}

// isWorkflowSuspended reports whether err is the workflow-suspension
// sentinel. Used by runWorkflow to decide whether to block-and-redeliver
// vs. fail.
func isWorkflowSuspended(err error) bool {
	return workflow.IsSuspended(err)
}

// applyDurableUpdates advances completed updates only when their accepted
// event is the next item before a durable command. When deferBoundary is
// true, an update whose handler is not registered yet (or which is still in
// flight) is left for the workflow body to reach its registration point.
func (w *workflowContext) applyDurableUpdates(deferBoundary bool) error {
	return w.applyDurableUpdatesBefore(deferBoundary, -1)
}

// applyDurableUpdatesBefore is applyDurableUpdates limited to boundaries
// recorded before history index limit; a negative limit adds no bound.
func (w *workflowContext) applyDurableUpdatesBefore(deferBoundary bool, limit int) error {
	// A handler's own commands never apply later boundaries: that would run a
	// later update inside an earlier one and reverse their order.
	if w.replay == nil || w.replay.HandlerActive() {
		return nil
	}
	for {
		update, ok := w.replay.NextUpdateBefore(limit)
		if !ok {
			return nil
		}
		handler := w.updateHandlers[update.Name]
		if update.Failed {
			if !w.replay.ConsumeUpdate(update.TaskID) {
				return failure.NewNonRetryable("workflow update replay cursor changed", "WorkflowDeterminismViolation")
			}
			continue
		}
		// A pending update suspends until it finishes, whether or not its
		// handler is registered yet: its update task may still fail without
		// running a handler, and then replay consumes it without one.
		if !update.Completed {
			if deferBoundary {
				return nil
			}
			return workflow.NewSuspended("workflow replay reached pending update %s", update.Name)
		}
		if handler == nil {
			if deferBoundary {
				return nil
			}
			return failure.NewNonRetryable(
				fmt.Sprintf("update %q was accepted before its handler was registered during replay", update.Name),
				"WorkflowDeterminismViolation",
				update.Name,
			)
		}
		if !w.replay.ConsumeUpdate(update.TaskID) {
			return failure.NewNonRetryable("workflow update replay cursor changed", "WorkflowDeterminismViolation")
		}

		previousTaskID := w.taskID
		if update.TaskID != "" {
			w.taskID = update.TaskID
		}
		// The replayed handler consumes only the command events it owns.
		restore := w.replay.EnterOwner(update.TaskID, false)
		_, err := handler(update.Args)
		restore()
		w.taskID = previousTaskID
		// Control-flow and infrastructure errors propagate unchanged; only a
		// handler that returned or raised an application error is checked for
		// recorded commands it left unconsumed.
		if err != nil && w.isReplayControlError(err) {
			return err
		}
		if leftover := w.replay.CheckOwnerConsumed(update.TaskID); leftover != nil {
			return translateReplayError(leftover)
		}
		if err != nil {
			return fmt.Errorf("postgrip-agent: replay update handler %q: %w", update.Name, err)
		}
	}
}

// isReplayControlError reports errors that must fail or redeliver the task
// unchanged rather than count as a handler's application outcome: suspension,
// a recorded determinism error, cancellation and the SDK's own transport and
// adapter errors.
func (w *workflowContext) isReplayControlError(err error) bool {
	var sdkErr *failure.SDKError
	var cancelled *failure.Cancelled
	return workflow.IsSuspended(err) || w.replay.DeterminismErr() != nil ||
		errors.As(err, &sdkErr) || errors.As(err, &cancelled) ||
		errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)
}

func (w *workflowContext) beforeDurableCommand() error {
	if err := w.checkReplayCancellation(); err != nil {
		return err
	}
	return w.applyDurableUpdates(false)
}

func (w *workflowContext) afterDurableCommand(commandErr error) error {
	if err := w.applyDurableUpdates(true); err != nil {
		return err
	}
	return commandErr
}

func (w *workflowContext) Sleep(d time.Duration) error {
	if d <= 0 {
		return nil
	}
	durationMs := d.Milliseconds()

	if w.replay != nil {
		if err := w.beforeDurableCommand(); err != nil {
			return err
		}
		started, err := w.replay.NextTimer(durationMs)
		if err != nil {
			return translateReplayError(err)
		}
		if started != nil {
			if firedIndex, fired := w.replay.TimerFired(started); fired {
				// Updates recorded before the fire apply at their own time,
				// whether or not the timer had fired when an earlier replay ran.
				if err := w.applyDurableUpdatesBefore(true, firedIndex); err != nil {
					return err
				}
				// A pending update recorded before the fire stops replay at
				// its boundary, as before a command, so its live handler runs
				// at the time its completed replay will observe.
				if update, ok := w.replay.NextUpdateBefore(firedIndex); ok && !update.Completed && !update.Failed && w.updateHandlers[update.Name] != nil {
					return workflow.NewSuspended("workflow replay reached pending update %s", update.Name)
				}
				w.replay.ObserveTimerFired(firedIndex)
				return w.afterDurableCommand(nil)
			}
			return w.afterDurableCommand(workflow.NewSuspended("waiting for timer (duration=%dms)", durationMs))
		}
	}
	if w.replayOnly {
		return workflow.NewSuspended("query/update replay reached an unrecorded timer")
	}

	var idBytes [8]byte
	if _, err := rand.Read(idBytes[:]); err != nil {
		return fmt.Errorf("postgrip-agent: generate timerId: %w", err)
	}
	if _, err := w.conn.EnqueueTask(w.Context, client.EnqueueTaskRequest{
		Namespace: w.namespace,
		Queue:     w.queue,
		Type:      client.TaskTypeTimer,
		Payload: marshalJSON(map[string]any{
			"workflowId":     w.workflowID,
			"workflowTaskId": w.taskID,
			"timerId":        hex.EncodeToString(idBytes[:]),
			"durationMs":     durationMs,
			// Scheduling runs once, so the deadline is wall time, not logical
			// time, which could already be in the past.
			"fireAt": time.Now().UTC().Add(d).Format(time.RFC3339Nano),
		}),
	}); err != nil {
		return fmt.Errorf("postgrip-agent: schedule timer: %w", err)
	}
	return workflow.NewSuspended("scheduled timer (duration=%dms)", durationMs)
}

func (w *workflowContext) ExecuteActivity(activityType string, args []any, target any, opts *workflow.ActivityOptions) error {
	if w.replay != nil {
		if err := w.beforeDurableCommand(); err != nil {
			return err
		}
		scheduled, err := w.replay.NextActivity(activityType)
		if err != nil {
			return translateReplayError(err)
		}
		if scheduled != nil {
			return w.afterDurableCommand(w.resolveScheduledActivity(activityType, args, target, opts, scheduled))
		}
	}
	if w.replayOnly {
		return workflow.NewSuspended("query/update replay reached an unrecorded activity %s", activityType)
	}

	taskQueue := w.queue
	leaseTimeout := 0
	var retry *client.RetryPolicy
	if opts != nil {
		if opts.TaskQueue != "" {
			taskQueue = opts.TaskQueue
		}
		leaseTimeout = opts.LeaseTimeoutSeconds
		if opts.StartToCloseMs > 0 {
			leaseTimeout = opts.StartToCloseMs / 1000
			if opts.StartToCloseMs%1000 != 0 {
				leaseTimeout++
			}
		}
		retry = opts.Retry
	}
	payload := map[string]any{
		"activityType":   activityType,
		"args":           args,
		"workflowId":     w.workflowID,
		"workflowTaskId": w.taskID,
	}
	if retry != nil {
		payload["retry"] = retry
	}
	if _, err := w.conn.EnqueueTask(w.Context, client.EnqueueTaskRequest{
		Namespace:           w.namespace,
		Queue:               taskQueue,
		Type:                client.TaskTypePrefixActivity + activityType,
		Payload:             marshalJSON(payload),
		LeaseTimeoutSeconds: leaseTimeout,
	}); err != nil {
		return fmt.Errorf("postgrip-agent: schedule activity %s: %w", activityType, err)
	}
	return workflow.NewSuspended("scheduled activity %s", activityType)
}

// resolveScheduledActivity fetches the persisted activity task that the
// workflow's history says was scheduled here and translates its current
// state into the workflow's view: success → decode result; failure → either
// retry (if the runtime queued a retry attempt) or surface the failure;
// cancellation → Cancelled; still running → suspend until the next
// workflow lease.
func (w *workflowContext) resolveScheduledActivity(activityType string, args []any, target any, opts *workflow.ActivityOptions, scheduled *client.WorkflowHistoryEvent) error {
	if scheduled.TaskID == "" {
		return workflow.NewSuspended("waiting for activity %s (no task id recorded)", activityType)
	}
	task, err := w.conn.GetTask(w.Context, scheduled.TaskID)
	if err != nil {
		return err
	}
	switch task.State {
	case client.TaskStateSucceeded:
		if task.Result == nil {
			return nil
		}
		if task.Result.Failure != nil {
			return failure.FromInfo(task.Result.Failure)
		}
		return decodeResultValue(task.Result, target)
	case client.TaskStateFailed:
		if w.replay.IsActivityCanceled(scheduled) {
			return &failure.Cancelled{Message: "activity " + activityType + " cancelled"}
		}
		if w.replay.HasActivityRetryScheduled(scheduled) {
			// Runtime requested a retry — recurse so the next NextActivity
			// cursor entry resolves the retry attempt.
			return w.ExecuteActivity(activityType, args, target, opts)
		}
		if task.Result != nil && task.Result.Failure != nil {
			return failure.FromInfo(task.Result.Failure)
		}
		return &failure.TaskFailed{TaskID: task.ID, Reason: task.Error}
	default:
		return workflow.NewSuspended("waiting for activity %s", activityType)
	}
}

func (w *workflowContext) ExecuteChildWorkflow(workflowType string, args []any, target any, opts *workflow.ChildWorkflowOptions) error {
	if w.replay != nil {
		if err := w.beforeDurableCommand(); err != nil {
			return err
		}
		started, err := w.replay.NextChild(workflowType)
		if err != nil {
			return translateReplayError(err)
		}
		if started != nil {
			return w.afterDurableCommand(w.resolveChildWorkflow(workflowType, target, started))
		}
	}
	if w.replayOnly {
		return workflow.NewSuspended("query/update replay reached an unrecorded child workflow %s", workflowType)
	}

	taskQueue := w.queue
	workflowID := ""
	leaseTimeout := 0
	runTimeoutMs := 0
	var retry *client.RetryPolicy
	reusePolicy := workflow.IDReusePolicy("")
	if opts != nil {
		if opts.TaskQueue != "" {
			taskQueue = opts.TaskQueue
		}
		workflowID = opts.WorkflowID
		leaseTimeout = opts.LeaseTimeoutSeconds
		runTimeoutMs = opts.WorkflowRunTimeoutMs
		retry = opts.Retry
		reusePolicy = opts.WorkflowIDReusePolicy
	}
	payload := map[string]any{
		"workflowType":          workflowType,
		"args":                  args,
		"parentWorkflowId":      w.workflowID,
		"parentWorkflowTaskId":  w.taskID,
		"workflowId":            workflowID,
		"taskQueue":             taskQueue,
		"runTimeoutMs":          runTimeoutMs,
		"workflowIdReusePolicy": string(reusePolicy),
	}
	if retry != nil {
		payload["retry"] = retry
	}
	if _, err := w.conn.EnqueueTask(w.Context, client.EnqueueTaskRequest{
		Namespace:           w.namespace,
		Queue:               taskQueue,
		Type:                client.TaskTypePrefixWorkflow + workflowType,
		Payload:             marshalJSON(payload),
		LeaseTimeoutSeconds: leaseTimeout,
	}); err != nil {
		return fmt.Errorf("postgrip-agent: schedule child workflow %s: %w", workflowType, err)
	}
	return workflow.NewSuspended("scheduled child workflow %s", workflowType)
}

func (w *workflowContext) resolveChildWorkflow(workflowType string, target any, started *client.WorkflowHistoryEvent) error {
	if started.TaskID == "" {
		return workflow.NewSuspended("waiting for child workflow %s (no task id recorded)", workflowType)
	}
	task, err := w.conn.GetTask(w.Context, started.TaskID)
	if err != nil {
		return err
	}
	switch task.State {
	case client.TaskStateSucceeded:
		if task.Result == nil {
			return nil
		}
		if task.Result.Failure != nil {
			return failure.FromInfo(task.Result.Failure)
		}
		return decodeResultValue(task.Result, target)
	case client.TaskStateFailed:
		if task.Result != nil && task.Result.Failure != nil {
			return failure.FromInfo(task.Result.Failure)
		}
		return &failure.TaskFailed{TaskID: task.ID, Reason: task.Error}
	default:
		return workflow.NewSuspended("waiting for child workflow %s", workflowType)
	}
}

func (w *workflowContext) GetSignalChannel(name string) *workflow.SignalChannel {
	if w.signalChannels == nil {
		w.signalChannels = map[string]*workflow.SignalChannel{}
	}
	if ch, ok := w.signalChannels[name]; ok {
		return ch
	}
	persisted := w.persistedSignals(name)
	ch := workflow.NewSignalChannel(name, persisted)
	w.signalChannels[name] = ch
	return ch
}

// persistedSignals returns the durable signal stream for this signal name
// (in arrival order).
func (w *workflowContext) persistedSignals(name string) [][]any {
	if w.replay == nil {
		return nil
	}
	return w.replay.SignalsByName(name)
}

func (w *workflowContext) SetQueryHandler(name string, handler func(args []any) (any, error)) error {
	if w.queryHandlers == nil {
		w.queryHandlers = map[string]func(args []any) (any, error){}
	}
	if _, exists := w.queryHandlers[name]; exists {
		return fmt.Errorf("postgrip-agent: query handler %q already registered", name)
	}
	w.queryHandlers[name] = handler
	return nil
}

func (w *workflowContext) SetUpdateHandler(name string, handler func(args []any) (any, error)) error {
	if w.updateHandlers == nil {
		w.updateHandlers = map[string]func(args []any) (any, error){}
	}
	if _, exists := w.updateHandlers[name]; exists {
		return fmt.Errorf("postgrip-agent: update handler %q already registered", name)
	}
	w.updateHandlers[name] = handler
	return w.applyDurableUpdates(true)
}

func (w *workflowContext) Milestone(name string, opts workflow.MilestoneOptions) error {
	if w.replayOnly {
		return nil
	}
	details := map[string]any{}
	for k, v := range opts.Details {
		details[k] = v
	}
	if opts.Index > 0 {
		details["index"] = opts.Index
	}
	if opts.Total > 0 {
		details["total"] = opts.Total
	}
	return w.conn.EmitTaskEvent(w.Context, w.taskID, w.agentID, client.TaskEventInput{
		Kind:    client.TaskEventKindMilestone,
		Stage:   name,
		Message: name,
		Details: details,
	})
}

func (w *workflowContext) ContinueAsNew(opts workflow.ContinueAsNewOptions) error {
	if w.replayOnly {
		return workflow.NewSuspended("query/update replay reached continue-as-new")
	}
	if opts.WorkflowType == "" {
		opts.WorkflowType = w.workflowType
	}
	if opts.TaskQueue == "" {
		opts.TaskQueue = w.queue
	}
	return &workflow.ContinueAsNewSentinel{Options: opts}
}

// Compile-time assertion that workflowContext implements workflow.Context.
var _ workflow.Context = (*workflowContext)(nil)
