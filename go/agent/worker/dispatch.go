package worker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/activity"
	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/client"
	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/failure"
	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/internal/replay"
	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/workflow"
)

func (w *Worker) runActivity(ctx context.Context, task *client.Task) (*client.TaskResult, error) {
	activityType := strings.TrimPrefix(task.Type, client.TaskTypePrefixActivity)
	fn, ok := w.opts.Activities[activityType]
	if !ok {
		return nil, failure.NewNonRetryable(
			fmt.Sprintf("activity %q is not registered", activityType),
			"ActivityNotRegistered",
			activityType,
		)
	}
	args, err := decodeActivityArgs(task.Payload)
	if err != nil {
		return nil, failure.NewNonRetryable(
			fmt.Sprintf("decode activity args: %v", err),
			"BadActivityPayload",
		)
	}
	runtime := &activity.Runtime{
		Info: activity.Info{
			TaskID:    task.ID,
			AgentID:   w.opts.AgentID,
			Namespace: task.Namespace,
			Queue:     task.Queue,
			Type:      activityType,
			Attempt:   task.Attempt,
			Args:      args,
		},
		Emitter: func(ctx context.Context, ev activity.EventInput) error {
			err := w.opts.Connection.EmitTaskEvent(ctx, task.ID, w.opts.AgentID, ev)
			if ev.Kind == client.TaskEventKindHeartbeat && isTerminalTaskMutation(err) {
				// As in TypeScript and Python, activity.Heartbeat reports a
				// task PostGrip ended or cancelled as cancellation.
				return &failure.Cancelled{Message: "activity cancellation requested"}
			}
			return err
		},
	}
	activityCtx := activity.WithRuntime(ctx, runtime)
	value, err := fn(activityCtx, args)
	if err != nil {
		return &client.TaskResult{}, err
	}
	return &client.TaskResult{Value: value}, nil
}

func (w *Worker) runWorkflow(ctx context.Context, task *client.Task) (*client.TaskResult, error) {
	workflowType := strings.TrimPrefix(task.Type, client.TaskTypePrefixWorkflow)
	fn, ok := w.opts.Workflows[workflowType]
	if !ok {
		return nil, failure.NewNonRetryable(
			fmt.Sprintf("workflow %q is not registered", workflowType),
			"WorkflowNotRegistered",
			workflowType,
		)
	}
	args, workflowID, err := decodeWorkflowPayload(task)
	if err != nil {
		return nil, failure.NewNonRetryable(
			fmt.Sprintf("decode workflow payload: %v", err),
			"BadWorkflowPayload",
		)
	}
	// Pull the durable history so the replay returns persisted command
	// results to the workflow body. A failure here is a transport problem,
	// not a workflow failure: proceeding with an empty replay would let the
	// workflow re-enqueue every command it has already completed, which is
	// the duplicate-work bug we exist to prevent. Block the task with a
	// clear reason so the runtime service redelivers and we can try again.
	history, err := w.opts.Connection.GetWorkflowHistory(ctx, workflowID)
	if limitErr := historyLimitFailure(err); limitErr != nil {
		// History only grows, so redelivery cannot bring it back within the
		// bound: fail the run instead of blocking it.
		return &client.TaskResult{}, limitErr
	}
	var owners replay.Owners
	if err == nil {
		// A command owner that cannot be read is treated like a failed
		// history fetch: replay without it could misattribute commands.
		owners, err = w.readCommandOwners(ctx, history)
	}
	if err != nil {
		w.logger.Warn("workflow history fetch failed; blocking task for redelivery",
			"workflow_id", workflowID,
			"error", err,
		)
		if _, blockErr := w.opts.Connection.BlockTask(ctx, task.ID, w.opts.AgentID, "workflow history fetch failed: "+err.Error()); blockErr != nil {
			w.logger.Warn("block workflow task after history failure", "task_id", task.ID, "error", blockErr)
			return &client.TaskResult{}, blockErr
		}
		return nil, errWorkflowAlreadyBlocked
	}
	rp := replay.New(history, owners)
	wfctx := newWorkflowContext(ctx, w, task, workflowID, workflowType, rp)
	value, err := fn(wfctx, args)
	// A workflow that completes or continues as new must have replayed every
	// command it recorded; the check records a sticky determinism error.
	if err == nil || workflow.IsContinueAsNew(err) {
		_ = rp.CheckBodyConsumed()
	}
	// Nondeterminism is sticky: a violation fails the task even when workflow
	// code caught it and then returned, suspended or continued as new.
	if detErr := rp.DeterminismErr(); detErr != nil {
		return &client.TaskResult{}, translateReplayError(detErr)
	}
	if err != nil {
		// Workflow yielded on a pending command. Block the task so the
		// runtime service redelivers it after the dependency resolves;
		// returning this from runWorkflow as a regular error would mark
		// the workflow failed, which is wrong — the workflow hasn't
		// failed, it's waiting.
		if isWorkflowSuspended(err) {
			if _, blockErr := w.opts.Connection.BlockTask(ctx, task.ID, w.opts.AgentID, err.Error()); blockErr != nil {
				w.logger.Warn("block workflow task failed", "task_id", task.ID, "error", blockErr)
				return &client.TaskResult{}, blockErr
			}
			return nil, errWorkflowAlreadyBlocked
		}
		return &client.TaskResult{}, err
	}
	return &client.TaskResult{Value: value}, nil
}

