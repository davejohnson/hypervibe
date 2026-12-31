package state

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"os"
	"path/filepath"
	"strconv"

	"github.com/davejohnson/hypervibe/go/internal/planner"
	"github.com/davejohnson/hypervibe/go/internal/planner/serviceplan"
	"github.com/google/uuid"
)

// CheckCloudRunApproval is a read-only comparison for local environment state.
// A successful inspection neither reserves a run nor authorizes a later apply.
func (r *Reader) CheckCloudRunApproval(ctx context.Context, t serviceplan.CloudRunTarget, inspect serviceplan.InspectCloudRun) error {
	for _, value := range []string{t.ProjectID, t.EnvironmentID, t.EnginePlanID} {
		id, err := uuid.Parse(value)
		if err != nil || id.String() != value {
			return errors.New("invalid Cloud Run state identity")
		}
	}
	dir, err := dataDirectory()
	if err != nil {
		return errors.New("missing Cloud Run profile")
	}
	scope := planner.ReviewScope{ProjectID: t.ProjectID, EnvironmentID: t.EnvironmentID, PlanID: t.PlanID}
	doc, err := r.readApprovedPlan(ctx, dir, scope, "infrastructure-engine")
	if err != nil {
		return err
	}
	if !r.matchesCloudRun(t, doc.bindings) {
		return errors.New("Cloud Run environment does not match target")
	}
	file, config, err := readCloudRunFiles(ctx, dir, t)
	if err != nil {
		return errors.New("cannot read private Cloud Run files")
	}
	fileHash := sha256.Sum256(file)
	if err := serviceplan.CheckCloudRunReview(ctx, t, doc.raw, file, config, inspect); err != nil {
		return err
	}
	// Inspection may take long enough for a new spec, an apply, a withdrawn
	// approval or a file replacement. Discard stale evidence on return.
	currentFile, currentConfig, err := readCloudRunFiles(ctx, dir, t)
	if err != nil || sha256.Sum256(currentFile) != fileHash || !bytes.Equal(currentConfig, config) {
		return errors.New("Cloud Run files changed during inspection")
	}
	current, err := r.readApprovedPlan(ctx, dir, scope, "infrastructure-engine")
	if err != nil || !bytes.Equal(current.raw, doc.raw) || !bytes.Equal(current.bindings, doc.bindings) || current.created != doc.created {
		return errors.New("Cloud Run approval changed during inspection")
	}
	return ctx.Err()
}

func (r *Reader) matchesCloudRun(t serviceplan.CloudRunTarget, bindings []byte) bool {
	var bound struct {
		Provider     string         `json:"provider"`
		Project      string         `json:"projectId"`
		Environment  string         `json:"environmentId"`
		Region       jsontext.Value `json:"region"`
		ProjectState jsontext.Value `json:"projectState"`
		Engine       struct {
			Kind string `json:"kind"`
		} `json:"engine"`
		Services map[string]struct {
			ID     string         `json:"serviceId"`
			Job    jsontext.Value `json:"jobName"`
			Worker jsontext.Value `json:"workerPoolName"`
		} `json:"services"`
	}
	if json.Unmarshal(bindings, &bound) != nil || bound.Provider != "cloudrun" || bound.Engine.Kind != "opentofu" ||
		len(bound.ProjectState) != 0 ||
		!r.label(t.GCPProjectID) || !r.label(t.Region) || bound.Project != t.GCPProjectID ||
		bound.Environment != t.Region || len(bound.Services) != len(t.Generations) || len(bound.Services) != len(t.ServiceIDs) {
		return false
	}
	var region string
	if len(bound.Region) != 0 && (json.Unmarshal(bound.Region, &region) != nil || region != t.Region) {
		return false
	}
	for name, service := range bound.Services {
		generation := t.Generations[name]
		n, err := strconv.ParseUint(generation, 10, 64)
		if !r.label(name) || !r.label(service.ID) || service.ID != t.ServiceIDs[name] || len(service.Job) != 0 || len(service.Worker) != 0 ||
			generation != "absent" && (err != nil || n == 0) {
			return false
		}
	}
	return true
}

func readCloudRunFiles(ctx context.Context, dir string, t serviceplan.CloudRunTarget) (file, config []byte, err error) {
	before, err := os.Lstat(dir)
	if err != nil || !before.IsDir() || !private(before) {
		return nil, nil, errors.New("invalid profile")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, nil, err
	}
	defer func() { err = errors.Join(err, root.Close()) }()
	opened, err := root.Stat(".")
	if err != nil || !os.SameFile(before, opened) {
		return nil, nil, errors.New("profile replaced")
	}
	path := ""
	for _, component := range []string{"engine", "gcp", t.ProjectID, t.EnvironmentID, "environment", "plans"} {
		path = filepath.Join(path, component)
		info, err := root.Lstat(path)
		if err != nil || !info.IsDir() || component == "plans" && !private(info) {
			return nil, nil, errors.New("invalid engine directory")
		}
	}
	read := func(ext string) ([]byte, error) {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		name := filepath.Join(path, t.EnginePlanID+ext)
		info, err := root.Lstat(name)
		if err != nil || !info.Mode().IsRegular() || !private(info) || info.Size() == 0 || info.Size() > 32<<20 {
			return nil, errors.New("invalid engine file")
		}
		data, err := copyPart(root, name, info, info.Size())
		if err != nil {
			return nil, err
		}
		current, err := root.Lstat(name)
		if err != nil || !private(current) || !unchanged(info, current) {
			return nil, errors.New("engine file changed")
		}
		return data, nil
	}
	file, err = read(".tfplan")
	if err != nil {
		return nil, nil, err
	}
	config, err = read(".config.json")
	return file, config, err
}
