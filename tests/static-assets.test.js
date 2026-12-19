import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveStaticAsset } from "../src/api/static-assets.js";

async function withRoot(run) {
  const root = await mkdtemp(join(tmpdir(), "opengrant-static-"));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}
function response() {
  return { status: 0, headers: {}, body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = body; return body; } };
}
const send = (res, status, payload, headers) => { res.status = status; res.payload = payload; res.headers = headers || {}; return res; };

test("static asset handler serves files with security headers and HEAD semantics", async () => {
  await withRoot(async root => {
    await writeFile(join(root, "index.html"), "hello");
    const get = response();
    await serveStaticAsset({ req: { method: "GET" }, res: get, url: new URL("http://local/"), requestId: "r1", publicRoot: root, send });
    assert.equal(get.status, 200);
    assert.equal(get.body.toString(), "hello");
    assert.equal(get.headers["x-frame-options"], "DENY");
    const head = response();
    await serveStaticAsset({ req: { method: "HEAD" }, res: head, url: new URL("http://local/"), requestId: "r2", publicRoot: root, send });
    assert.equal(head.status, 200);
    assert.equal(head.body, undefined);
  });
});

test("static asset handler rejects traversal and unsupported methods", async () => {
  await withRoot(async root => {
    const traversal = response();
    await serveStaticAsset({ req: { method: "GET" }, res: traversal, url: new URL("http://local/..%2Fsecret"), requestId: "r3", publicRoot: root, send });
    assert.equal(traversal.status, 404);
    const method = response();
    await serveStaticAsset({ req: { method: "POST" }, res: method, url: new URL("http://local/"), requestId: "r4", publicRoot: root, send });
    assert.equal(method.status, 405);
    assert.equal(method.headers.allow, "GET, HEAD");
  });
});

test("static asset handler rejects symlinks escaping the public root", async () => {
  await withRoot(async root => {
    const outside = join(tmpdir(), root.split("/").pop() + "-outside-secret");
    await writeFile(outside, "private");
    try {
      await symlink(outside, join(root, "leak.txt"));
      const res = response();
      await serveStaticAsset({ req: { method: "GET" }, res, url: new URL("http://local/leak.txt"), requestId: "r5", publicRoot: root, send });
      assert.equal(res.status, 404);
    } finally {
      await rm(outside, { force: true });
    }
  });
});
