import { expect, it } from 'vitest';
import { serviceStillTurningOn } from '../project-setup-executor.js';

// The error Google returned on 2026-12-01 when a new project's image store was created seconds after its service was turned on.
const denied = `google_artifact_registry_repository.release_images_us_central1: Error creating Repository: googleapi: Error 403: Permission 'artifactregistry.repositories.create' denied on resource '//artifactregistry.googleapis.com/projects/hv-app/locations/us-central1' (or it may not exist). "reason": "IAM_PERMISSION_DENIED"`;

it('explains a permission error that follows turning a service on, and says the setup continues', () => {
  const hint = serviceStillTurningOn(denied, ['google_project_service.artifactregistry_googleapis_com', 'google_artifact_registry_repository.release_images_us_central1']);
  expect(hint).toContain('Your access is not the problem.');
  expect(hint).toContain('preview the setup again and confirm it');
});

it('adds nothing when no service was turned on, or the failure is not about permission', () => {
  expect(serviceStillTurningOn(denied, ['google_artifact_registry_repository.release_images_us_central1'])).toBe('');
  expect(serviceStillTurningOn('Error 409: the repository already exists', ['google_project_service.artifactregistry_googleapis_com'])).toBe('');
});
