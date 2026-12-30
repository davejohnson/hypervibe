package state

import (
	"os"

	"golang.org/x/sys/unix"
)

func exchangeBindings(dir *os.File) error {
	fd := int(dir.Fd())
	return unix.RenameatxNp(fd, stagedBindings, fd, "bindings.json", unix.RENAME_SWAP)
}
