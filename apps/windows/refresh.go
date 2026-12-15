package main

import (
	"context"
	"sync"
)

// The active request owns every publication, including partial health results.
// Selecting another environment or folder retires that request before starting a new one.
type refresh struct {
	mu      sync.Mutex
	cancel  context.CancelFunc
	workers sync.WaitGroup
}

func (r *refresh) start(ctx context.Context, call command, key string, render func(menuState)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.cancel != nil {
		r.cancel()
	}
	ctx, cancel := context.WithCancel(ctx)
	r.cancel = cancel
	render(menuState{Checking: true, Health: "Reading project…"})
	r.workers.Go(func() {
		defer cancel()
		checkProject(ctx, call, key, func(s menuState) {
			r.mu.Lock()
			defer r.mu.Unlock()
			if ctx.Err() == nil {
				render(s)
			}
		})
	})
}

func (r *refresh) stop() {
	r.mu.Lock()
	if r.cancel != nil {
		r.cancel()
	}
	r.mu.Unlock()
	r.workers.Wait()
}
