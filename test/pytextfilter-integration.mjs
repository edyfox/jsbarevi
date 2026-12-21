// Integration test against the REAL pyTextFilter server code (not a stub).
//
// It starts three copies on spare ports with `sed` as the "editor", so nothing
// opens a GUI and the developer's own session is untouched:
//   1. cors off  -> proves why `:e` defaults to the proxy (OPTIONS is 501)
//   2. cors on   -> proves the server's own opt-in lets a page talk directly
//   3. wildcard  -> proves one allow-list entry can admit any localhost port
//
// The CORS support is pyTextFilter's OWN (upstream since 2026-11), so nothing here
// patches the server: only the `cors` config key changes.
//
// Skipped when ~/workspace/pytextfilter is not present.

import { request } from "node:http";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PTF = path.join(os.homedir(), "workspace/pytextfilter");
const HERE = path.dirname(new URL(import.meta.url).pathname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!fs.existsSync(path.join(PTF, "pytextfilter.py"))) {
  console.log("SKIP: pyTextFilter not found at " + PTF);
  process.exit(0);
}

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`  ${ok ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m"} ${name}${ok ? "" : `\n       got  ${JSON.stringify(got)}\n       want ${JSON.stringify(want)}`}`);
  ok ? pass++ : fail++;
};

const http = (opts, body) => new Promise((resolve) => {
  const req = request({ timeout: 8000, ...opts }, (res) => {
    const out = [];
    res.on("data", (c) => out.push(c));
    res.on("end", () => resolve({
      status: res.statusCode,
      text: Buffer.concat(out).toString("utf8"),
      headers: res.headers,
    }));
  });
  req.on("error", (e) => resolve({ status: "error", text: e.message, headers: {} }));
  req.on("timeout", () => { req.destroy(); resolve({ status: "timeout", text: "", headers: {} }); });
  req.end(body);
});

