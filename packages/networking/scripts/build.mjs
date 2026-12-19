import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const watch = process.argv.includes('--watch');

rmSync(resolve(packageRoot, 'dist'), { recursive: true, force: true });

function runVite(mode) {
  const args = ['exec', 'vite', 'build', '--mode', mode];
  if (watch) {
    args.push('--watch');
  }

  return spawn('pnpm', args, {
    cwd: packageRoot,
    stdio: 'inherit',
    env: process.env,
  });
}

function waitFor(child) {
  return new Promise((resolvePromise, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (signal) {
        reject(new Error(`vite build exited from signal ${signal}`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`vite build exited with code ${code}`));
        return;
      }
      resolvePromise();
    });
  });
}

if (watch) {
  const children = [runVite('client'), runVite('server')];
  const shutdown = () => {
    for (const child of children) {
      child.kill('SIGTERM');
    }
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await Promise.race(children.map(waitFor));
  shutdown();
  process.exit(1);
}

await waitFor(runVite('client'));
await waitFor(runVite('server'));
