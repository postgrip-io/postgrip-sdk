package client

import (
	"context"
	"errors"
	"fmt"
	"strings"
)

// Default bounds on one automatic walk of an Agent history. The workflow
// runtime's replay fetch, GetWorkflowHistory, GetTaskEvents and their Walk
// forms stop with a *HistoryLimitError when a walk would exceed them.
const (
	DefaultHistoryMaxEvents int64 = 100_000
	DefaultHistoryMaxPages  int64 = 1_000
)

// HistoryLimits bounds one automatic walk of a task-event or workflow-history
// cursor chain. A zero field uses its default; a negative field is rejected by
// NewConnection. A single page fetched with GetTaskEventsPage or
// GetWorkflowHistoryPage is not limited by these values.
type HistoryLimits struct {
	// MaxEvents is the largest number of items one walk accepts.
	MaxEvents int64
	// MaxPages is the largest number of pages one walk requests.
	MaxPages int64
}

func (l HistoryLimits) resolved() HistoryLimits {
	if l.MaxEvents == 0 {
		l.MaxEvents = DefaultHistoryMaxEvents
	}
	if l.MaxPages == 0 {
		l.MaxPages = DefaultHistoryMaxPages
	}
	return l
}

func (l HistoryLimits) validate() error {
	if l.MaxEvents < 0 || l.MaxPages < 0 {
		return errors.New("postgrip-agent: history limits must not be negative")
	}
	return nil
}

// History limit kinds reported by HistoryLimitError.Limit.
const (
	HistoryLimitEvents = "events"
	HistoryLimitPages  = "pages"
)

// ErrHistoryLimitExceeded matches every *HistoryLimitError with errors.Is.
var ErrHistoryLimitExceeded = errors.New("postgrip-agent: history limit exceeded")

// HistoryLimitError reports that following a history cursor chain would
// exceed a HistoryLimits bound. No item past the bound is returned or visited.
type HistoryLimitError struct {
	// Limit is HistoryLimitEvents or HistoryLimitPages.
	Limit string
	// Maximum is the configured bound that would have been exceeded.
	Maximum int64
}

func (e *HistoryLimitError) Error() string {
	return fmt.Sprintf("postgrip-agent: history exceeds the limit of %d %s", e.Maximum, e.Limit)
}

// Is reports whether target is ErrHistoryLimitExceeded.
func (e *HistoryLimitError) Is(target error) bool { return target == ErrHistoryLimitExceeded }

func collectHistoryPages[T any](
	ctx context.Context,
	limits HistoryLimits,
	fetch func(context.Context, HistoryPageOptions) ([]T, *string, error),
) ([]T, error) {
	items := make([]T, 0)
	err := walkHistoryPages(ctx, limits, fetch, func(item T) error {
		items = append(items, item)
		return nil
	})
	return items, err
}

// walkHistoryPages follows one cursor chain within limits. It rejects an
// empty or repeated next cursor, refuses to request a page past MaxPages and
// refuses a page whose items would take the walk past MaxEvents.
func walkHistoryPages[T any](
	ctx context.Context,
	limits HistoryLimits,
	fetch func(context.Context, HistoryPageOptions) ([]T, *string, error),
	visit func(T) error,
) error {
	limits = limits.resolved()
	cursor := ""
	seen := make(map[string]struct{})
	var pages, events int64
	for {
		if pages >= limits.MaxPages {
			return &HistoryLimitError{Limit: HistoryLimitPages, Maximum: limits.MaxPages}
		}
		pages++
		items, next, err := fetch(ctx, HistoryPageOptions{Cursor: cursor, Limit: historyPageMaximumLimit})
		if err != nil {
			return err
		}
		if int64(len(items)) > limits.MaxEvents-events {
			return &HistoryLimitError{Limit: HistoryLimitEvents, Maximum: limits.MaxEvents}
		}
		events += int64(len(items))
		for _, item := range items {
			if err := visit(item); err != nil {
				return err
			}
		}
		if next == nil {
			return nil
		}
		cursor = strings.TrimSpace(*next)
		if cursor == "" {
			return errors.New("postgrip-agent: history page returned an empty next cursor")
		}
		if _, exists := seen[cursor]; exists {
			return fmt.Errorf("postgrip-agent: history page repeated its next cursor")
		}
		seen[cursor] = struct{}{}
	}
}

const historyPageMaximumLimit int64 = 500
