import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseProjectConfig, ProjectConfigError, type ParsedProject } from '../../packages/pay-engine/src/index.ts';

/** Loads and validates every config/projects/*.json. Collects all problems before failing. */
export function loadProjects(dir = join(process.cwd(), 'config', 'projects')): { projects: ParsedProject[]; problems: string[] } {
  const projects: ParsedProject[] = [];
  const problems: string[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    const path = join(dir, file);
    try {
      const parsed = parseProjectConfig(JSON.parse(readFileSync(path, 'utf8')), file);
      if (`${parsed.id}.json` !== basename(file)) problems.push(`${file}: file name must match the project id ("${parsed.id}.json")`);
      projects.push(parsed);
    } catch (e) {
      problems.push(e instanceof ProjectConfigError ? e.message : `${file}: ${(e as Error).message}`);
    }
  }
  return { projects, problems };
}
