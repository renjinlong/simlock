import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BUTTON, TOUCH, hidUsage, inputPacket } from "./simlock-touch-client.js";
import {
  androidGesture,
  createManualControls,
  extendSession,
  IDLE_MS,
} from "./simlock-manual-direct-core.mjs";

const viewport = "Viewport INTERNAL: displayId=0, logicalFrame=[0, 0, 720, 1280], isActive=[1]";
const point = (x, y) => ({ x, y, frameWidth: 404, frameHeight: 720 });

test("real-time packets keep press, motion, and release independent", () => {
  for (const type of ["begin", "move", "end"]) {
    const frame = inputPacket(TOUCH, { type, x: 0.5, y: 0.25 });
    assert.equal(frame[0], 3);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(frame.subarray(1))), {
      type,
      x: 0.5,
      y: 0.25,
    });
  }
  assert.equal(inputPacket(BUTTON, { button: "back" })[0], 4);
});

test("keyboard mapping uses HID codes and ignores unsupported keys", () => {
  assert.equal(hidUsage("KeyA"), 4);
  assert.equal(hidUsage("Digit0"), 39);
  assert.equal(hidUsage("ArrowUp"), 82);
  assert.equal(hidUsage("F5"), undefined);
});

test("tap and upward swipe map to the current Android display", () => {
  assert.deepEqual(androidGesture("tap", point(0.5, 0.5), viewport), ["tap", "360", "640"]);
  assert.deepEqual(
    androidGesture(
      "swipe",
      {
        start: point(0.5, 0.75),
        end: point(0.5, 0.25),
        durationMs: 300,
      },
      viewport,
    ),
    ["swipe", "360", "960", "360", "320", "300"],
  );
  assert.equal(
    androidGesture(
      "swipe",
      {
        start: point(0.5, 0.75),
        end: point(0.5, -1),
        durationMs: 300,
      },
      viewport,
    ),
    null,
  );
  assert.equal(androidGesture("tap", { ...point(0.5, 0.5), frameWidth: 720 }, viewport), null);
});

test("manual ownership is per device and expiry follows the latest activity", () => {
  let now = 0;
  const controls = createManualControls(() => now);
  const a = controls.reserve("dev_one", "A").session;
  assert.equal(controls.reserve("dev_one", "B").state, "occupied");
  assert.equal(controls.reserve("dev_two", "B").state, "reserved");
  controls.ready("dev_one", a);
  now = IDLE_MS - 1;
  Object.assign(a, extendSession(now));
  assert.equal(controls.release("dev_one", "B"), false);
  now += IDLE_MS - 1;
  assert.equal(controls.reserve("dev_one", "B").state, "occupied");
  now++;
  assert.equal(controls.reserve("dev_one", "B").state, "reserved");
});

test("a live controller gets a bounded reconnect window without extending its idle period", () => {
  let now = 0;
  const controls = createManualControls(() => now);
  const a = controls.reserve("dev_one", "A").session;
  assert.equal(controls.ready("dev_one", a, true), true);
  assert.equal(controls.connected("dev_one", a), true);
  now = 1000;
  controls.disconnected("dev_one", a);
  now = 8999;
  assert.equal(controls.reserve("dev_one", "B").state, "occupied");
  assert.equal(controls.connected("dev_one", a), true);
  assert.equal(a.expiresAt, IDLE_MS);
  controls.disconnected("dev_one", a);
  now = 16999;
  const b = controls.reserve("dev_one", "B");
  assert.equal(b.state, "reserved");
  assert.equal(controls.release("dev_one", "A", a), false);
  assert.equal(controls.get("dev_one"), b.session);
});

test("a manual request without a live connection is not left occupying the device", () => {
  let now = 0;
  const controls = createManualControls(() => now);
  const a = controls.reserve("dev_one", "A").session;
  controls.ready("dev_one", a, true);
  now = 25000;
  assert.equal(controls.reserve("dev_one", "B").state, "reserved");
});

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

