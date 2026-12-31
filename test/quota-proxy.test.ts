import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { createServer as createOrigin } from "node:https";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { createQuotaFetch, matchesNoProxy, matchesProxyOverride, windowsProxy } from "../src/quota/proxy.ts";
import { fetchProvider, MAX_RESPONSE_BYTES } from "../src/quota/providers.ts";

const target = new URL("https://api.example.com");
const registry = (server: string, override = "") =>
  `HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\r\n    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    ${server}\r\n    ProxyOverride    REG_SZ    ${override}`;
const unexpected = (): never => assert.fail("Unexpected request outside loopback");

// Synthetic localhost-only key and self-signed certificate, never trusted outside this test.
const key = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgmZ2kVTR1XH6pIGAm
yfYp78VPrP25d9lR0iIKfGqC3UGhRANCAAQtcQkrfgTecHdt1y7iNcux1PAzFpeM
k0makfnPw6eS9qf7rP4nFv2HDQmDWlgYeTSaR0rdYvbollyuo5KUTyzK
-----END PRIVATE KEY-----`;
const cert = `-----BEGIN CERTIFICATE-----
MIIBNzCB3aADAgECAgEBMAoGCCqGSM49BAMCMBQxEjAQBgNVBAMMCWxvY2FsaG9z
dDAgFw0yMDAxMDEwMDAwMDBaGA8yMTIwMDEwMTAwMDAwMFowFDESMBAGA1UEAwwJ
bG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAELXEJK34E3nB3bdcu
4jXLsdTwMxaXjJNJmpH5z8Onkvan+6z+Jxb9hw0Jg1pYGHk0mkdK3WL26JZcrqOS
lE8syqMeMBwwGgYDVR0RBBMwEYIJbG9jYWxob3N0hwR/AAABMAoGCCqGSM49BAMC
A0kAMEYCIQDo4aaFC35/xsYJYqgeRONogfXnMl6bV8oaXJuvbwJdmgIhALr3BktH
6/tJ1TZjNQje6b0Zx+eFrGtw8uW5oHn/6nHn
-----END CERTIFICATE-----`;

async function listen(t: TestContext, server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `127.0.0.1:${address.port}`;
}

test("Windows registry routing and ProxyOverride rules", () => {
  assert.equal(windowsProxy("ProxyEnable REG_DWORD 0x0", target), "direct");
  assert.equal(windowsProxy("", target), "direct");
  assert.equal(String(windowsProxy(registry("proxy:8080").replace("0x1", "0x2"), target)), "http://proxy:8080/");
  for (const [server, expected] of [
    ["127.0.0.1:7890", "http://127.0.0.1:7890/"],
    ["http=proxy:8080", "direct"],
    ["http=other:80 proxy:8080", "http://proxy:8080/"],
    ["http=other:80 https=secure:8080", "http://secure:8080/"],
    ["http=other:80;HTTPS=[::1]:7890;socks=ignored:1234", "http://[::1]:7890/"],
    ["https=https://secure:8080;http=fallback:80", "https://secure:8080/"],
  ]) {
    assert.equal(String(windowsProxy(registry(server).replace("0x1", "1"), target)), expected);
  }
  for (const bad of [
    "", "https=", "https=;proxy:8080", "https= http=other:80", "http=127.0.0.1:7890;socks=ignored:1234", "socks=only:1234",
    "socks5=127.0.0.1:1080", "proxy:not-a-port", "socks5://proxy:1080", "http://u%0D%0A:p@127.0.0.1:7890",
  ]) {
    assert.throws(() => windowsProxy(registry(bad), target), { message: "Quota request failed" });
  }
  for (const badEnable of ["ProxyEnable    REG_SZ    1", "ProxyEnable    REG_DWORD", "ProxyEnable REG_DWORD 0x100000000"]) {
    assert.throws(() => windowsProxy(`${badEnable}\r\n    ProxyServer    REG_SZ    127.0.0.1:7890`, target));
  }
  assert.equal(windowsProxy(registry("proxy:8080", "<local>;api.*.com"), target), "bypass");
  assert.equal(windowsProxy(registry("proxy:8080", "<local>"), new URL("https://intranet")), "bypass");
  assert.equal(String(windowsProxy(registry("proxy:8080", "example.com"), target)), "http://proxy:8080/");
  for (const p of ["*", ".ExAmPle.Com", "api.example.com", "unused;API.EXAMPLE.COM:443", "*.example.com"]) assert.ok(matchesProxyOverride(target, p), p);
  for (const p of [".ample.com", "example.com", "api.example.com:80", "<local>", "api.example.com.evil"]) assert.equal(matchesProxyOverride(target, p), false, p);
});

test("NO_PROXY aligns with Undici wildcards, ports, trailing dots and lowercase precedence", () => {
  for (const [url, env, expected] of [
    ["https://api.github.com/copilot_internal/user", { NO_PROXY: "github.com" }, true],
    ["https://github.com/", { NO_PROXY: "github.com." }, true],
    ["https://api.github.com./", { NO_PROXY: "github.com" }, true],
    ["https://chatgpt.com/backend-api/wham/usage", { NO_PROXY: "*.chatgpt.com" }, false],
    ["https://api.chatgpt.com/", { NO_PROXY: "*.chatgpt.com" }, true],
    ["https://api.example.com", { NO_PROXY: "*:443" }, true],
    ["https://api.example.com", { NO_PROXY: "*:0" }, true],
    ["https://api.example.com", { NO_PROXY: ".*" }, true],
    ["https://api.example.com", { NO_PROXY: "*:80" }, false],
    ["https://api.example.com:8443", { NO_PROXY: "*:443" }, false],
    ["https://api.example.com", { NO_PROXY: "*", no_proxy: "other.com" }, false],
    ["https://api.example.com", { NO_PROXY: "ample.com" }, false],
    ["https://example.com:8443", { NO_PROXY: "example.com:8443" }, true],
  ] as const) {
    assert.equal(matchesNoProxy(new URL(url), env), expected, `${url} ${JSON.stringify(env)}`);
  }
});

test("host delegation, mixed-origin summary, credential validation and fail-closed inputs", async () => {
  for (const [platform, env, mode] of [
    ["win32", { HTTPS_PROXY: "http://127.0.0.1:7890", ALL_PROXY: "socks5://ignored" }, "host"],
    ["win32", { HTTPS_PROXY: "socks5://127.0.0.1:7890" }, "host"],
    ["win32", { HTTPS_PROXY: "socks://127.0.0.1:7890" }, "host"],
    ["win32", { NO_PROXY: "*", no_proxy: "other", HTTPS_PROXY: "http://127.0.0.1:7890" }, "host"],
    ["win32", { NO_PROXY: "*", HTTPS_PROXY: "http://127.0.0.1:7890" }, "bypass"],
    ["win32", { NO_PROXY: "example.com", ALL_PROXY: "socks5://ignored" }, "bypass"],
    ["linux", {}, "direct"],
  ] as const) {
    const response = new Response("fixture");
    const fetchImpl = createQuotaFetch({ platform, env, execFile: unexpected, baseFetch: async () => response });
    assert.equal(fetchImpl.proxySummary?.(), undefined);
    assert.equal(await fetchImpl(target), response);
    assert.equal(fetchImpl.proxySummary?.(), mode);
  }

  const mixed = createQuotaFetch({
    platform: "win32", env: { HTTPS_PROXY: "http://127.0.0.1:7890", NO_PROXY: "github.com" },
    execFile: unexpected, baseFetch: async () => new Response("ok"),
  });
  await mixed("https://api.anthropic.com/api/oauth/usage");
  await mixed("https://api.github.com/copilot_internal/user");
  assert.equal(mixed.proxySummary?.(), "bypass, host");
  mixed.clearProxyState?.();
  assert.equal(mixed.proxySummary?.(), undefined);

  for (const env of [
    { HTTPS_PROXY: "http://u%0D:p@127.0.0.1:7890" },
    { HTTPS_PROXY: "socks5://u%0D:p@127.0.0.1:7890" },
    { https_proxy: "", HTTP_PROXY: "http://u:p%00@127.0.0.1:7890" },
    { ALL_PROXY: "socks5://secret" },
    { ALL_PROXY: "http://user%0D%0A:pass@127.0.0.1:7890" },
    { ALL_PROXY: "http://%ZZ:pass@127.0.0.1:7890" },
    { ALL_PROXY: "" },
  ] as const) {
    let calls = 0;
    const fetchImpl = createQuotaFetch({
      platform: "win32", env, baseFetch: async () => { calls++; return new Response(); },
      execFile: (_f, _a, _o, cb) => cb(new Error("secret"), ""),
    });
    await assert.rejects(fetchImpl(target), { message: "Quota request failed" });
    await assert.rejects(fetchImpl("http://localhost"), { message: "Quota request failed" });
    assert.equal(calls, 0);
  }
});

test("Win32 isolated registry per request, proxy 407 and HTTPS proxy TLS identity", async (t) => {
  const httpProxy = createServer();
  const address = await listen(t, httpProxy);
  const signal = AbortSignal.timeout(3000);
  let reads = 0;
  let connections = 0;
  httpProxy.on("connect", (req, socket) => {
    connections++;
    assert.equal(req.url, "api.anthropic.com:443");
    assert.equal(req.headers.authorization, undefined);
    socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
  });
  const fetchImpl = createQuotaFetch({
    platform: "win32", env: { SystemRoot: "D:\\Windows", SECRET: "secret" }, baseFetch: async () => new Response("direct"),
    execFile: (file, args, opts, cb) => {
      assert.equal(file, "D:\\Windows\\System32\\reg.exe");
      assert.deepEqual(args, ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"]);
      assert.deepEqual(opts.env, { SystemRoot: "D:\\Windows" });
      assert.equal(opts.signal, signal);
      assert.equal(opts.shell, false);
      assert.equal(opts.windowsHide, true);
      cb(null, ++reads === 1 ? registry(address) : "ProxyEnable REG_DWORD 0x0");
    },
  });
  assert.deepEqual(await fetchProvider({ id: "claude", token: "secret" }, { fetchImpl, signal, now: Date.now }), { kind: "error", code: "network" });
  assert.equal(fetchImpl.proxySummary?.(), "system");
  assert.equal(connections, 1);
  assert.equal(await (await fetchImpl(target, { signal })).text(), "direct");
  assert.equal(fetchImpl.proxySummary?.(), "direct, system");
  assert.equal(reads, 2);

  const httpsProxy = createOrigin({ key, cert });
  const httpsAddr = await listen(t, httpsProxy);
  let connected = false;
  httpsProxy.on("connect", (req, socket) => { connected = true; assert.equal(req.url, "api.example.com:443"); socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n"); });
  await assert.rejects(createQuotaFetch({ platform: "linux", env: { ALL_PROXY: `https://${httpsAddr}` }, baseFetch: unexpected, ca: cert })(target, { signal }), { message: "Quota request failed" });
  assert.ok(connected);
});

