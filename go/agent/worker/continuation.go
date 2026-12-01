package worker

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"

	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/client"
	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/failure"
	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/workflow"
)

// continueWorkflow coordinates the existing enqueue and completion operations.
// They are separate requests, not an atomic server-side continuation primitive.
func (w *Worker) continueWorkflow(ctx context.Context, task *client.Task, opts workflow.ContinueAsNewOptions, result *client.TaskResult) error {
	_, currentWorkflowID, err := decodeWorkflowPayload(task)
	if err != nil {
		return err
	}
	digest := sha256.Sum256([]byte(task.ID))
	key := "continue-" + hex.EncodeToString(digest[:])
	workflowID := opts.WorkflowID
	if workflowID == "" {
		workflowID = key
	}
	args, err := json.Marshal(opts.Args)
	if err != nil {
		return fmt.Errorf("encode continuation args: %w", err)
	}
	payload, err := json.Marshal(client.WorkflowPayload{
		Namespace: task.Namespace, WorkflowType: opts.WorkflowType,
		WorkflowID: workflowID, ContinuedFromWorkflowID: currentWorkflowID,
		RunTimeoutMs: int64(opts.WorkflowRunTimeoutMs), RetryPolicy: opts.Retry,
		Args: args,
	})
	if err != nil {
		return fmt.Errorf("encode continuation payload: %w", err)
	}
	nextTask, err := w.opts.Connection.EnqueueTask(client.WithIdempotencyKey(ctx, key), client.EnqueueTaskRequest{
		Namespace: task.Namespace, Queue: opts.TaskQueue,
		Type: client.TaskTypePrefixWorkflow + opts.WorkflowType, Payload: payload,
		LeaseTimeoutSeconds: opts.LeaseTimeoutSeconds,
	})
	if err != nil && opts.WorkflowID == "" {
		nextTask, err = w.adoptContinuation(ctx, err, workflowID, opts.WorkflowType, task.Namespace)
	}
	if err != nil {
		return fmt.Errorf("enqueue continuation: %w", err)
	}
	result.ContinueAsNew = &client.ContinueAsNewResult{
		WorkflowID: workflowID, WorkflowType: opts.WorkflowType,
		TaskQueue: opts.TaskQueue, TaskID: nextTask.ID,
	}
	_, err = w.opts.Connection.CompleteTask(ctx, task.ID, w.opts.AgentID, *result)
	return err
}

// adoptContinuation recovers the successor an earlier attempt of this task
// enqueued when a resend falls outside the key's idempotency scope (another
// Agent identity, or after the server's retention) and the server refuses the
// derived successor workflow ID as an existing run with 409 CONFLICT. Only the
// derived ID is adopted: it names this task's successor and nothing else. Any
// other outcome returns enqueueErr, leaving the task for redelivery.
func (w *Worker) adoptContinuation(ctx context.Context, enqueueErr error, workflowID, workflowType, namespace string) (*client.Task, error) {
	var sdkErr *failure.SDKError
	if !errors.As(enqueueErr, &sdkErr) || sdkErr.StatusCode != http.StatusConflict || sdkErr.Code != "CONFLICT" {
		return nil, enqueueErr
	}
	existing, err := w.opts.Connection.GetWorkflowExecution(ctx, workflowID)
	if err != nil || existing.ID != workflowID || existing.Type != workflowType || existing.Namespace != namespace || existing.TaskID == "" {
		return nil, enqueueErr
	}
	return &client.Task{ID: existing.TaskID}, nil
}
