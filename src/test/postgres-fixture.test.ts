import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { initializeTestPostgres } from './postgres-fixture.js';

async function failInitdb(stderr: string) {
  const directory = await mkdtemp(join(tmpdir(), 'hv-initdb-test-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const initdb = join(directory, 'initdb');
  await writeFile(initdb, '#!/bin/sh\necho "$FIXTURE_ERROR" >&2\nexit 1\n', { mode: 0o700 });
  return initializeTestPostgres(initdb, join(directory, 'data'), 'test_admin', { ...process.env, FIXTURE_ERROR: stderr });
}

it('explains how to identify an abandoned test segment when initdb exhausts shared memory', async () => {
  const stderr = 'FATAL:  could not create shared memory segment: No space left on device';
  await expect(failInitdb(stderr)).rejects.toMatchObject({
    message: expect.stringMatching(/ipcs -m.*your own interrupted test.*zero attachments.*creator has exited.*ipcrm -m <id>/),
    cause: { stderr: stderr + '\n' },
  });
});

it('preserves a disk-space error writing data files', async () => {
  const stderr = 'could not write file "base/1/123": No space left on device';
  await expect(failInitdb(stderr)).rejects.toMatchObject({ stderr: stderr + '\n', message: expect.stringContaining(stderr) });
});