test("CONNECT tunnel isolates credentials, decompresses gzip, bounds bytes, preserves zstd errors and aborts", async (t) => {
  const proxy = createServer();
  const address = await listen(t, proxy);
  const origin = createOrigin({ key, cert }, async (req, res) => {
    assert.equal(req.headers["proxy-authorization"], undefined);
    if (req.url === "/redirect") return res.writeHead(302, { Location: "https://localhost/" }).end();
    if (req.url === "/empty") return res.writeHead(204).end();
    if (req.url === "/pending") return res.write("first");
    if (req.url === "/gzip-ok") {
      const gz = gzipSync(JSON.stringify({ five_hour: { utilization: 18 } }));
      return res.writeHead(200, { "Content-Encoding": "gzip", "Content-Length": String(gz.byteLength) }).end(gz);
    }
    if (req.url === "/gzip-bomb") {
      // Valid Claude usage JSON so rejection proves the 256 KiB decompressed limit rather than schema mismatch.
      const gz = gzipSync(JSON.stringify({ five_hour: { utilization: 18 }, pad: "a".repeat(MAX_RESPONSE_BYTES + 1024) }));
      return res.writeHead(200, { "Content-Encoding": "gzip", "Content-Length": String(gz.byteLength) }).end(gz);
    }
    if (req.url === "/zstd-429") return res.writeHead(429, { "Content-Encoding": "zstd", "Retry-After": "3600" }).end("ignored");
    if (req.url === "/zstd-503") return res.writeHead(503, { "Content-Encoding": "zstd", "Retry-After": "120" }).end("ignored");
    if (req.url === "/zstd-401") return res.writeHead(401, { "Content-Encoding": "zstd" }).end("ignored");
    assert.equal(req.method, "POST");
    assert.equal(req.headers.authorization, "Bearer fixture");
    let data = "";
    for await (const chunk of req) data += chunk;
    assert.equal(data, "payload");
    res.writeHead(200, { "Content-Length": "2" }).end("ok");
  });
  let connectStatus = "200 Connection Established";
  proxy.on("connect", (req, socket) => {
    assert.equal(req.url, "localhost:443");
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers["proxy-authorization"], "Basic " + Buffer.from("user:p@ss").toString("base64"));
    socket.write("HTTP/1.1 " + connectStatus + "\r\n\r\n");
    origin.emit("connection", socket);
  });
  const runtime = { platform: "win32", env: { ALL_PROXY: `http://user:p%40ss@${address}` }, baseFetch: unexpected, execFile: unexpected } as const;
  const signal = AbortSignal.timeout(5000);
  await assert.rejects(createQuotaFetch(runtime)("https://localhost/", { signal }), { message: "Quota request failed" });
  const fetchImpl = createQuotaFetch({ ...runtime, ca: cert });
  const post = await fetchImpl("https://localhost/quota?x=1", { signal, method: "POST", headers: { Authorization: "Bearer fixture" }, body: "payload" });
  assert.equal(fetchImpl.proxySummary?.(), "env");
  assert.equal(await post.text(), "ok");
  await assert.rejects(fetchImpl("https://localhost/redirect", { signal }), { message: "Quota request failed" });
  assert.equal((await fetchImpl("https://localhost/empty", { signal })).body, null);

  connectStatus = "201 Created"; // RFC 9110 §9.3.6: any 2xx establishes the tunnel.
  const gzRes = await fetchImpl("https://localhost/gzip-ok", { signal });
  assert.equal(gzRes.headers.get("content-encoding"), null);
  assert.equal(gzRes.headers.get("content-length"), null);
  assert.deepEqual(await gzRes.json(), { five_hour: { utilization: 18 } });
  for (const [path, expected] of [
    ["/gzip-bomb", { kind: "error", code: "invalid-response" }],
    ["/zstd-429", { kind: "error", code: "rate-limited", status: 429, retryAfterMs: 3_600_000 }],
    ["/zstd-503", { kind: "error", code: "http", status: 503, retryAfterMs: 120_000 }],
    ["/zstd-401", { kind: "unauthorized" }],
  ] as const) {
    assert.deepEqual(await fetchProvider({ id: "claude", token: "fixture" }, { fetchImpl: (_u, init) => fetchImpl(`https://localhost${path}`, init), signal, now: Date.now }), expected, path);
  }

  const abort = new AbortController();
  const reader = (await fetchImpl("https://localhost/pending", { signal: AbortSignal.any([abort.signal, signal]) })).body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "first");
  abort.abort();
  await assert.rejects(reader.read(), { message: "Quota request failed" });
});

test("abort tears down pending CONNECT and incomplete TLS handshakes", { timeout: 5000 }, async (t) => {
  for (const handshake of [false, true]) {
    const proxy = createServer();
    const address = await listen(t, proxy);
    const abort = new AbortController();
    const closed = new Promise<void>((resolve) => {
      proxy.on("connect", (_req, socket) => {
        socket.once("end", () => socket.end());
        socket.once("close", () => resolve());
        socket.resume();
        if (handshake) { socket.once("data", () => abort.abort()); socket.write("HTTP/1.1 200 Connection Established\r\n\r\n"); }
        else abort.abort();
      });
    });
    await assert.rejects(createQuotaFetch({ platform: "linux", env: { all_proxy: address }, baseFetch: unexpected })(target, { signal: abort.signal }), { message: "Quota request failed" });
    await closed;
  }
});