test("console proxy authenticates viewers, blocks competing hands and never calls lease routes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mobile-crew-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const gatewayCalls = [];
  const gateway = http.createServer((request, response) => {
    gatewayCalls.push(request.url);
    if (request.url === "/v1/workers") {
      const authorized = /^(Bearer slk_viewer_[ab])$/.test(request.headers.authorization ?? "");
      response.writeHead(authorized ? 200 : 403, { "Content-Type": "application/json" });
      response.end("{}");
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end("<!doctype html><head><title>Simlock</title></head><body>Console</body>");
  });
  const gatewayPort = await listen(gateway);
  t.after(() => gateway.close());
  const socket = http.createServer();
  const port = await listen(socket);
  await new Promise((resolve, reject) =>
    socket.close((error) => (error ? reject(error) : resolve())),
  );
  const log = join(dir, "adb.log");
  const adb = join(dir, "adb");
  await writeFile(
    adb,
    `#!${process.execPath}
const {appendFileSync}=require("node:fs");
const args=process.argv.slice(2);
if(args[0]!=="-s"||args[1]!=="sample-transport"||args[2]!=="shell")process.exit(3);
if(args[3]==="getprop"&&args[4]==="ro.serialno"){console.log("FAKE-BOARD");process.exit(0);}
if(args[3]==="dumpsys"&&args[4]==="input"){console.log(${JSON.stringify(viewport)});process.exit(0);}
if(args[3]==="input"){appendFileSync(${JSON.stringify(log)},JSON.stringify(args.slice(4))+"\\n");process.exit(0);}
process.exit(4);
`,
    { mode: 0o700 },
  );
  const config = join(dir, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      gateway: `http://127.0.0.1:${gatewayPort}`,
      port,
      adb,
      devices: [{ id: "dev_sample", address: "sample-transport", serial: "FAKE-BOARD" }],
    }),
  );
  const proxy = spawn(
    process.execPath,
    [new URL("./simlock-console-proxy.mjs", import.meta.url).pathname, config],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  t.after(() => {
    if (proxy.exitCode === null) proxy.kill();
  });
  const started = once(proxy.stdout, "data");
  const failed = once(proxy, "exit").then(() => {
    throw Error("proxy failed to start");
  });
  await Promise.race([started, failed]);
  const base = `http://127.0.0.1:${port}`;
  const html = await (await fetch(base + "/fleet/sample")).text();
  assert.match(html, /\/mobile-crew-assets\/control\.js/);
  assert.equal((await fetch(base + "/mobile-crew-assets/control.js")).status, 200);
  async function request(who, route, method = "GET", body) {
    const headers = {
      "Content-Type": "application/json",
      Origin: base,
      "X-MobileCrew-Session":
        who === "a"
          ? "7bc3abb9-27d3-4f3a-9e20-139e4003e216"
          : "785fbb8a-e812-45c9-bb9e-b1d4698bd3d9",
    };
    if (who) headers.Authorization = "Bearer slk_viewer_" + who;
    const result = await fetch(base + "/mobile-crew-control/dev_sample/" + route, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await result.text();
    return { status: result.status, data: data ? JSON.parse(data) : null };
  }
  assert.equal((await request(null, "status")).status, 403);
  const first = await request("a", "sessions", "POST");
  assert.equal(first.status, 200);
  assert.equal((await request("b", "status")).data.state, "occupied");
  assert.equal((await request("b", "sessions", "POST")).data.error.code, "MANUAL_BUSY");
  assert.equal((await request("b", "tap", "POST", point(0.5, 0.5))).status, 409);
  await request("b", "sessions", "DELETE");
  assert.equal((await request("a", "status")).data.state, "controlling");
  const swipe = await request("a", "swipe", "POST", {
    start: point(0.5, 0.75),
    end: point(0.5, 0.25),
    durationMs: 300,
  });
  assert.equal(swipe.status, 200);
  assert.ok(Date.parse(swipe.data.expiresAt) > Date.parse(first.data.expiresAt));
  assert.deepEqual(JSON.parse((await readFile(log, "utf8")).trim()), [
    "swipe",
    "360",
    "960",
    "360",
    "320",
    "300",
  ]);
  await request("a", "sessions", "DELETE");
  assert.equal((await request("b", "status")).data.state, "available");
  assert.ok(gatewayCalls.every((path) => !path.includes("/lease")));
});
