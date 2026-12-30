//go:build linux || darwin

package state

import (
	"errors"
	"os"
	"syscall"
)

// Different profiles can point to the same checkout. Lock its directory
// across the rename, with automatic release on process exit.
func lockCheckout(dir *os.File) error {
	if err := syscall.Flock(int(dir.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return errors.New("cannot acquire exclusive volume checkout lock")
	}
	return nil
}
