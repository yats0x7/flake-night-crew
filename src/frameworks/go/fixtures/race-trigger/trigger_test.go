package shop

import (
	"fmt"
	"os"
	"sync"
	"time"
)

var scheduleLog *os.File

// heldStore holds the first checkout's lamp stock read until a second one
// arrives, or for 200 ms, so both reads can see the last unit.
type heldStore struct {
	Store
	mu      sync.Mutex
	reads   int
	paired  bool
	expired bool
	release chan struct{}
}

func (h *heldStore) Stock(sku string) int {
	stock := h.Store.Stock(sku)
	if sku != "lamp" {
		return stock
	}
	h.mu.Lock()
	h.reads++
	switch h.reads {
	case 1:
		fmt.Fprintln(scheduleLog, "armed")
		h.mu.Unlock()
		select {
		case <-h.release:
		case <-time.After(200 * time.Millisecond):
			h.mu.Lock()
			if !h.paired {
				h.expired = true
				fmt.Fprintln(scheduleLog, "deadline")
			}
			h.mu.Unlock()
		}
	case 2:
		if h.expired {
			fmt.Fprintln(scheduleLog, "late")
		} else {
			h.paired = true
			fmt.Fprintln(scheduleLog, "paired")
			close(h.release)
		}
		h.mu.Unlock()
	default:
		h.mu.Unlock()
	}
	return stock
}

func init() {
	if os.Getenv("DETERMINISTIC") != "on" {
		return
	}
	var err error
	scheduleLog, err = os.OpenFile(os.Getenv("SCHEDULE_LOG"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	open := openStore
	openStore = func() Store {
		return &heldStore{Store: open(), release: make(chan struct{})}
	}
}
