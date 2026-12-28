import type { IncomingMessage } from 'node:http';
import os from 'node:os';

/**
 * Keeps other websites out.
 *
 * A browser lets any page it shows talk to 127.0.0.1, so "only on localhost" is no
 * protection by itself: a site the user opens could drive /ws/pty or the POST API. So:
 * - `Host` must name this computer (or its tunnel): stops DNS rebinding.
 * - `Origin`, which browsers send on WebSocket upgrades, posts and cross-origin fetches,
 *   must be this app: a page on this computer must also use this server's port. Non-browser
 *   clients (curl, scripts) send none and are let through.
 * - API calls must come from this app's own pages (`Sec-Fetch-Site: same-origin`, or `none`
 *   for a typed URL). That also stops other people's tunnels: every *.devtunnels.ms host is
 *   the same "site", so their pages count as same-site, not cross-site.
 * - Changing API calls must be JSON: forms and `text/plain` posts can't be.
 */
export interface RequestGuardOptions {
  /** Extra host names to allow, e.g. a reverse proxy's (`--allow-host`, HERDR_WEB_ALLOWED_HOSTS). */
  extraHosts?: string[];
  /** Host names of this server's own tunnels. Matched exactly: other people's tunnels share the domain. */
  getTunnelHosts?: () => string[];
  /** The port this server listens on: pages on this computer must use it. */
  getServerPort?: () => number | null | undefined;
  /** Other ports this computer's pages may use, e.g. the Vite dev server (HERDR_WEB_DEV_ORIGIN_PORTS). */
  devOriginPorts?: number[];
  /** This computer's names and addresses (tests pass their own). */
  getLocalNames?: () => string[];
}

export type GuardVerdict = { ok: true } | { ok: false; status: number; reason: string };

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const JSON_CONTENT_TYPE_RE = /^application\/(?:[\w.+-]+\+)?json\s*(?:;|$)/i;
const OTHER_SITE = 'Requests from other websites are not allowed.';

/** `[::1]:7681` → `::1`, `Example.COM.:80` → `example.com`; null when it isn't a host. */
export function hostnameFromHostHeader(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;
  let host: string;
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end < 0) return null;
    const rest = trimmed.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return null;
    host = trimmed.slice(1, end);
    if (!/^[0-9a-f:.]+$/.test(host)) return null;
  } else {
    const match = /^([a-z0-9._-]+)(?::\d{1,5})?$/.exec(trimmed);
    if (!match) return null;
    host = match[1];
  }
  host = host.replace(/\.$/, '');
  return host || null;
}

/** The host name and port of a web Origin; null for `null`, other schemes or junk. */
export function parseOrigin(value: string): { hostname: string; port: number } | null {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const hostname = hostnameFromHostHeader(url.host);
    if (!hostname) return null;
    const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
    return { hostname, port };
  } catch {
    return null;
  }
}

/** `https://Box.example:8443` → `box.example`. */
export function hostnameFromOrigin(value: string): string | null {
  return parseOrigin(value)?.hostname ?? null;
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || /^127(?:\.\d{1,3}){3}$/.test(host) || host === '::1' || host === '0:0:0:0:0:0:0:1') {
    return true;
  }
  // IPv4-mapped loopback, dotted or as browsers write it (::ffff:7f00:1).
  return /^::ffff:127(?:\.\d{1,3}){3}$/.test(host) || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(host);
}

function defaultLocalNames(): string[] {
  const names = [os.hostname()];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const info of entries ?? []) names.push(info.address);
  }
  return names;
}

function normalizeLocalName(name: string): string {
  // Interface addresses may carry an IPv6 zone (`fe80::1%12`); browsers never send one.
  return name.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.$/, '');
}

export function parseHostList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((h) => {
      const value = h.trim();
      if (!value) return '';
      return (/^https?:\/\//i.test(value) ? hostnameFromOrigin(value) : hostnameFromHostHeader(value)) ?? '';
    })
    .filter(Boolean);
}

export function parsePortList(raw: string | undefined): number[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((p) => Number(p.trim()))
    .filter((p) => Number.isInteger(p) && p > 0 && p < 65536);
}

export function createRequestGuard(options: RequestGuardOptions = {}) {
  const extraHosts = new Set((options.extraHosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean));
  const devOriginPorts = new Set(options.devOriginPorts ?? []);
  const getLocalNames = options.getLocalNames ?? defaultLocalNames;

  function isOwnTunnel(host: string): boolean {
    return (options.getTunnelHosts?.() ?? []).some((h) => h.toLowerCase() === host);
  }

  function isLocalName(host: string): boolean {
    return isLoopbackHostname(host) || getLocalNames().some((name) => normalizeLocalName(name) === host);
  }

  /** Host names this server answers to. */
  function isAllowedHostname(hostname: string): boolean {
    const host = hostname.toLowerCase();
    if (!host) return false;
    return extraHosts.has(host) || isOwnTunnel(host) || isLocalName(host);
  }

  /** Pages allowed to use the API: this server's own, its tunnel, or an --allow-host proxy. */
  function isAllowedOrigin(originHeader: string): boolean {
    const origin = parseOrigin(originHeader);
    if (!origin) return false;
    if (extraHosts.has(origin.hostname) || isOwnTunnel(origin.hostname)) return true;
    if (!isLocalName(origin.hostname)) return false;
    // Another app on this computer (a local web server, a notebook) must not count as this one.
    const serverPort = options.getServerPort?.();
    return origin.port === serverPort || devOriginPorts.has(origin.port);
  }

  function check(req: IncomingMessage, kind: 'http' | 'upgrade', pathname: string): GuardVerdict {
    const hostHeader = req.headers.host;
    if (hostHeader !== undefined) {
      const host = hostnameFromHostHeader(hostHeader);
      if (!host || !isAllowedHostname(host)) {
        return { ok: false, status: 403, reason: 'Unknown host. Add it with --allow-host if you use a proxy.' };
      }
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const isApi = kind === 'upgrade' || pathname.startsWith('/api/') ||
      pathname.startsWith('/ws/') || pathname.startsWith('/apps/');
    const originHeader = req.headers.origin;
    if (originHeader !== undefined && (isApi || !SAFE_METHODS.has(method)) && !isAllowedOrigin(originHeader)) {
      return { ok: false, status: 403, reason: OTHER_SITE };
    }

    // Only this app's own pages (or a typed URL) may use the API; duplicates don't count.
    const fetchSite = req.headers['sec-fetch-site'];
    if (isApi && fetchSite !== undefined) {
      const site = String(fetchSite).trim().toLowerCase();
      if (site !== 'same-origin' && site !== 'none') {
        return { ok: false, status: 403, reason: OTHER_SITE };
      }
    }

    if (kind === 'http' && pathname.startsWith('/api/') && !SAFE_METHODS.has(method)) {
      const contentType = String(req.headers['content-type'] ?? '');
      if (!JSON_CONTENT_TYPE_RE.test(contentType)) {
        return { ok: false, status: 415, reason: 'Send JSON (Content-Type: application/json).' };
      }
    }

    return { ok: true };
  }

  return { isAllowedHostname, isAllowedOrigin, check };
}

export type RequestGuard = ReturnType<typeof createRequestGuard>;
