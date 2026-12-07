import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);

export async function initializeTestPostgres(initdb: string, data: string, user: string, env = process.env): Promise<void> {
  try {
    await execute(initdb, ['-D', data, '-U', user, '--auth-local=trust', '--auth-host=reject', '--no-locale', '--no-sync'], { env });
  } catch (error) {
    if (!(error instanceof Error) || !('stderr' in error) || typeof error.stderr !== 'string' ||
        !error.stderr.includes('could not create shared memory segment: No space left on device')) throw error;
    throw new Error('Temporary PostgreSQL exhausted a system shared memory limit. Interrupted tests can leave segments behind. ' +
      'List them with ipcs -m (on macOS, ipcs -mop shows attachment counts and process IDs). ' +
      'If you identify a segment from your own interrupted test, confirm it has zero attachments and its creator has exited. ' +
      'Remove that segment with ipcrm -m <id> and rerun the tests.', { cause: error });
  }
}
