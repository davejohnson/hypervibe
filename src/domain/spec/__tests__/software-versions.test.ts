import { describe, expect, it } from 'vitest';
import { recordedVersions, versionDisagreements } from '../software-versions.js';

describe('the versions an app records', () => {
  it('lists each kind of software by environment, with null where one is used and none is recorded', () => {
    expect(recordedVersions({
      production: { database: { engine: 'postgres', version: 18 }, cache: { version: '7.2' } },
      staging: { database: { engine: 'postgres' } },
      docs: {},
    })).toEqual({ PostgreSQL: { production: 18, staging: null }, Redis: { production: '7.2' } });
    expect(recordedVersions({ docs: {} })).toEqual({});
  });

  it('says so when environments record different versions, and treats an unrecorded one as no difference', () => {
    expect(versionDisagreements({ PostgreSQL: { production: 18, staging: 16, preview: null }, Redis: { production: '7.2', staging: '7.2' } })).toEqual([
      "This app's environments record different PostgreSQL versions (production 18, staging 16). An app should run one version: say so and propose bringing them together.",
    ]);
    expect(versionDisagreements({ PostgreSQL: { production: 18, staging: null } })).toEqual([]);
  });
});
