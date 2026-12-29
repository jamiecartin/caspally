/**
 * License policy: MIT or another permissive open-source license for every dependency. No copyleft.
 * Anything not on this list needs a recorded exception in license-exceptions.json.
 */
export const APPROVED = new Set(['MIT', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'Apache-2.0', 'PostgreSQL']);

const COPYLEFT = /^(A?GPL|LGPL|MPL|EPL|EUPL|CDDL|CPL|OSL|SSPL|CC-BY-SA|CC-BY-NC)/i;

export function isCopyleft(id: string): boolean {
  return COPYLEFT.test(id);
}

/**
 * Evaluates an SPDX expression such as "MIT", "(MIT OR GPL-3.0)" or "Apache-2.0 AND BSD-3-Clause".
 * OR passes if any side passes; AND passes only if both pass. WITH exceptions are treated as the base license.
 */
export function spdxAllowed(expression: string, allowed: Set<string> = APPROVED): boolean {
  const tokens = expression.replace(/\(/g, ' ( ').replace(/\)/g, ' ) ').trim().split(/\s+/).filter(Boolean);
  let i = 0;
  const peek = (): string | undefined => tokens[i];
  const primary = (): boolean => {
    const t = tokens[i++];
    if (t === undefined) throw new Error(`incomplete license expression "${expression}"`);
    if (t === '(') {
      const v = orExpr();
      if (tokens[i++] !== ')') throw new Error(`unbalanced parentheses in "${expression}"`);
      return v;
    }
    if (peek() === 'WITH') i += 2;
    return allowed.has(t.replace(/\+$/, ''));
  };
  const andExpr = (): boolean => {
    let v = primary();
    while (peek() === 'AND') {
      i++;
      const r = primary();
      v = v && r;
    }
    return v;
  };
  const orExpr = (): boolean => {
    let v = andExpr();
    while (peek() === 'OR') {
      i++;
      const r = andExpr();
      v = v || r;
    }
    return v;
  };
  const result = orExpr();
  if (i !== tokens.length) throw new Error(`unexpected "${tokens[i]}" in license expression "${expression}"`);
  return result;
}

/** Reads the license from a package.json, including the older object and array forms. */
export function licenseOf(pkg: Record<string, unknown>): string | undefined {
  const l = pkg.license;
  if (typeof l === 'string') return l;
  if (l && typeof l === 'object' && typeof (l as { type?: unknown }).type === 'string') return (l as { type: string }).type;
  const ls = pkg.licenses;
  if (Array.isArray(ls) && ls.length) {
    const types = ls.map((x) => (typeof x === 'string' ? x : (x as { type?: string }).type)).filter((x): x is string => !!x);
    return types.length ? `(${types.join(' OR ')})` : undefined;
  }
  return undefined;
}
