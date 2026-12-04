import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const WORK = join(ROOT, '.pages-work');

export function run(cmd, args, cwd) {
  console.log('$ ' + [cmd, ...args].join(' ') + ' (in ' + (relative(ROOT, cwd) || '.') + ')');
  execFileSync(cmd, args, { cwd, stdio: 'inherit' });
}

function head(cwd) {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
}

export function checkout({ repo, sha }, into) {
  if (existsSync(join(into, '.git')) && head(into) === sha) {
    const changed = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: into, encoding: 'utf8' });
    if (changed) throw new Error('Pinned checkout has tracked changes: ' + into);
    return;
  }
  rmSync(into, { recursive: true, force: true });
  mkdirSync(into, { recursive: true });
  run('git', ['init', '--quiet'], into);
  run('git', ['fetch', '--quiet', '--depth', '1', 'https://github.com/' + repo + '.git', sha], into);
  run('git', ['checkout', '--quiet', 'FETCH_HEAD'], into);
  if (head(into) !== sha) throw new Error('Fetched checkout does not match ' + sha);
}
