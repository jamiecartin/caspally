/** What the page and its background worker send each other. */
export interface Start {
  wasm: string;
  data: string;
  portalUrl: string;
}
export interface Request {
  id: number;
  path: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}
/** Moves the server's clock forward, then does the work that has become due. */
export interface Skip {
  id: number;
  skip: number;
}
/** The answer to a message, or to Start when id is 0. */
export interface Answer {
  id: number;
  status: number;
  type: string;
  body: string;
}
