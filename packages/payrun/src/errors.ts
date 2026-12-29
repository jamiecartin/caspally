export type PayRunErrorKind = 'not_found' | 'forbidden' | 'conflict' | 'invalid';

/** An expected refusal, with a message written for the person who tried. The API maps kind to an HTTP status. */
export class PayRunError extends Error {
  readonly kind: PayRunErrorKind;
  constructor(kind: PayRunErrorKind, message: string) {
    super(message);
    this.name = 'PayRunError';
    this.kind = kind;
  }
}

/** Who is acting. Same shape as the API's staff user. */
export interface Actor {
  id: string;
  role: 'reviewer' | 'lead' | 'finance' | 'admin';
  projectIds: string[] | 'all';
}

export const JOB_ACTOR = 'pay-run-job';
