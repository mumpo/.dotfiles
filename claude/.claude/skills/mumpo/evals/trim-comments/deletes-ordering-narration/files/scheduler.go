package scheduler

import (
	"context"
	"fmt"
)

type Task struct {
	ID        string
	DependsOn []string
	Run       func(ctx context.Context) error
}

type Tasks []Task

func (ts Tasks) EnforceOrdering() {
	done := map[string]bool{}
	ordered := make(Tasks, 0, len(ts))
	for len(ordered) < len(ts) {
		for _, t := range ts {
			if done[t.ID] || !ready(t, done) {
				continue
			}
			done[t.ID] = true
			ordered = append(ordered, t)
		}
	}
	copy(ts, ordered)
}

func ready(t Task, done map[string]bool) bool {
	for _, dep := range t.DependsOn {
		if !done[dep] {
			return false
		}
	}
	return true
}

func RunAll(ctx context.Context, tasks Tasks) error {
	// Make sure tasks are ordered correctly
	tasks.EnforceOrdering()

	for _, t := range tasks {
		if err := t.Run(ctx); err != nil {
			return fmt.Errorf("task %s: %w", t.ID, err)
		}
	}
	return nil
}
