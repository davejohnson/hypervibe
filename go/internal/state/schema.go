package state

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"strings"
)

type schemaReader interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

// Versions 11 and 12 diverged across releases. Preserve the same identities
// and schema-object boundaries as the shipping SQLite migration validator.
func checkHistory(ctx context.Context, db schemaReader) error {
	names := [...]string{
		"", "initial_schema", "integration_keys", "scoped_connections", "project_git_remote",
		"secret_mappings", "approvals", "platform_bindings_v2", "project_specs",
		"drop_approvals", "encrypt_component_bindings", "serialize_plan_applies", "",
		"reconcile_historical_apply_serialization", "record_spec_writer_identity",
		"record_portable_project_owners", "record_binding_source_commits",
		"retire_portable_workspace_runs", "cloud_sign_ins", "cloud_sign_in_renewal_claim",
	}
	rows, err := db.QueryContext(ctx, "SELECT version, name FROM schema_migrations ORDER BY version LIMIT 20")
	if err != nil {
		return err
	}
	defer rows.Close()
	last := 0
	expected := map[string]string{"base": "9948a46131d1f27681aa3a18e0973302e961dedd81a90fc85a9709a843386478"}
	for rows.Next() {
		var version int
		var name string
		if err := rows.Scan(&version, &name); err != nil {
			return err
		}
		if version >= len(names) || (version != last+1 && !(last == 11 && version == 13)) {
			return errors.New("unsupported migration sequence")
		}
		switch {
		case version == 11 && name == "companion_read_model_v1":
			expected["companion"] = "58b9165a73ad4ba7b5d80cd72e2a4f26c97bbd87c11605aae975e7af4b8cb807"
		case version == 12 && name == "rotation_workflow_snapshots":
			expected["rotation"] = "bbb2ad7832546bef244dd136127df215523d70ea274896459a267f3340e2e505"
		case version == 12 && name == "provider_login_sessions":
			expected["login"] = "15142d823efd19f7fd043cd0402471808cc3f6ebf61f43bddaa27eb454ea7df0"
		case name == "" || names[version] != name:
			return errors.New("unsupported migration identity")
		}
		last = version
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if last < 3 {
		return errors.New("scoped connections are unavailable")
	}
	// Migration 4 added the Git remote to projects. Check the definitions
	// behind the run-to-environment-to-project join, including uniqueness.
	expected["history"] = "8a5c35bf6a8546d29e97186b6562203ed96829fd625a2f4d49f7e08429d82f5a"
	if last == 3 {
		expected["history"] = "19c45664d0e5a1143ed288fda0d65b459871d18d3853114c3dd30fbaa8234f59"
	}
	if last >= 13 || last >= 11 && expected["companion"] == "" {
		expected["apply"] = "6ad704aa92c972c5376789bfe99289cdefe38d454e6310947890d208838a596c"
	}
	return checkObjects(ctx, db, expected)
}

// Fingerprints cover the normalized name and SQL of every object in a group,
// ordered by name. The compatibility test uses the original TypeScript schema
// and its independent historical fixtures, never SQL reconstructed from here.
func checkObjects(ctx context.Context, db schemaReader, expected map[string]string) error {
	rows, err := db.QueryContext(ctx, `
		SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND (
		  name IN ('connections', 'schema_migrations', 'projects', 'environments', 'runs',
		           'idx_runs_succeeded_apply_plan', 'idx_runs_running_apply_environment')
		  OR name GLOB 'companion_*' OR name GLOB 'idx_companion_*'
		  OR name GLOB 'rotation_workflow*' OR name GLOB 'idx_rotation_workflow*'
		  OR name GLOB 'provider_login_*' OR name GLOB 'idx_provider_login_*'
		) ORDER BY name LIMIT 40`)
	if err != nil {
		return err
	}
	defer rows.Close()
	groups := make(map[string]string)
	for rows.Next() {
		var name, definition string
		if err := rows.Scan(&name, &definition); err != nil {
			return err
		}
		key := strings.TrimPrefix(name, "idx_")
		group := "base"
		switch {
		case name == "projects" || name == "environments" || name == "runs":
			group = "history"
		case strings.HasPrefix(key, "runs_"):
			group = "apply"
		case strings.HasPrefix(key, "companion_"):
			group = "companion"
		case strings.HasPrefix(key, "rotation_workflow"):
			group = "rotation"
		case strings.HasPrefix(key, "provider_login_"):
			group = "login"
		}
		groups[group] += name + "\t" + strings.Join(strings.Fields(definition), " ") + "\n"
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(groups) != len(expected) {
		return errors.New("unexpected schema objects")
	}
	for group, digest := range expected {
		if fmt.Sprintf("%x", sha256.Sum256([]byte(groups[group]))) != digest {
			return errors.New("incompatible " + group + " schema")
		}
	}
	return nil
}