func (w *Worker) runWorkflowQuery(ctx context.Context, task *client.Task) (*client.TaskResult, error) {
	var payload client.WorkflowQueryPayload
	if err := json.Unmarshal(task.Payload, &payload); err != nil || payload.WorkflowID == "" || payload.WorkflowType == "" || payload.QueryName == "" {
		return nil, failure.NewNonRetryable("invalid workflow query payload", "InvalidWorkflowQueryPayload")
	}
	wfctx, err := w.replayWorkflowForInteraction(ctx, task, payload.WorkflowID, payload.WorkflowRunID, payload.WorkflowType)
	if err != nil {
		return nil, err
	}
	handler := wfctx.queryHandlers[payload.QueryName]
	if handler == nil {
		return nil, failure.NewNonRetryable(
			fmt.Sprintf("query %q is not registered", payload.QueryName),
			"QueryNotRegistered",
			payload.QueryName,
		)
	}
	args, err := decodeInteractionArgs(payload.Args)
	if err != nil {
		return nil, failure.NewNonRetryable("invalid workflow query arguments", "InvalidWorkflowQueryPayload")
	}
	value, err := handler(args)
	if err != nil {
		return &client.TaskResult{}, err
	}
	return &client.TaskResult{Value: value, Message: "query completed"}, nil
}

