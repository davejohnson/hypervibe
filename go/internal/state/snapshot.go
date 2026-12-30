// Package state keeps read-only inspection separate from apply reservations.
// SQLite can update WAL sidecars even in mode=ro.
package state

import (
	"bytes"
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

const database = "hypervibe.db"

// Bound memory per inspection. Never treat a truncated copy as a database.
const maxSnapshot = 128 << 20

type part struct {
	info fs.FileInfo
	data []byte
}

type snapshot map[string]part

type file struct {
	*bytes.Reader
	info imageInfo
}

type imageInfo struct {
	fs.FileInfo
	size int64
}

func (i imageInfo) Size() int64           { return i.size }
func (f file) Stat() (fs.FileInfo, error) { return f.info, nil }
func (f file) Close() error               { return nil }

func (s snapshot) Open(name string) (fs.File, error) {
	p, ok := s[name]
	if !ok {
		return nil, fs.ErrNotExist
	}
	return file{bytes.NewReader(p.data), imageInfo{p.info, int64(len(p.data))}}, nil
}

func dataDirectory() (string, error) {
	if dir := strings.TrimSpace(os.Getenv("HYPERVIBE_DATA_DIR")); dir != "" {
		return filepath.Clean(dir), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".hypervibe"), nil
}

func private(info fs.FileInfo) bool {
	return runtime.GOOS == "windows" || info.Mode().Perm()&0077 == 0
}

func inventory(root *os.Root) (snapshot, error) {
	s := snapshot{}
	for _, name := range []string{database, database + "-wal", database + "-shm", database + "-journal", "plugins.json"} {
		info, err := root.Lstat(name)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if !info.Mode().IsRegular() || !private(info) || name == "plugins.json" || name == database+"-journal" {
			return nil, errors.New("unsupported local state")
		}
		s[name] = part{info: info}
	}
	if idx, ok := s[database+"-shm"]; ok {
		header, err := copyPart(root, database+"-shm", idx.info, 96)
		if err != nil {
			return nil, err
		}
		idx.data = header
		s[database+"-shm"] = idx
	}
	return s, nil
}

func unchanged(a, b fs.FileInfo) bool {
	return os.SameFile(a, b) && a.Size() == b.Size() && a.ModTime().Equal(b.ModTime())
}

func copyPart(root *os.Root, name string, info fs.FileInfo, size int64) (data []byte, err error) {
	f, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, f.Close()) }()
	actual, err := f.Stat()
	if err != nil || !unchanged(info, actual) {
		return nil, errors.New("local state replaced during inspection")
	}
	data = make([]byte, size)
	_, err = io.ReadFull(f, data)
	return data, err
}

// Keep capture in a process without an open SQLite connection to this
// database. Closing a raw file can release the process's POSIX locks.
// Discard the snapshot if another process changes a file during capture.
func capture(ctx context.Context) (s snapshot, err error) {
	dir, err := dataDirectory()
	if err != nil {
		return nil, err
	}
	before, err := os.Lstat(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil || !before.IsDir() {
		return nil, errors.New("invalid local state directory")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, root.Close()) }()
	return captureDirectory(ctx, dir, before, root)
}

func captureDirectory(ctx context.Context, dir string, before fs.FileInfo, root *os.Root) (snapshot, error) {
	opened, err := root.Stat(".")
	if err != nil || !os.SameFile(before, opened) {
		return nil, errors.New("local state directory replaced while opening")
	}
	s, err := inventory(root)
	if err != nil {
		return nil, err
	}
	_, hasDB := s[database]
	if !hasDB {
		files, err := fs.ReadDir(root.FS(), ".")
		if err != nil || len(files) != 0 || len(s) != 0 {
			return nil, errors.New("incomplete local state")
		}
	}
	if hasDB && !private(before) {
		return nil, errors.New("local state directory is not private")
	}
	remaining := int64(maxSnapshot)
	for _, name := range []string{database, database + "-wal"} {
		p, ok := s[name]
		if !ok {
			continue
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if p.info.Size() > remaining {
			return nil, errors.New("local state exceeds snapshot limit")
		}
		remaining -= p.info.Size()
		p.data, err = copyPart(root, name, p.info, p.info.Size())
		if err != nil {
			return nil, err
		}
		s[name] = p
	}
	after, err := os.Lstat(dir)
	if err != nil || !unchanged(before, after) || hasDB && !private(after) {
		return nil, errors.New("local state directory changed")
	}
	current, err := inventory(root)
	if err != nil || len(current) != len(s) {
		return nil, errors.New("local state files changed")
	}
	for name, p := range s {
		if now, ok := current[name]; !ok || !unchanged(p.info, now.info) {
			return nil, errors.New("local state changed")
		}
	}
	if !hasDB {
		return nil, nil
	}
	idx := s[database+"-shm"].data
	if !bytes.Equal(idx, current[database+"-shm"].data) {
		return nil, errors.New("WAL commit changed")
	}
	log := s[database+"-wal"]
	log.data, err = publishedLog(s[database].data, idx, log.data)
	if err != nil {
		return nil, err
	}
	if log.data == nil {
		delete(s, database+"-wal")
	} else {
		s[database+"-wal"] = log
	}
	// SQLite reconstructs its own WAL index in memory.
	delete(s, database+"-shm")
	return s, nil
}
