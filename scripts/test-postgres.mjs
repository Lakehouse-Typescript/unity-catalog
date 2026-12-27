import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const bin = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim();
const socket = mkdtempSync(join(tmpdir(), 'unity-postgres-'));
const dir = join(socket, 'cluster');
const pg = (tool, ...args) => execFileSync(join(bin, tool), args, { stdio: 'inherit' });
let running = false;
try {
  pg('initdb', '-D', dir, '-U', 'catalog', '-A', 'trust', '--no-locale', '--encoding=UTF8', '--no-sync');
  pg('pg_ctl', '-D', dir, '-l', join(socket, 'log'), '-o', `-h '' -k '${socket}' -F`, '-w', 'start');
  running = true;
  const url = new URL('postgresql://catalog@localhost/postgres');
  url.searchParams.set('host', socket);
  const result = spawnSync(process.execPath, ['--test', 'test/*.test.mjs'], {
    stdio: 'inherit',
    env: { ...process.env, UC_TEST_DATABASE: url.href },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  if (running) pg('pg_ctl', '-D', dir, '-m', 'fast', '-w', 'stop');
  rmSync(socket, { recursive: true, force: true });
}