func (w *Worker) runWorkflowUpdate(ctx context.Context, task *client.Task) (*client.TaskResult, error) {
	var payload client.WorkflowUpdatePayload
	if err := json.Unmarshal(task.Payload, &payload); err != nil || payload.WorkflowID == "" || payload.WorkflowType == "" || payload.UpdateName == "" {
		return nil, failure.NewNonRetryable("invalid workflow update payload", "InvalidWorkflowUpdatePayload")
	}
	wfctx, err := w.replayWorkflowForInteraction(ctx, task, payload.WorkflowID, payload.WorkflowRunID, payload.WorkflowType)
	if err != nil {
		return nil, err
	}
	handler := wfctx.updateHandlers[payload.UpdateName]
	if handler == nil {
		return nil, failure.NewNonRetryable(
			fmt.Sprintf("update %q is not registered", payload.UpdateName),
			"UpdateNotRegistered",
			payload.UpdateName,
		)
	}
	args, err := decodeInteractionArgs(payload.Args)
	if err != nil {
		return nil, failure.NewNonRetryable("invalid workflow update arguments", "InvalidWorkflowUpdatePayload")
	}
	// Parent replay stops at this update's accepted-event boundary. From this
	// point commands belong to the update task, so their completion must wake
	// this task rather than the source workflow task.
	wfctx.replay.ConsumeUpdate(task.ID)
	wfctx.replayOnly = false
	wfctx.taskID = task.ID
	// The live handler first replays the commands it owns from an earlier
	// delivery of this task, then schedules new ones.
	wfctx.replay.EnterOwner(task.ID, true)
	value, err := handler(args)
	// A handler that returns or raises an application error must have replayed
	// every command it recorded on earlier deliveries.
	if err == nil || !wfctx.isReplayControlError(err) {
		_ = wfctx.replay.CheckOwnerConsumed(task.ID)
	}
	if detErr := wfctx.replay.DeterminismErr(); detErr != nil {
		return &client.TaskResult{}, translateReplayError(detErr)
	}
	if err != nil {
		if workflow.IsSuspended(err) {
			if _, blockErr := w.opts.Connection.BlockTask(ctx, task.ID, w.opts.AgentID, err.Error()); blockErr != nil {
				w.logger.Warn("block workflow update task failed", "task_id", task.ID, "error", blockErr)
				return &client.TaskResult{}, blockErr
			}
			return nil, errWorkflowAlreadyBlocked
		}
		return &client.TaskResult{}, err
	}
	return &client.TaskResult{Value: value, Message: "update completed"}, nil
}

// replayWorkflowForInteraction rebuilds the parent workflow from durable
// history until it reaches its next unrecorded command. That establishes the
// query/update handlers and their captured state without creating duplicate
// activities, timers, children, milestones, or continue-as-new commands.
func (w *Worker) replayWorkflowForInteraction(
	ctx context.Context,
	interactionTask *client.Task,
	workflowID string,
	workflowRunID string,
	workflowType string,
) (*workflowContext, error) {
	fn, ok := w.opts.Workflows[workflowType]
	if !ok {
		return nil, failure.NewNonRetryable(
			fmt.Sprintf("workflow %q is not registered", workflowType),
			"WorkflowNotRegistered",
			workflowType,
		)
	}
	executionID := workflowRunID
	if executionID == "" {
		executionID = workflowID
	}
	execution, err := w.opts.Connection.GetWorkflowExecution(ctx, executionID)
	if err != nil {
		return nil, fmt.Errorf("load workflow execution for %s: %w", interactionTask.Type, err)
	}
	sourceTask, err := w.opts.Connection.GetTask(ctx, execution.TaskID)
	if err != nil {
		return nil, fmt.Errorf("load workflow task for %s: %w", interactionTask.Type, err)
	}
	if sourceTask.Type != client.TaskTypePrefixWorkflow+workflowType {
		return nil, failure.NewNonRetryable("workflow interaction type does not match its source workflow", "InvalidWorkflowInteraction")
	}
	args, sourceWorkflowID, err := decodeWorkflowPayload(sourceTask)
	if err != nil {
		return nil, failure.NewNonRetryable("invalid source workflow payload", "BadWorkflowPayload")
	}
	if sourceWorkflowID != workflowID {
		return nil, failure.NewNonRetryable("workflow interaction does not match its source workflow id", "InvalidWorkflowInteraction")
	}
	history, err := w.opts.Connection.GetWorkflowHistory(ctx, executionID)
	if limitErr := historyLimitFailure(err); limitErr != nil {
		return nil, limitErr
	}
	if err != nil {
		return nil, fmt.Errorf("load workflow history for %s: %w", interactionTask.Type, err)
	}
	owners, err := w.readCommandOwners(ctx, history)
	if err != nil {
		return nil, fmt.Errorf("load workflow history for %s: %w", interactionTask.Type, err)
	}
	wfctx := newWorkflowContext(ctx, w, sourceTask, workflowID, workflowType, replay.New(history, owners))
	wfctx.replayOnly = true
	_, runErr := fn(wfctx, args)
	// A replay that returns normally must have consumed every recorded body
	// command, so interactions run only against state consistent with history.
	if runErr == nil {
		_ = wfctx.replay.CheckBodyConsumed()
	}
	if detErr := wfctx.replay.DeterminismErr(); detErr != nil {
		return nil, translateReplayError(detErr)
	}
	if runErr != nil && !workflow.IsSuspended(runErr) && !workflow.IsContinueAsNew(runErr) {
		return nil, runErr
	}
	return wfctx, nil
}