/** Copy pyTextFilter into a temp dir, set `cors` in its config, run it. */
async function startServer({ cors, port }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jsbarevi-ptf-"));
  const tmpdir = path.join(dir, "tmp");
  fs.mkdirSync(tmpdir);
  for (const f of ["pytextfilter.py", "filename_filter.py"]) {
    fs.copyFileSync(path.join(PTF, f), path.join(dir, f));
  }
  // `cors` is true, falsy, or an allow-list of origin patterns (a wildcard is allowed).
  const corsValue = cors === true ? "True" : Array.isArray(cors) ? JSON.stringify(cors) : "";
  fs.writeFileSync(path.join(dir, "config.py"), `
config = {
  "server": {"interface": "127.0.0.1", "port": ${port}${corsValue ? `, "cors": ${corsValue}` : ""}},
  "environment": {"tmpdir": ${JSON.stringify(tmpdir)}, "editor": ["sed", "-i", "s/hello/HELLO/", "%s"]},
}
`);
  let err = "";
  const child = spawn("python3", [path.join(dir, "pytextfilter.py")], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  child.stderr.on("data", (d) => { err += d; });

  const ready = await (async () => {
    const t0 = Date.now();
    while (Date.now() - t0 < 6000) {
      const r = await http({ host: "127.0.0.1", port, path: "/", method: "GET" });
      if (r.status === 200) return true;
      await sleep(150);
    }
    return false;
  })();
  if (!ready) throw new Error(`pyTextFilter did not start on ${port}\n${err}`);
  return { child, dir, port };
}

// Pick the three ports BELOW Linux's ephemeral range (32768-60999): a port in that range can
// be held by any outgoing connection on the machine, which is how the 1.0.0 release gate failed
// twice on "Address already in use" while a browser was open.
const portFree = (port) => new Promise((resolve) => {
  const s = createServer();
  s.once("error", () => resolve(false));
  s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
});
async function pickBasePort() {
  for (let attempt = 0; attempt < 50; attempt++) {
    const base = 15000 + Math.floor(Math.random() * 9000);
    const free = await Promise.all([base, base + 500, base + 1000].map(portFree));
    if (free.every(Boolean)) return base;
  }
  throw new Error("could not find three free ports for pyTextFilter");
}
const p1 = await pickBasePort();
const p2 = p1 + 500;
const p3 = p1 + 1000;

// ------------------------------------------------------------- cors disabled
console.log("\n\x1b[1mstock pyTextFilter (cors off): why :e defaults to the proxy\x1b[0m");
{
  const srv = await startServer({ cors: false, port: p1 });
  const proxyPort = p1 + 1000;
  const proxy = spawn(process.execPath, [path.join(HERE, "..", "tools/dev-server.mjs"), "--port", String(proxyPort), "--editor", `127.0.0.1:${p1}`], { stdio: "ignore" });
  try {
    for (let i = 0; i < 40; i++) {
      const r = await http({ host: "127.0.0.1", port: proxyPort, path: "/edit", method: "GET" });
      if (r.status === 200) break;
      await sleep(150);
    }
    const viaProxy = await http(
      { host: "127.0.0.1", port: proxyPort, path: "/edit?url=https%3A%2F%2Fexample.test%2Fp", method: "POST",
        headers: { "content-type": "text/plain;charset=utf-8" } },
      "hello world",
    );
    check("the proxy reaches pyTextFilter and returns its edit", viaProxy.text, "HELLO world");
    check("status is 200", viaProxy.status, 200);

    // With `cors` unset the server behaves like a stock one: OPTIONS answers 501 and no
    // CORS header is sent, so a page cannot use it directly and `:e` needs the proxy.
    const options = await http({ host: "127.0.0.1", port: p1, path: "/", method: "OPTIONS",
      headers: { Origin: "http://127.0.0.1:8080", "Access-Control-Request-Method": "POST" } });
    check("cors off: OPTIONS answers 501 — hence the proxy", options.status, 501);
    check("...and sends no CORS header", options.headers["access-control-allow-origin"], undefined);
  } finally {
    proxy.kill("SIGKILL");
    srv.child.kill("SIGKILL");
  }
}

// ------------------------------------------------------------------- cors on
console.log("\n\x1b[1mpyTextFilter with cors enabled: a page can talk to it directly\x1b[0m");
{
  const srv = await startServer({ cors: true, port: p2 });
  try {
    const pre = await http({
      host: "127.0.0.1", port: p2, path: "/", method: "OPTIONS",
      headers: { Origin: "http://127.0.0.1:8080", "Access-Control-Request-Method": "POST" },
    });
    check("OPTIONS answers 204 instead of 501", pre.status, 204);
    check("the preflight echoes the page origin", pre.headers["access-control-allow-origin"], "http://127.0.0.1:8080");
    check("the preflight allows the headers we may send", /content-type/i.test(pre.headers["access-control-allow-headers"] || ""), true);
    // The transport sends X-Edit-Token when a session carries one, so the
    // preflight has to list it or the request is refused before it is sent.
    check("...including the edit token the transport may send", /x-edit-token/i.test(pre.headers["access-control-allow-headers"] || ""), true);

    const direct = await http(
      { host: "127.0.0.1", port: p2, path: "/", method: "POST",
        headers: { "content-type": "text/plain;charset=utf-8", Origin: "http://127.0.0.1:8080" } },
      "hello world",
    );
    check("a page can POST directly and read the result", direct.text, "HELLO world");
    check("the POST response is readable cross-origin", direct.headers["access-control-allow-origin"], "http://127.0.0.1:8080");
    check("the status is still 200", direct.status, 200);
  } finally {
    srv.child.kill("SIGKILL");
  }
}

// ------------------------------------------------- wildcard allow-list
console.log("\n\x1b[1mCORS with a wildcard port: http://localhost:*\x1b[0m");
{
  // A dev server picks a port per project, so an allow-list of exact origins is
  // useless for localhost: the entry has to say "any port on this host". Hosts are
  // still not aliased — 127.0.0.1 and localhost are different origins (and on
  // ChromeOS not even the same network path), so a wildcard on one must not admit
  // the other.
  const srv = await startServer({ cors: ["http://localhost:*"], port: p3 });
  try {
    const pre = (origin) => http({
      host: "127.0.0.1", port: p3, path: "/", method: "OPTIONS",
      headers: { Origin: origin, "Access-Control-Request-Method": "POST" },
    });
    const anyPort = await pre("http://localhost:31416");
    check("a port wildcard admits any port", anyPort.status, 204);
    check("...and echoes that exact origin", anyPort.headers["access-control-allow-origin"], "http://localhost:31416");

    const defaultPort = await pre("http://localhost");
    check("...including the default port a browser omits",
      defaultPort.headers["access-control-allow-origin"], "http://localhost");

    const otherHost = await pre("http://127.0.0.1:31416");
    check("...but does NOT alias localhost to 127.0.0.1 (ChromeOS disagrees too)",
      otherHost.headers["access-control-allow-origin"], undefined);

    const unrelated = await pre("http://evil.test:31416");
    check("...nor admit an unrelated origin", unrelated.headers["access-control-allow-origin"], undefined);

    const post = await http({
      host: "127.0.0.1", port: p3, path: "/", method: "POST",
      headers: { "content-type": "text/plain;charset=utf-8", Origin: "http://localhost:5173" },
    }, "hello world");
    check("a POST from a wildcarded port is readable", post.headers["access-control-allow-origin"], "http://localhost:5173");
    check("...and still edits", post.text, "HELLO world");
  } finally {
    srv.child.kill("SIGKILL");
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
