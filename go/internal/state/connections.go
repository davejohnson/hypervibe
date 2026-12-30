package state

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"sync"

	_ "modernc.org/sqlite"
	"modernc.org/sqlite/vfs"
)

// Connection is saved evidence only. The candidate never verifies cloud access.
type Connection struct {
	Scope  *string `json:"scope"`
	Status string  `json:"status"`
}

// A persistent server can receive simultaneous calls. Keep at most one
// snapshot in memory per reader, and never cache one across requests.
type Reader struct {
	mu                sync.Mutex
	identifier, token *regexp.Regexp
}

func NewReader() *Reader {
	return &Reader{
		identifier: regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]*(/[a-zA-Z0-9._-]+){0,2}(/\*|#gcp:[a-z][a-z0-9-]{4,28}[a-z0-9])?$`),
		token: regexp.MustCompile(`(?i)(github_pat_|gh[oprsu]_|glpat-[a-z0-9_-]{20}|` +
			`sk-[a-z0-9_-]{20}|[sr]k_(live|test)_|whsec_|` +
			`SG\.[a-z0-9_-]{16,}\.|sbp_|sb_secret_|xox[abprs]-[a-z0-9-]{16}|AKIA[a-z0-9]{16}|AIza[a-z0-9_-]{20}|eyJ[a-z0-9_-]+\.)`),
	}
}

// Scope strings can reach both discovery and an agent's exact retry input.
// Reject a suspicious target as a whole, never rewrite its identity.
func (r *Reader) SafeScope(key string) bool {
	return len(key) <= 255 && r.identifier.MatchString(key) && !r.token.MatchString(key)
}

// Connections returns nil only for a fresh installation. Existing, empty
// databases remain distinct from fresh state and from failed reads.
func (r *Reader) Connections(ctx context.Context, providers []string) (map[string][]Connection, error) {
	var result map[string][]Connection
	err := r.withSnapshot(ctx, func(db *sql.DB) error {
		result = make(map[string][]Connection)
		for _, provider := range providers {
			rows, err := r.readProvider(ctx, db, provider)
			if err != nil {
				return fmt.Errorf("read local connections: %w", err)
			}
			result[provider] = rows
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

// Fresh installations have no snapshot. Never invoke a read with partial
// state or keep a handle to a previous request's private copy.
func (r *Reader) withSnapshot(ctx context.Context, read func(*sql.DB) error) (err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	image, err := capture(ctx, stateOnly)
	if err != nil || image == nil {
		return err
	}
	return withImage(ctx, image, database, read)
}

func withImage(ctx context.Context, image snapshot, filename string, read func(*sql.DB) error) (err error) {
	name, store, err := vfs.New(image)
	if err != nil {
		return fmt.Errorf("create read-only snapshot: %w", err)
	}
	defer func() { err = errors.Join(err, store.Close()) }()
	// immutable skips WAL recovery. Only use it on our frozen image when
	// there is no log. Otherwise SQLite builds its index in private memory.
	mode := "&immutable=1"
	if _, ok := image[filename+"-wal"]; ok {
		mode = "&_pragma=locking_mode(EXCLUSIVE)"
	}
	db, err := sql.Open("sqlite", "file:"+filename+"?vfs="+name+mode+
		"&mode=ro&_query_only=on&_pragma=trusted_schema(0)&_pragma=temp_store(MEMORY)")
	if err != nil {
		return fmt.Errorf("open local metadata: %w", err)
	}
	defer func() { err = errors.Join(err, db.Close()) }()
	db.SetMaxOpenConns(1)
	var integrity string
	if err := db.QueryRowContext(ctx, "PRAGMA quick_check(1)").Scan(&integrity); err != nil {
		return fmt.Errorf("check snapshot: %w", err)
	}
	if integrity != "ok" {
		return errors.New("invalid SQLite snapshot")
	}
	if filename == database {
		if err := checkHistory(ctx, db); err != nil {
			return fmt.Errorf("check local schema: %w", err)
		}
	}
	return read(db)
}

func (r *Reader) readProvider(ctx context.Context, db *sql.DB, provider string) ([]Connection, error) {
	const maxRows = 1000
	rows, err := db.QueryContext(ctx, `
		SELECT scope, status FROM connections WHERE provider = ?
		ORDER BY CASE WHEN scope IS NULL THEN 0 WHEN lower(trim(scope)) = 'global' THEN 1 ELSE 2 END, scope
		LIMIT ?`, provider, maxRows+1)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	scopes := map[string]string{}
	connections := []Connection{}
	for n := 0; rows.Next(); n++ {
		var scope, rawStatus any
		if err := rows.Scan(&scope, &rawStatus); err != nil {
			return nil, err
		}
		status, ok := rawStatus.(string)
		if !ok || n >= maxRows || status != "pending" && status != "verified" && status != "failed" {
			return nil, errors.New("invalid or excessive connection records")
		}
		c := Connection{Status: status}
		key, ok := scope.(string)
		if !ok && scope != nil {
			return nil, errors.New("invalid scope type")
		}
		key = strings.TrimSpace(key)
		if key == "" || strings.EqualFold(key, "global") {
			key = ""
		} else {
			if !r.SafeScope(key) {
				return nil, errors.New("unsafe connection scope")
			}
			c.Scope = &key
		}
		if prior, exists := scopes[key]; exists {
			if prior != c.Status {
				return nil, errors.New("conflicting saved statuses")
			}
			continue
		}
		scopes[key] = c.Status
		connections = append(connections, c)
	}
	return connections, rows.Err()
}
