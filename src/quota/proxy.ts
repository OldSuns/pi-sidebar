import { execFile, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { once } from "node:events";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { win32 } from "node:path";
import { addAbortSignal, Readable } from "node:stream";
import { connect } from "node:tls";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

type ProxyMode = "host" | "env" | "system" | "bypass" | "direct";
export type QuotaFetch = typeof fetch & {
  proxySummary?: () => string | undefined;
  clearProxyState?: () => void;
};

interface ProxyRuntime {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
  readonly baseFetch: typeof fetch;
  readonly execFile?: (file: string, args: string[], options: ExecFileOptionsWithStringEncoding,
    callback: (error: Error | null, stdout: string) => void) => void;
  /** Only the isolated loopback tests supply a trust anchor. */
  readonly ca?: string;
}

interface ParsedProxy { readonly url: URL; readonly basicAuth?: string; }

const INTERNET_SETTINGS = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const TUNNEL_PROTOCOLS = new Set(["http:", "https:"]);
const HOST_PROTOCOLS = new Set(["http:", "https:", "socks:", "socks5:"]);
const DECODERS = { gzip: createGunzip, "x-gzip": createGunzip, deflate: createInflate, br: createBrotliDecompress } as const;
const failure = () => new Error("Quota request failed");

function normalizeHost(hostname: string): string {
  const clean = hostname.replace(/^\[(.+)\]$/, "$1").toLowerCase();
  return clean.length > 1 && clean.endsWith(".") ? clean.slice(0, -1) : clean;
}

function splitHostPort(entry: string): [string, number | undefined] {
  const ipv6 = /^\[(.+?)\](?::(\d+))?$/.exec(entry);
  if (ipv6) return [ipv6[1], ipv6[2] === undefined ? undefined : Number(ipv6[2])];
  const single = entry.indexOf(":") === entry.lastIndexOf(":") ? /^(.+):(\d+)$/.exec(entry) : null;
  return single ? [single[1], Number(single[2])] : [entry, undefined];
}

/** Match NO_PROXY rules consistently with Node/Undici EnvHttpProxyAgent (wildcards, ports, trailing dots). */
export function matchesNoProxy(target: URL, env: Readonly<Record<string, string | undefined>>): boolean {
  const list = env.no_proxy ?? env.NO_PROXY;
  if (!list) return false;
  const host = normalizeHost(target.hostname);
  const port = Number(target.port) || (target.protocol === "http:" ? 80 : 443);
  for (const entry of list.split(/[,\s]+/)) {
    if (!entry) continue;
    const [entryHost, entryPort] = splitHostPort(entry);
    const pattern = entryHost.replace(/^\*?\./, "").replace(/^(.+)\.$/, "$1").toLowerCase();
    if (!pattern) continue;
    // Match Undici EnvHttpProxyAgent: port 0 is treated as any port, and ".*" normalizes to "*".
    if (entryPort && entryPort !== port) continue;
    if (pattern === "*") return true;
    if (!entry.startsWith("*") && host === pattern) return true;
    if (!isIP(pattern) && host.endsWith("." + pattern)) return true;
  }
  return false;
}

/** Match Windows Internet Settings ProxyOverride rules (<local>, exact hosts, .suffix, and '*' wildcards). */
export function matchesProxyOverride(target: URL, list: string | undefined): boolean {
  const host = normalizeHost(target.hostname);
  const port = Number(target.port) || 443;
  for (const raw of list?.toLowerCase().split(/[,;\s]+/) ?? []) {
    if (!raw) continue;
    if (raw === "<local>" && !host.includes(".") && !host.includes(":")) return true;
    const [pattern, entryPort] = splitHostPort(raw);
    if (!pattern || (entryPort !== undefined && entryPort !== port)) continue;
    if (pattern === host || (pattern.startsWith(".") && (host === pattern.slice(1) || host.endsWith(pattern)))) return true;
    if (!pattern.includes("*")) continue;
    const parts = pattern.split("*");
    if (!host.startsWith(parts[0]) || !host.endsWith(parts.at(-1)!)) continue;
    let pos = parts[0].length;
    let ok = true;
    for (let i = 1; i < parts.length - 1; i++) {
      const at = host.indexOf(parts[i], pos);
      if (at < 0) { ok = false; break; }
      pos = at + parts[i].length;
    }
    if (ok && pos <= host.length - parts.at(-1)!.length) return true;
  }
  return false;
}

/** Validate proxy URL and decoded credentials before any network connection (SEC-3a). */
function parseProxy(value: string, protocols = TUNNEL_PROTOCOLS): ParsedProxy {
  const trimmed = value.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) throw failure();
  const address = trimmed.includes("://") ? trimmed : "http://" + trimmed;
  if (!URL.canParse(address)) throw failure();
  const url = new URL(address);
  if (!protocols.has(url.protocol) || url.port === "0" || (url.pathname !== "" && url.pathname !== "/") || url.search || url.hash) throw failure();
  if (!url.username && !url.password) return { url };
  const user = decodeURIComponent(url.username);
  const pass = decodeURIComponent(url.password);
  if (/[\r\n\0]/.test(user) || /[\r\n\0]/.test(pass)) throw failure();
  return { url, basicAuth: "Basic " + Buffer.from(`${user}:${pass}`).toString("base64") };
}

