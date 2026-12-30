package state

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"path/filepath"
	"strings"
	"time"

	"github.com/davejohnson/hypervibe/go/internal/planner"
	"github.com/google/uuid"
)

// ReadVolumeApproval is a planner.ReadVolumeApproval. Read both files from
// one private profile snapshot. An approval ID alone carries no authority.
func (r *Reader) ReadVolumeApproval(ctx context.Context, scope planner.ReviewScope) (planner.VolumeReview, []string, error) {
	dir, err := dataDirectory()
	if err != nil {
		return planner.VolumeReview{}, nil, errors.New("cannot locate approval profile")
	}
	plan, err := r.readApprovedPlan(ctx, dir, scope, "service-volumes")
	if err != nil {
		return planner.VolumeReview{}, nil, err
	}
	review, err := planner.DecodeVolumeReview(scope, plan.raw)
	if err != nil {
		return planner.VolumeReview{}, nil, err
	}
	// Browser confirmations use display IDs. A redacted name cannot
	// confer permission for the underlying raw action ID.
	confirmed := review.Confirmations()
	for _, id := range confirmed {
		for _, label := range strings.Split(id, ":") {
			if !r.label(label) {
				return planner.VolumeReview{}, nil, errors.New("unsafe volume confirmation ID")
			}
		}
	}
	return review, confirmed, nil
}

func (r *Reader) readApprovedPlan(ctx context.Context, dir string, scope planner.ReviewScope, kind string) (storedPlan, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	id, err := uuid.Parse(scope.PlanID)
	if err != nil || id.String() != scope.PlanID {
		return storedPlan{}, errors.New("invalid review ID")
	}
	if err := ctx.Err(); err != nil {
		return storedPlan{}, err
	}
	image, err := captureProfile(ctx, dir, stateAndReviews)
	if err != nil || image[reviews].info == nil || image[database].info == nil {
		return storedPlan{}, errors.New("cannot read approval profile")
	}
	var plan storedPlan
	err = withImage(ctx, image, database, func(db *sql.DB) error {
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		plan, err = readScopedPlan(ctx, tx, scope.ProjectID, scope.EnvironmentID, scope.PlanID, kind)
		if err != nil {
			return err
		}
		if plan.latest != plan.SpecRevision {
			return errors.New("stale plan revision")
		}
		return checkUnusedConsent(ctx, tx, scope.PlanID)
	})
	if err != nil {
		return storedPlan{}, errors.New("cannot verify saved plan")
	}
	if err := verifyConsent(ctx, image, scope, plan); err != nil {
		return storedPlan{}, err
	}
	return plan, nil
}

func checkUnusedConsent(ctx context.Context, tx *sql.Tx, planID string) error {
	var used bool
	err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM runs WHERE type='apply'
		AND json_extract(plan,'$.planRunId')=?)`, planID).Scan(&used)
	if err != nil || used {
		return errors.New("cannot establish unused approval")
	}
	return nil
}

// The writer owns a live SQLite connection. Read the plan through its
// transaction and copy only the separate journal from the same profile.
func recheckConsent(ctx context.Context, tx *sql.Tx, scope planner.ReviewScope, plan storedPlan) error {
	dir, err := writerProfile(ctx, tx)
	if err != nil {
		return err
	}
	image, err := captureProfile(ctx, dir, reviewsOnly)
	if err != nil || image[reviews].info == nil {
		return errors.New("cannot confirm approval journal")
	}
	return verifyConsent(ctx, image, scope, plan)
}

func writerProfile(ctx context.Context, tx *sql.Tx) (string, error) {
	dir, err := dataDirectory()
	if err != nil {
		return "", err
	}
	dir, err = filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	var file string
	if err := tx.QueryRowContext(ctx, "SELECT file FROM pragma_database_list WHERE name='main'").Scan(&file); err != nil || file != filepath.Join(dir, database) {
		return "", errors.New("writer does not belong to the selected profile")
	}
	return dir, nil
}

func verifyConsent(ctx context.Context, image snapshot, scope planner.ReviewScope, plan storedPlan) error {
	digest, err := nativeReviewDigest(scope, plan.raw)
	if err != nil {
		return err
	}
	err = withImage(ctx, image, reviews, func(db *sql.DB) error {
		return checkBrowserApproval(ctx, db, scope, digest, plan.created)
	})
	if err != nil {
		return errors.New("cannot verify browser approval")
	}
	return nil
}

// Include the original native record, even fields omitted from the display.
// A difference from the browser's locale ordering must fail closed.
func nativeReviewDigest(scope planner.ReviewScope, raw jsontext.Value) (string, error) {
	data, err := json.Marshal([]any{"hypervibe-review-v1", "run", scope.ProjectID, scope.EnvironmentID, scope.PlanID, raw})
	if err != nil {
		return "", errors.New("invalid native plan")
	}
	canonical := jsontext.Value(data)
	if err := canonical.Canonicalize(); err != nil {
		return "", errors.New("cannot canonicalize approval")
	}
	sum := sha256.Sum256(canonical)
	return hex.EncodeToString(sum[:]), nil
}

func checkBrowserApproval(ctx context.Context, db *sql.DB, scope planner.ReviewScope, digest, created string) error {
	// Require the owner-bearing TypeScript table. A view or a table with
	// ambiguous duplicate approvals cannot establish who approved a plan.
	var definition string
	err := db.QueryRowContext(ctx, "SELECT sql FROM sqlite_schema WHERE name='approvals' AND type='table'").Scan(&definition)
	const schema = "CREATE TABLE approvals ( planId TEXT NOT NULL, digest TEXT NOT NULL, displayDigest TEXT NOT NULL, approvedAt TEXT NOT NULL, ownerId TEXT, PRIMARY KEY (planId, digest) )"
	if err != nil || strings.Join(strings.Fields(definition), " ") != schema {
		return errors.New("unsupported review journal")
	}
	var approved string
	err = db.QueryRowContext(ctx, `SELECT approvedAt FROM approvals WHERE planId=? AND digest=? AND ownerId=?
		AND typeof(approvedAt)='text' AND typeof(displayDigest)='text'
		AND length(displayDigest)=64 AND displayDigest NOT GLOB '*[^0-9a-f]*'`,
		scope.PlanID, digest, scope.ProjectID).Scan(&approved)
	if err != nil {
		return errors.New("missing matching approval")
	}
	start, err := recordedTime(created)
	if err != nil {
		return err
	}
	at, err := recordedTime(approved)
	now := time.Now()
	if err != nil || at.Before(start) || at.After(now) || now.Sub(start) > 24*time.Hour {
		return errors.New("approval outside the plan review period")
	}
	return nil
}
