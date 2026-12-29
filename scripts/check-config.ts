/**
 * Validates every project's pay terms and reports which ones finance has signed off.
 * Usage: npm run config-check            (fails on invalid config)
 *        npm run config-check -- --require-signoff   (also fails on unsigned projects; use before go-live)
 */
import { loadProjects } from './lib/projects.ts';

const { projects, problems } = loadProjects();
if (problems.length) {
  console.error(`Project config check failed:\n${problems.join('\n')}`);
  process.exit(1);
}
const unsigned = projects.filter((p) => !p.signedOff);
console.log(`Project config check passed: ${projects.length} projects, ${projects.length - unsigned.length} signed off by finance.`);
if (unsigned.length) {
  console.log(`Waiting for finance sign-off: ${unsigned.map((p) => p.id).join(', ')}`);
  if (process.argv.includes('--require-signoff')) process.exit(1);
}