func decodeInteractionArgs(raw json.RawMessage) ([]any, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return nil, nil
	}
	var args []any
	if err := json.Unmarshal(raw, &args); err != nil {
		return nil, err
	}
	return args, nil
}

// decodeActivityArgs unpacks the wire-format activity payload into the
// []any the customer's activity Func expects. Tolerates missing fields
// (returns an empty arg list) so trivial activities don't have to send a
// dummy payload.
func decodeActivityArgs(raw json.RawMessage) ([]any, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var envelope struct {
		Args []any `json:"args"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return nil, err
	}
	return envelope.Args, nil
}

func decodeWorkflowPayload(task *client.Task) ([]any, string, error) {
	if len(task.Payload) == 0 {
		return nil, task.ID, nil
	}
	var envelope struct {
		Args             []any  `json:"args"`
		WorkflowID       string `json:"workflowId"`
		LegacyWorkflowID string `json:"workflow_id"`
	}
	if err := json.Unmarshal(task.Payload, &envelope); err != nil {
		return nil, "", err
	}
	wfID := envelope.WorkflowID
	if wfID == "" {
		wfID = envelope.LegacyWorkflowID
	}
	if wfID == "" {
		wfID = task.ID
	}
	return envelope.Args, wfID, nil
}

// readCommandOwners reads, once per replay, which task issued each command
// event that could belong to an update. A command task's payload names its
// scheduling task and never changes.
func (w *Worker) readCommandOwners(ctx context.Context, history []client.WorkflowHistoryEvent) (replay.Owners, error) {
	candidates := replay.OwnershipCandidates(history)
	if len(candidates) == 0 {
		return nil, nil
	}
	owners := make(replay.Owners, len(candidates))
	for _, taskID := range candidates {
		task, err := w.opts.Connection.GetTask(ctx, taskID)
		if err != nil {
			return nil, fmt.Errorf("read owner of command task %s: %w", taskID, err)
		}
		var payload struct {
			WorkflowTaskID       string `json:"workflowTaskId"`
			ParentWorkflowTaskID string `json:"parentWorkflowTaskId"`
		}
		if err := json.Unmarshal(task.Payload, &payload); err != nil {
			return nil, fmt.Errorf("decode owner of command task %s: %w", taskID, err)
		}
		owner := payload.WorkflowTaskID
		if owner == "" {
			owner = payload.ParentWorkflowTaskID
		}
		// Every SDK records the scheduling task, so a command task without one
		// is unreadable rather than body-owned.
		if owner == "" {
			return nil, fmt.Errorf("command task %s names no scheduling task", taskID)
		}
		owners[taskID] = owner
	}
	return owners, nil
}

// historyLimitFailure translates a history walk stopped by the connection's
// HistoryLimits into the non-retryable WorkflowHistoryLimitExceeded failure,
// and returns nil for any other error.
func historyLimitFailure(err error) error {
	var limitErr *client.HistoryLimitError
	if !errors.As(err, &limitErr) {
		return nil
	}
	return failure.NewNonRetryable(
		fmt.Sprintf("workflow history exceeds the limit of %d %s; continue as new before reaching it or raise the connection's HistoryLimits", limitErr.Maximum, limitErr.Limit),
		"WorkflowHistoryLimitExceeded",
		limitErr.Limit,
		limitErr.Maximum,
	)
}
