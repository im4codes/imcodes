import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("main-thread fault hook always writes a completed marker without legacy timer bindings", async () => {
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const dir = await mkdtemp(join(tmpdir(), "core-lane-hook-"));
  const marker = join(dir, "block.marker");
  try {
    process.env.NODE_ENV = "test";
    const module = await import("../../../dist/src/daemon/server-link.js");
    const result = module.runCoreLaneTestBlock({ blockMs: 1, blockMarkerFile: marker, pid: 1234, logger: { warn() {}, error() {} } });
    const persisted = JSON.parse(await readFile(marker, "utf8"));
    assert.equal(persisted.pid, 1234);
    assert.equal(persisted.blockMs, 1);
    assert.equal(persisted.startedAt, result.startedAt);
    assert.equal(persisted.endedAt, result.endedAt);
    assert.ok(persisted.endedAt >= persisted.startedAt);
  } finally {
    delete process.env.NODE_ENV;
    await rm(dir, { recursive: true, force: true });
  }
});

test("Windows shim accepts only a post-spawn ServerLink connection", async () => {
  process.env.IMC_WIN_SHIM_UNIT_TEST = "1";
  try {
    const { serverLinkReadyFromLog } = await import("./windows-control-shim.mjs");
    const stale = JSON.stringify({ time: 100, msg: "ServerLink: connected" });
    const fresh = JSON.stringify({ time: 200, msg: "ServerLink: connected" });
    assert.equal(serverLinkReadyFromLog(stale, 150), false);
    assert.equal(serverLinkReadyFromLog(`${stale}\n${fresh}`, 150), true);
    assert.equal(serverLinkReadyFromLog("{not-json}", 0), false);
  } finally {
    delete process.env.IMC_WIN_SHIM_UNIT_TEST;
  }
});

test("validateServerUrl enforces HTTP(S) URL and does not leak input", async () => {
  process.env.IMC_WIN_SHIM_UNIT_TEST = "1";
  try {
    const { validateServerUrl } = await import("./windows-control-shim.mjs");
    assert.throws(() => validateServerUrl(""), /Missing required IMC_WIN_SERVER_URL/);
    assert.throws(() => validateServerUrl("not-a-url"), /Invalid IMC_WIN_SERVER_URL: must be a valid HTTP\(S\) URL/);
    assert.throws(() => validateServerUrl("ftp://127.0.0.1"), /protocol must be http: or https:/);
    assert.equal(validateServerUrl("http://127.0.0.1:21480/"), "http://127.0.0.1:21480");
    assert.equal(validateServerUrl("https://isolated-perf.example.com"), "https://isolated-perf.example.com");

    const secret = "secret_creds_token_98765";
    assert.throws(() => validateServerUrl(`http://admin:${secret}@127.0.0.1:21480`), (err) => {
      assert.ok(!err.message.includes(secret), "error must not leak secret credentials");
      return true;
    });
    assert.throws(() => validateServerUrl(`http://127.0.0.1:21480/?key=${secret}`), (err) => {
      assert.ok(!err.message.includes(secret), "error must not leak query parameters");
      return true;
    });
    assert.throws(() => validateServerUrl("not_a_valid_url_" + secret), (err) => {
      assert.ok(!err.message.includes(secret), "error must not leak raw input");
      return true;
    });
    assert.throws(() => validateServerUrl("http://127.0.0.1:21480//secondary.example.com/prefix"), /double-slash path prefix is not permitted/);
  } finally {
    delete process.env.IMC_WIN_SHIM_UNIT_TEST;
  }
});

test("buildSessionsUrl normalizes target pathname exactly equal to sessions path", async () => {
  process.env.IMC_WIN_SHIM_UNIT_TEST = "1";
  try {
    const { buildSessionsUrl } = await import("./windows-control-shim.mjs");
    const rootUrl = buildSessionsUrl("http://127.0.0.1:21480", "imc_shell_real_server");
    const parsedRoot = new URL(rootUrl);
    assert.equal(parsedRoot.pathname, "/api/server/imc_shell_real_server/sessions");
    assert.equal(parsedRoot.search, "");
    assert.equal(parsedRoot.hash, "");

    const slashUrl = buildSessionsUrl("http://127.0.0.1:21480/", "srv-bound-1");
    const parsedSlash = new URL(slashUrl);
    assert.equal(parsedSlash.pathname, "/api/server/srv-bound-1/sessions");

    const prefixUrl = buildSessionsUrl("https://example.com/prefix/", "srv-2");
    const parsedPrefix = new URL(prefixUrl);
    assert.equal(parsedPrefix.pathname, "/prefix/api/server/srv-2/sessions");
  } finally {
    delete process.env.IMC_WIN_SHIM_UNIT_TEST;
  }
});

test("sessionReady skips fetch when unconfigured and routes to target URL when configured", async () => {
  process.env.IMC_WIN_SHIM_UNIT_TEST = "1";
  try {
    const { sessionReady } = await import("./windows-control-shim.mjs");
    let fetchCalled = false;
    let requestedUrl = "";
    const stubFetch = async (url) => {
      fetchCalled = true;
      requestedUrl = String(url);
      return {
        ok: true,
        json: async () => ({ sessions: [{ name: "deck_shell_perf_brain" }] }),
      };
    };

    delete process.env.IMC_WIN_SERVER_URL;
    const unconfigured = await sessionReady({ daemonPid: 999, serverLinkReady: true, fetch: stubFetch });
    assert.equal(unconfigured, false);
    assert.equal(fetchCalled, false);

    const targetUrl = "http://127.0.0.1:21480";
    process.env.IMC_WIN_SERVER_URL = targetUrl;
    const configured = await sessionReady({ daemonPid: 999, serverLinkReady: true, fetch: stubFetch });
    assert.equal(configured, true);
    assert.equal(fetchCalled, true);
    assert.equal(new URL(requestedUrl).origin, "http://127.0.0.1:21480");
    assert.equal(new URL(requestedUrl).pathname, "/api/server/imc_shell_real_server/sessions");

    // Regular path prefix preserves configured origin
    fetchCalled = false;
    requestedUrl = "";
    const prefixConfigured = await sessionReady({
      targetUrl: "http://127.0.0.1:21480/prefix",
      daemonPid: 999,
      serverLinkReady: true,
      fetch: stubFetch,
    });
    assert.equal(prefixConfigured, true);
    assert.equal(fetchCalled, true);
    assert.equal(new URL(requestedUrl).origin, "http://127.0.0.1:21480");
    assert.equal(new URL(requestedUrl).pathname, "/prefix/api/server/imc_shell_real_server/sessions");

    // Double-slash prefix is rejected before issuing fetch request without mutating destination origin
    fetchCalled = false;
    requestedUrl = "";
    const doubleSlashConfigured = await sessionReady({
      targetUrl: "http://127.0.0.1:21480//secondary.example.com/prefix",
      daemonPid: 999,
      serverLinkReady: true,
      fetch: stubFetch,
    });
    assert.equal(doubleSlashConfigured, false);
    assert.equal(fetchCalled, false);
    assert.equal(requestedUrl, "");
  } finally {
    delete process.env.IMC_WIN_SHIM_UNIT_TEST;
    delete process.env.IMC_WIN_SERVER_URL;
  }
});
