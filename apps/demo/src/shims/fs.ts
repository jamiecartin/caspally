/** Stands in for node:fs in the demo. FILES is filled in by build.ts. */
declare const FILES: Record<string, string>;

export const readdirSync = (dir: string): string[] => {
  const prefix = `${dir.replace(/\/$/, '')}/`;
  return Object.keys(FILES).filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length));
};
export const readFileSync = (path: string): string => {
  const text = FILES[path];
  if (text === undefined) throw new Error(`${path} is not part of the demo.`);
  return text;
};
export const existsSync = (path: string): boolean => path in FILES;
const nothing = () => {};
export { nothing as appendFileSync, nothing as mkdirSync, nothing as writeFileSync };