export function windowsProxy(output: string, target: URL): URL | "direct" | "bypass" {
  const route = parseWindowsProxy(output, target);
  return typeof route === "string" ? route : route.url;
}

function parseWindowsProxy(output: string, target: URL): ParsedProxy | "direct" | "bypass" {
  const enabledLine = /^[ \t]*ProxyEnable\b(.*)$/im.exec(output)?.[1];
  if (enabledLine === undefined) return "direct";
  const flag = Number(/^[ \t]+REG_DWORD[ \t]+(0x[\da-f]+|\d+)[ \t]*$/i.exec(enabledLine)?.[1]);
  if (!Number.isInteger(flag) || flag > 0xffffffff) throw failure();
  if (flag === 0) return "direct";
  if (matchesProxyOverride(target, /^[ \t]*ProxyOverride[ \t]+REG_SZ[ \t]+(.*)$/im.exec(output)?.[1])) return "bypass";
  const server = /^[ \t]*ProxyServer[ \t]+REG_SZ[ \t]+(.*)$/im.exec(output)?.[1] ?? "";
  const routes = new Map<string, string>();
  // WinINet accepts space- or semicolon-separated entries. Only a bare address is a default.
  // Keep an empty "https=" distinct from the next protocol entry.
  const entry = /([a-z][\w+.-]*)\s*=\s*((?![\w+.-]+\s*=)[^;\s]+)?|([^;\s]+)/gi;
  for (const [, protocol, address, bare] of server.matchAll(entry)) {
    routes.set(protocol?.toLowerCase() ?? "", address ?? bare ?? "");
  }
  const route = routes.get("https") ?? routes.get("");
  if (route !== undefined) return parseProxy(route);
  if (!routes.size || [...routes.keys()].some((key) => key.startsWith("socks"))) throw failure();
  return "direct";
}

function readRegistry(runtime: ProxyRuntime, signal?: AbortSignal): Promise<string> {
  const root = runtime.env.SystemRoot || runtime.env.SYSTEMROOT || "C:\\Windows";
  if (!/^[a-z]:\\/i.test(root)) throw failure();
  return new Promise((resolve, reject) => {
    (runtime.execFile ?? execFile)(win32.join(root, "System32", "reg.exe"), ["query", INTERNET_SETTINGS], {
      encoding: "utf8", env: { SystemRoot: root }, shell: false, windowsHide: true, timeout: 1500, signal,
    }, (error, stdout) => (error ? reject(failure()) : resolve(stdout)));
  });
}

