import { createHash, timingSafeEqual } from 'node:crypto';
import type { Queryable } from '@caspally/db';
import type { FastifyRequest } from 'fastify';

export type Role = 'reviewer' | 'lead' | 'finance' | 'admin';

export interface StaffUser {
  id: string;
  displayName: string;
  email: string;
  role: Role;
  /** Projects a reviewer or lead may see. Finance and admins see every project. */
  projectIds: string[] | 'all';
}

/** Identifies the staff member making a request, or returns null. */
export type AuthProvider = (req: FastifyRequest) => Promise<StaffUser | null>;

export async function loadStaff(db: Queryable, id: string): Promise<StaffUser | null> {
  const { rows } = await db.query<{ id: string; display_name: string; email: string; role: Role }>(
    `SELECT id, display_name, email, role FROM staff_users WHERE id = $1 AND active`,
    [id],
  );
  const u = rows[0];
  if (!u) return null;
  let projectIds: StaffUser['projectIds'] = 'all';
  if (u.role === 'reviewer' || u.role === 'lead') {
    projectIds = (await db.query<{ project_id: string }>(`SELECT project_id FROM staff_project_access WHERE user_id = $1`, [id])).rows.map((r) => r.project_id);
  }
  return { id: u.id, displayName: u.display_name, email: u.email, role: u.role, projectIds };
}

/**
 * Development only: trusts the X-Caspally-User header (a staff user id). Never enable in production;
 * main.ts refuses to start with it unless CASPALLY_DEV_AUTH=1 is set and NODE_ENV is not "production".
 * Production sign-in (single sign-on with multi-factor authentication) plugs in as another AuthProvider.
 */
export function devHeaderAuth(db: Queryable): AuthProvider {
  return async (req) => {
    const id = req.headers['x-caspally-user'];
    return typeof id === 'string' && id ? loadStaff(db, id) : null;
  };
}

/** Constant-time comparison of a bearer token for service-to-service calls (auto-QA, task intake). */
export function serviceTokenMatches(req: FastifyRequest, expected: string | undefined): boolean {
  if (!expected) return false;
  const header = req.headers.authorization ?? '';
  const given = header.startsWith('Bearer ') ? header.slice(7) : '';
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return given.length > 0 && timingSafeEqual(a, b);
}

export function canSeeProject(user: StaffUser, projectId: string): boolean {
  return user.projectIds === 'all' || user.projectIds.includes(projectId);
}

export function canReview(user: StaffUser): boolean {
  return user.role === 'reviewer' || user.role === 'lead' || user.role === 'admin';
}

/** A contractor signed in to the portal. Contractors and staff are separate accounts. */
export interface ContractorUser {
  id: string;
  displayName: string;
}

export type ContractorAuthProvider = (req: FastifyRequest) => Promise<ContractorUser | null>;

/**
 * Development only: trusts the X-Caspally-Contractor header (a contractor id). Same rules as devHeaderAuth.
 * Production contractor sign-in (with multi-factor authentication) is an open decision; see the README.
 */
export function devContractorAuth(db: Queryable): ContractorAuthProvider {
  return async (req) => {
    const id = req.headers['x-caspally-contractor'];
    if (typeof id !== 'string' || !id) return null;
    const { rows } = await db.query<{ id: string; display_name: string }>(`SELECT id, display_name FROM contractors WHERE id = $1`, [id]);
    const c = rows[0];
    return c ? { id: c.id, displayName: c.display_name } : null;
  };
}
