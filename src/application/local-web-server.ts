import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { listenForSignInCallback } from '../utils/sign-in-callback.js';

export interface LocalWebRequest {
  readonly port: number;
  readonly origin: string;
  readonly allowedOrigins: readonly string[];
  readonly method: string;
  readonly url: URL;
  readonly rawUrl: string;
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  /** True when the request came from another site (blocks iframes, subresources, and cross-site POSTs while allowing top-level GET links). */
  isForeignRequest(): boolean;
  /** True when a POST came from this exact loopback origin (or the browser's same-origin fetch marker when Origin is omitted/null). */
  isSameOriginPost(): boolean;
  /** True only when the Origin header matches one of the allowed loopback origins verbatim. */
  hasExactOrigin(): boolean;
  /** Reads a URL-encoded form body up to maxBytes, returning undefined when malformed or oversized. */
  readForm(maxBytes?: number): Promise<URLSearchParams | undefined>;
  sendHtml(body: string, csp: string, status?: number, extraHeaders?: Record<string, string>): void;
  sendJson(body: unknown, status?: number): void;
  sendRedirect(location: string, status?: number): void;
  sendStatus(status: number, headers?: Record<string, string>): void;
}

export interface LocalWebServerOptions {
  port: number;
  /** Also accept http://localhost:<port> Host/Origin (required by Azure Entra's registered CLI redirect URI). */
  allowLocalhost?: boolean;
  referrerPolicy?: 'no-referrer' | 'same-origin';
  /** Fallback text returned on unhandled handler exceptions. */
  errorMessage?: string;
  /** Return true if the route handled the request; returning false sends 404. */
  handle: (ctx: LocalWebRequest) => Promise<void> | void;
}

export interface LocalWebServer {
  readonly port: number;
  readonly origin: string;
  close(): Promise<void>;
}

const DEFAULT_MAX_FORM_BYTES = 8192;

function allowedHostsFor(port: number, allowLocalhost: boolean): string[] {
  return allowLocalhost ? [`127.0.0.1:${port}`, `localhost:${port}`] : [`127.0.0.1:${port}`];
}

function isForeign(request: IncomingMessage, allowedOrigins: readonly string[]): boolean {
  if (request.headers.origin !== undefined && !allowedOrigins.includes(request.headers.origin)) return true;
  const site = request.headers['sec-fetch-site'];
  if (site !== 'cross-site' && site !== 'same-site') return false;
  return request.method !== 'GET' || request.headers['sec-fetch-mode'] !== 'navigate'
    || request.headers['sec-fetch-dest'] !== 'document';
}

function isSameOrigin(request: IncomingMessage, allowedOrigins: readonly string[]): boolean {
  if (request.headers.origin !== undefined && allowedOrigins.includes(request.headers.origin)) return true;
  return (request.headers.origin === undefined || request.headers.origin === 'null')
    && request.headers['sec-fetch-site'] === 'same-origin';
}

async function readUrlEncodedForm(request: IncomingMessage, maxBytes: number): Promise<URLSearchParams | undefined> {
  const contentType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
  if (contentType && contentType !== 'application/x-www-form-urlencoded') return undefined;
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buf.length;
    if (size > maxBytes) { request.resume(); return undefined; }
    parts.push(buf);
  }
  return new URLSearchParams(Buffer.concat(parts).toString('utf8'));
}

/**
 * Shared hardened loopback HTTP server used by both the persistent local review
 * daemon and in-process interactive task pages (approvals, secret collection,
 * secret reveal, and cloud browser sign-in).
 */