/** Pi handles HTTP(S)_PROXY. Only look up other routes for actual quota requests (SEC-3a). */
export function createQuotaFetch(runtime: ProxyRuntime): QuotaFetch {
  const routes = new Map<string, ProxyMode>();
  const fetchImpl: QuotaFetch = async (input, init) => {
    try {
      const target = new URL(input instanceof Request ? input.url : input);
      if (target.protocol !== "https:") throw failure();
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      signal?.throwIfAborted();
      const { env } = runtime;
      const delegate = (mode: ProxyMode) => { routes.set(target.origin, mode); return runtime.baseFetch(input, init); };
      const noProxy = matchesNoProxy(target, env);
      const hostProxy = (env.https_proxy ?? env.HTTPS_PROXY) || (env.http_proxy ?? env.HTTP_PROXY);
      if (hostProxy) {
        if (noProxy) return await delegate("bypass");
        routes.set(target.origin, "host");
        // Reject decoded CR/LF/NUL credentials while preserving Pi's HTTP(S)/SOCKS5 host proxy support (SEC-3a).
        parseProxy(hostProxy, HOST_PROTOCOLS);
        return await delegate("host");
      }
      if (noProxy) return await delegate("bypass");
      const all = env.all_proxy ?? env.ALL_PROXY;
      let proxy: ParsedProxy;
      if (all?.trim()) {
        routes.set(target.origin, "env");
        proxy = parseProxy(all);
      } else if (runtime.platform === "win32") {
        routes.set(target.origin, "system");
        const output = await readRegistry(runtime, signal);
        signal?.throwIfAborted();
        const route = parseWindowsProxy(output, target);
        if (typeof route === "string") return await delegate(route);
        proxy = route;
      } else return await delegate("direct");
      return await tunnel(proxy, target, new Request(input, init), runtime.ca);
    } catch {
      // URL parsing, subprocess and transport errors may all include sensitive values.
      throw failure();
    }
  };
  fetchImpl.proxySummary = () => (routes.size > 0 ? [...new Set(routes.values())].sort().join(", ") : undefined);
  fetchImpl.clearProxyState = () => { routes.clear(); };
  return fetchImpl;
}

async function tunnel({ url: proxy, basicAuth }: ParsedProxy, target: URL, request: Request, ca?: string): Promise<Response> {
  const { signal } = request;
  const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
  signal.throwIfAborted();
  const authority = `${target.hostname}:${target.port || "443"}`;
  const hostname = proxy.hostname.replace(/^\[|\]$/g, "");
  const setup = (proxy.protocol === "https:" ? httpsRequest : httpRequest)({
    // HTTPS proxies authenticate as their own host, independent of the CONNECT Host header.
    hostname, servername: isIP(hostname) ? "" : hostname, port: proxy.port || undefined, method: "CONNECT",
    path: authority, headers: { Host: authority, ...(basicAuth ? { "Proxy-Authorization": basicAuth } : {}) },
    agent: false, signal, ca, rejectUnauthorized: true,
  });
  const connected = once(setup, "connect");
  setup.end();
  const [response, socket, head] = await connected;
  try {
    signal.throwIfAborted();
    if (!(response.statusCode >= 200 && response.statusCode < 300) || head.length) throw failure();
    const tls = addAbortSignal(signal, connect({ socket, servername: target.hostname, rejectUnauthorized: true, ca }));
    await once(tls, "secureConnect");
    signal.throwIfAborted();
    // Omit agent: false here so Node 24+ honors createConnection for the verified tunnel.
    const origin = httpsRequest({
      hostname: target.hostname, port: target.port || 443, path: target.pathname + target.search, method: request.method,
      headers: { ...Object.fromEntries(request.headers), "accept-encoding": "identity" }, signal, createConnection: () => tls,
    });
    origin.on("error", () => tls.destroy());
    const pending = once(origin, "response");
    origin.end(body);
    return webResponse((await pending)[0]);
  } catch {
    socket.destroy();
    throw failure();
  }
}

function webResponse(message: IncomingMessage): Response {
  const status = message.statusCode!;
  if (status >= 300 && status < 400) { message.destroy(); throw failure(); }
  const headers = new Headers();
  for (const [key, value] of Object.entries(message.headers)) {
    if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    else if (value !== undefined) headers.set(key, value);
  }
  // Non-2xx and no-content responses discard bodies (preserving 401/429/503 and Retry-After even on zstd).
  if (status < 200 || status >= 400 || status === 204 || status === 205) {
    message.destroy();
    return new Response(null, { status, headers });
  }
  const encoding = headers.get("content-encoding")?.trim().toLowerCase();
  let source: Readable = message;
  if (encoding && encoding !== "identity") {
    const createDecoder = DECODERS[encoding as keyof typeof DECODERS];
    if (!createDecoder) { message.destroy(); throw failure(); }
    const decoder = createDecoder();
    headers.delete("content-encoding");
    headers.delete("content-length");
    message.on("error", () => decoder.destroy(failure()));
    source = message.pipe(decoder);
  }
  const reader = Readable.toWeb(source, { strategy: { highWaterMark: 1 } }).getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      try {
        const { done, value } = await reader.read();
        if (done) ctrl.close();
        else ctrl.enqueue(value);
      } catch { message.destroy(); ctrl.error(failure()); }
    },
    cancel: () => { message.destroy(); return reader.cancel().catch(() => {}); },
  }, { highWaterMark: 0 });
  return new Response(body, { status, headers });
}
