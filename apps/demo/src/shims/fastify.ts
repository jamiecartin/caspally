/**
 * Stands in for Fastify in the demo, so the API's real routes can answer inside the page. It covers
 * what those routes use: path parameters, query defaults, one preHandler, and reply.code/header/send.
 * It does not check request bodies against their schemas, which the real server does.
 */
type Schema = { properties?: Record<string, { type?: string; default?: unknown }> };
interface Options {
  preHandler?: Handler;
  schema?: { querystring?: Schema };
}
export interface Req {
  params: Record<string, string>;
  query: Record<string, unknown>;
  body: unknown;
  headers: Record<string, string>;
}
type Handler = (req: Req, reply: Reply) => unknown;
interface Route {
  method: string;
  pattern: RegExp;
  names: string[];
  options: Options;
  handler: Handler;
}

class Reply {
  status = 200;
  headers: Record<string, string> = {};
  sent = false;
  payload: unknown;
  code(status: number) {
    this.status = status;
    return this;
  }
  header(name: string, value: string) {
    this.headers[name] = value;
    return this;
  }
  send(payload: unknown) {
    this.sent = true;
    this.payload = payload;
    return this;
  }
}

/** Fills in defaults and turns numbers in the address into numbers, as Fastify does from the schema. */
function readQuery(search: URLSearchParams, schema?: Schema): Record<string, unknown> {
  const query: Record<string, unknown> = Object.fromEntries(search);
  for (const [name, rule] of Object.entries(schema?.properties ?? {})) {
    if (query[name] === undefined && rule.default !== undefined) query[name] = rule.default;
    else if (query[name] !== undefined && rule.type === 'integer') query[name] = Number(query[name]);
  }
  return query;
}

export default function fastify() {
  const routes: Route[] = [];
  const add = (method: string) => (path: string, a: Options | Handler, b?: Handler) => {
    const names: string[] = [];
    const pattern = new RegExp(`^${path.replace(/\./g, '\\.').replace(/:(\w+)/g, (_, name: string) => (names.push(name), '([^/]+)'))}$`);
    routes.push({ method, pattern, names, options: b ? (a as Options) : {}, handler: b ?? (a as Handler) });
  };

  return {
    get: add('GET'),
    post: add('POST'),
    put: add('PUT'),
    /** Answers one request, in place of a network connection. */
    async handle(url: URL, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Response> {
      const method = init.method ?? 'GET';
      const json = (status: number, payload: unknown) => new Response(JSON.stringify(payload ?? null), { status, headers: { 'content-type': 'application/json' } });
      for (const route of routes) {
        const match = route.method === method && route.pattern.exec(url.pathname);
        if (!match) continue;
        const req: Req = {
          params: Object.fromEntries(route.names.map((name, i) => [name, decodeURIComponent(match[i + 1] as string)])),
          query: readQuery(url.searchParams, route.options.schema?.querystring),
          body: init.body ? JSON.parse(init.body) : undefined,
          headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
        };
        const reply = new Reply();
        try {
          await route.options.preHandler?.(req, reply);
          const result = reply.sent ? reply : await route.handler(req, reply);
          if (!reply.sent) reply.payload = result;
        } catch (e) {
          console.error(e);
          return json(500, { error: 'Something went wrong in the demo. Reload the page to start again.' });
        }
        if (typeof reply.payload === 'string') return new Response(reply.payload, { status: reply.status, headers: reply.headers });
        return json(reply.status, reply.payload);
      }
      return json(404, { error: 'Not found.' });
    },
  };
}