export async function startLocalWebServer(options: LocalWebServerOptions): Promise<LocalWebServer> {
  const allowLocalhost = options.allowLocalhost === true;
  const referrerPolicy = options.referrerPolicy ?? 'no-referrer';
  const errorMessage = options.errorMessage ?? 'Hypervibe could not complete this local request.';

  const server: Server = createServer({ requestTimeout: 10_000, headersTimeout: 10_000 }, (request, response) => {
    const address = server.address() as AddressInfo | null;
    if (!address) { response.writeHead(503).end(); return; }
    const port = address.port;
    const hosts = allowedHostsFor(port, allowLocalhost);
    const allowedOrigins = hosts.map((host) => `http://${host}`);
    const origin = `http://127.0.0.1:${port}`;

    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', referrerPolicy);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');

    if (!hosts.includes(request.headers.host ?? '')) {
      response.writeHead(421).end();
      return;
    }

    const rawUrl = request.url ?? '/';
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, origin);
    } catch {
      response.writeHead(400).end();
      return;
    }

    const ctx: LocalWebRequest = {
      port,
      origin,
      allowedOrigins,
      method: request.method ?? 'GET',
      url: parsedUrl,
      rawUrl,
      request,
      response,
      isForeignRequest: () => isForeign(request, allowedOrigins),
      isSameOriginPost: () => isSameOrigin(request, allowedOrigins),
      hasExactOrigin: () => request.headers.origin !== undefined && allowedOrigins.includes(request.headers.origin),
      readForm: (maxBytes = DEFAULT_MAX_FORM_BYTES) => readUrlEncodedForm(request, maxBytes),
      sendHtml: (body, csp, status = 200, extraHeaders) => {
        response.setHeader('Content-Security-Policy', csp);
        if (extraHeaders) {
          for (const [key, value] of Object.entries(extraHeaders)) response.setHeader(key, value);
        }
        response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }).end(body);
      },
      sendJson: (body, status = 200) => {
        response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      },
      sendRedirect: (location, status = 302) => {
        response.writeHead(status, { Location: location, 'Cache-Control': 'no-store' }).end();
      },
      sendStatus: (status, headers) => {
        response.writeHead(status, headers).end();
      },
    };

    void Promise.resolve(options.handle(ctx)).catch(() => {
      if (!response.headersSent) {
        response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      response.end(errorMessage);
    });
  });

  if (options.port === 0) {
    const port = await listenForSignInCallback(server);
    if (port === undefined) {
      throw new Error('Hypervibe could not listen on 127.0.0.1 for this local page.');
    }
  } else {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
  }

  const port = (server.address() as AddressInfo).port;
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}

// ---------------------------------------------------------------- Shared in-process interactive task host (127.0.0.1-only)

export interface LocalTaskRoute {
  referrerPolicy?: 'no-referrer' | 'same-origin';
  /** Return true when this route owns the incoming path. */
  matches: (url: URL, method: string) => boolean;
  handle: (ctx: LocalWebRequest) => Promise<void> | void;
}

export interface MountedTaskRoute {
  readonly port: number;
  readonly origin: string;
  dispose(): void;
}

interface SharedTaskHost {
  server: LocalWebServer;
  routes: Set<LocalTaskRoute>;
}

let sharedHost: SharedTaskHost | undefined;
let startingShared: Promise<SharedTaskHost> | undefined;

function createHostServer(routes: Set<LocalTaskRoute>): Promise<LocalWebServer> {
  return startLocalWebServer({
    port: 0,
    allowLocalhost: false,
    referrerPolicy: 'same-origin',
    handle: async (ctx) => {
      for (const route of routes) {
        if (!route.matches(ctx.url, ctx.method)) continue;
        if (route.referrerPolicy) ctx.response.setHeader('Referrer-Policy', route.referrerPolicy);
        await route.handle(ctx);
        return;
      }
      ctx.sendStatus(404);
    },
  });
}

async function ensureSharedTaskHost(): Promise<SharedTaskHost> {
  if (sharedHost) return sharedHost;
  if (!startingShared) {
    const routes = new Set<LocalTaskRoute>();
    startingShared = createHostServer(routes).then((server) => {
      const host: SharedTaskHost = { server, routes };
      sharedHost = host;
      startingShared = undefined;
      return host;
    }).catch((error) => {
      startingShared = undefined;
      throw error;
    });
  }
  return startingShared;
}

/**
 * Mounts an in-process 127.0.0.1 interactive task route (credential paste,
 * multi-secret collection, or secret reveal) onto Hypervibe's shared local task
 * server. When all active routes dispose, the listener closes cleanly.
 */
export async function mountLocalTaskRoute(route: LocalTaskRoute): Promise<MountedTaskRoute> {
  const host = await ensureSharedTaskHost();
  host.routes.add(route);
  let disposed = false;
  return {
    port: host.server.port,
    origin: host.server.origin,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      host.routes.delete(route);
      if (host.routes.size === 0 && sharedHost === host) {
        sharedHost = undefined;
        void host.server.close();
      }
    },
  };
}

/** Test hook: tear down the shared interactive task server between tests. */
export function resetLocalTaskHostForTests(): void {
  const host = sharedHost;
  sharedHost = undefined;
  startingShared = undefined;
  if (host) {
    host.routes.clear();
    void host.server.close();
  }
}
