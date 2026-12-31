package core

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestScopedInspectionLeavesDatabaseClosed(t *testing.T) {
	cmd := candidate(t)
	dir := os.Getenv("HYPERVIBE_DATA_DIR")
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "hypervibe.db")
	if err := os.WriteFile(file, []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	fd, err := unix.InotifyInit1(unix.IN_NONBLOCK | unix.IN_CLOEXEC)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(fd)
	if _, err := unix.InotifyAddWatch(fd, file, unix.IN_OPEN); err != nil {
		t.Fatal(err)
	}
	var event [unix.SizeofInotifyEvent]byte
	checkInspectionStopped(t, cmd, `{"provider":"aws","scope":"123456789012"}`)
	if n, err := unix.Read(fd, event[:]); err != unix.EAGAIN {
		t.Fatalf("unexpected database open during scoped inspection (%d event bytes, %v)", n, err)
	}
	// Discovery must still open the same file for validation.
	checkInspectionStopped(t, cmd, "{}")
	if _, err := unix.Read(fd, event[:]); err != nil {
		t.Fatal(err)
	}
}
