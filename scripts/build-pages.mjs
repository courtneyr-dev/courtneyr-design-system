import { cpSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { composed } from '../.storybook/composed.js';
import { ROOT, WORK, checkout, run } from './lib/pages-checkout.mjs';

const DIST = join(ROOT, 'dist');

rmSync(DIST, { recursive: true, force: true });
run('npm', ['run', 'build-storybook'], ROOT);
cpSync(join(ROOT, 'storybook-static'), DIST, { recursive: true });

for (const { id, path, build } of composed.filter((entry) => entry.build)) {
  const checkoutDir = join(WORK, id);
  checkout(build, checkoutDir);
  const dir = join(checkoutDir, build.dir);
  run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], dir);
  run('npm', ['run', 'build-storybook', '--', '--output-dir', join(DIST, path)], dir);
}

console.log(`\ndist/ assembled: host at /, ${composed.filter((e) => e.build).map((e) => `${e.id} at ${e.path}`).join(', ')}`);
