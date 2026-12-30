//go:build !linux && !darwin

package state

import (
	"errors"
	"os"
)

func lockCheckout(*os.File) error {
	return errors.New("volume export requires checkout locking support on this platform")
}

func exchangeBindings(*os.File) error {
	return errors.New("atomic checkout exchange unavailable")
}
