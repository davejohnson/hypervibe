import { execFileSync } from 'node:child_process';

/** A local apply holds its SQLite connection for its lifetime. Linux PID namespaces can hide other holders. */
export function legacyApplyOwnerIsGone(databaseFile: string, startedAt: Date): boolean {
  if (process.platform !== 'darwin') return false;
  try {
    const options = { encoding: 'utf8', timeout: 5000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } } as const;
    const disk = execFileSync('/bin/df', ['-lP', databaseFile], options);
    if (!/^\/dev\/disk\d+\S*\s/m.test(disk)) return false;
    const pids = execFileSync('/usr/sbin/lsof', ['-nPt', '--', databaseFile], options).trim().split(/\s+/);
    if (!pids.includes(String(process.pid)) || !pids.every(pid => /^[1-9]\d*$/.test(pid))) return false;
    const rows = execFileSync('/bin/ps', ['-p', pids.join(','), '-o', 'pid=,lstart='], options).trim().split('\n');
    const holders = new Set(pids);
    for (const row of rows) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(row);
      if (!match || !holders.delete(match[1]!) || !(Date.parse(match[2] + ' UTC') > startedAt.getTime())) return false;
    }
    return holders.size === 0;
  } catch {
    return false;
  }
}
