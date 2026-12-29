/**
 * Imports tasks and review history from the review spreadsheet (exported as CSV).
 * Usage: npm run import:spreadsheet -- --file reviews.csv [--map config/spreadsheet-map.json] [--dry-run] [--by your-staff-id]
 * Rows with problems are listed and skipped; fix them in the sheet and import again. Safe to re-run.
 */
import { readFileSync } from 'node:fs';
import { importSpreadsheetTasks, mapSpreadsheetRows, parseCsv, type SpreadsheetMap } from '../packages/importers/src/index.ts';
import { arg, openDb } from './lib/open-db.ts';

const file = arg('file');
if (!file) {
  console.error('Usage: npm run import:spreadsheet -- --file reviews.csv [--map config/spreadsheet-map.json] [--dry-run]');
  process.exit(2);
}
const map = JSON.parse(readFileSync(arg('map') ?? 'config/spreadsheet-map.json', 'utf8')) as SpreadsheetMap;
const { headers, rows } = parseCsv(readFileSync(file, 'utf8'));
const missing = Object.values(map.columns).filter((c) => c && !headers.includes(c));
if (missing.length) {
  console.error(`These columns from the mapping are not in the file: ${missing.join(', ')}\nColumns in the file: ${headers.join(', ')}`);
  process.exit(1);
}
const db = await openDb();
try {
  const contractors = (await db.query<{ id: string; email: string }>(`SELECT id, lower(email) AS email FROM contractors WHERE email IS NOT NULL`)).rows;
  const result = mapSpreadsheetRows(rows, map, new Map(contractors.map((c) => [c.email, c.id])));
  for (const p of result.problems) console.log(`Row ${p.row}: ${p.message}`);
  console.log(`${result.tasks.length} rows ready, ${new Set(result.problems.map((p) => p.row)).size} rows skipped.`);
  if (process.argv.includes('--dry-run')) {
    console.log('Dry run: nothing written.');
  } else {
    const s = await importSpreadsheetTasks(db, result.tasks, arg('by') ?? 'cli');
    console.log(`Tasks created: ${s.created}; already imported: ${s.skipped}; review decisions added: ${s.decisions}.`);
  }
} finally {
  await db.close();
}
