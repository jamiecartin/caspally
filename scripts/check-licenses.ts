/**
 * Fails the build if any installed dependency, or any of our own packages, is not permissively licensed.
 * Usage: npm run license-check
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { isCopyleft, licenseOf, spdxAllowed } from './lib/licenses.ts';

const root = process.cwd();
type Exception = { package: string; license: string; approvedBy: string; date: string; reason: string };
const exceptions: Exception[] = JSON.parse(readFileSync(join(root, 'license-exceptions.json'), 'utf8')).exceptions;

const problems: string[] = [];
const seen = new Set<string>();
let checked = 0;

function readPkg(dir: string): Record<string, unknown> | undefined {
  const file = join(dir, 'package.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
}

function check(dir: string, own: boolean): void {
  const pkg = readPkg(dir);
  if (!pkg || typeof pkg.name !== 'string') return;
  const id = `${pkg.name}@${String(pkg.version ?? '0.0.0')}`;
  if (seen.has(id)) return;
  seen.add(id);
  checked++;
  const license = licenseOf(pkg);
  const where = relative(root, dir) || '.';
  if (own) {
    if (license !== 'MIT') problems.push(`${where}: our own package ${pkg.name} must be MIT, found "${license ?? 'none'}"`);
    return;
  }
  if (!license) return void problems.push(`${id} (${where}): no license declared`);
  let ok: boolean;
  try {
    ok = spdxAllowed(license);
  } catch (e) {
    return void problems.push(`${id}: ${(e as Error).message}`);
  }
  if (ok) return;
  const exception = exceptions.find((x) => x.package === id);
  if (exception && !isCopyleft(exception.license)) return;
  problems.push(`${id}: license "${license}" is not approved${isCopyleft(license) ? ' (copyleft is never allowed)' : ''}`);
}

function walk(nodeModules: string): void {
  if (!existsSync(nodeModules)) return;
  for (const entry of readdirSync(nodeModules, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = join(nodeModules, entry.name);
    if (entry.name.startsWith('@')) {
      for (const scoped of readdirSync(full, { withFileTypes: true })) visit(join(full, scoped.name), scoped.isSymbolicLink());
    } else {
      visit(full, entry.isSymbolicLink());
    }
  }
}

function visit(dir: string, isLink: boolean): void {
  if (isLink) return; // workspace links are checked as our own packages
  check(dir, false);
  walk(join(dir, 'node_modules'));
}

check(root, true);
const workspaces = join(root, 'packages');
for (const name of existsSync(workspaces) ? readdirSync(workspaces) : []) check(join(workspaces, name), true);
walk(join(root, 'node_modules'));

if (problems.length) {
  console.error(`License check failed (${problems.length} problem${problems.length > 1 ? 's' : ''}):\n- ${problems.join('\n- ')}`);
  console.error('\nApproved: MIT, BSD-2-Clause, BSD-3-Clause, ISC, Apache-2.0, PostgreSQL. Others need sign-off in license-exceptions.json.');
  process.exit(1);
}
console.log(`License check passed: ${checked} packages, all permissively licensed.`);
