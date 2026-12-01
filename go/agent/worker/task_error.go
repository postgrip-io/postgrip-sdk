package worker

import (
	"context"

	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/client"
	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/failure"
	"github.com/postgrip-io/postgrip-agent-sdks/go/agent/internal/taskerror"
)

// failureReport returns the sanitized fail reason and failure record the
// Worker publishes for a task error. Every fail path goes through it.
func failureReport(err error) (string, *failure.Info) {
	info := failure.ToInfo(err)
	info.Message = taskerror.Sanitize(info.Message)
	return taskerror.Sanitize(err.Error()), info
}

// blockTask blocks a task with a sanitized reason. Every block path goes
// through it.
func (w *Worker) blockTask(ctx context.Context, taskID, reason string) (*client.Task, error) {
	return w.opts.Connection.BlockTask(ctx, taskID, w.opts.AgentID, taskerror.Sanitize(reason))
}
