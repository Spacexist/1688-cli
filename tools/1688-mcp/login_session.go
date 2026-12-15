package main

import "sync"

type loginSessions struct {
	mu     sync.Mutex
	seq    uint64
	cancel func()
}

func (l *loginSessions) start(cancel func()) uint64 {
	l.mu.Lock()
	prev := l.cancel
	l.seq++
	seq := l.seq
	l.cancel = cancel
	l.mu.Unlock()

	if prev != nil {
		prev()
	}
	return seq
}

func (l *loginSessions) finish(seq uint64) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.seq == seq {
		l.cancel = nil
	}
}

func (l *loginSessions) cancelActive() {
	l.mu.Lock()
	prev := l.cancel
	l.cancel = nil
	l.mu.Unlock()

	if prev != nil {
		prev()
	}
}
