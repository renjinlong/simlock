import http from "node:http";
import { createHash } from "node:crypto";
import { execFile as exec } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { installLiveInput, loadLiveInput } from "./simlock-live-input.mjs";
import {
  androidGesture,
  createManualControls,
  extendSession,
} from "./simlock-manual-direct-core.mjs";

const execFile = promisify(exec);
const configPath = process.argv[2];
if (!configPath) throw new Error("Supply a local JSON configuration as the first argument");
const config = JSON.parse(readFileSync(configPath, "utf8"));
const origin = new URL(config.gateway ?? "http://127.0.0.1:4700");
if (
  origin.protocol !== "http:" ||
  origin.hostname !== "127.0.0.1" ||
  origin.pathname !== "/" ||
  origin.search ||
  origin.hash ||
  origin.username ||
  origin.password
) {
  throw new Error("The Simlock gateway must be an HTTP loopback origin");
}
const port = config.port ?? 4701;
if (!Number.isInteger(port) || port < 1 || port > 65535 || port === Number(origin.port || 80)) {
  throw new Error("Choose a valid port distinct from the gateway port");
}
const adb = config.adb ?? "adb";
if (typeof adb !== "string" || !(adb === "adb" || adb.startsWith("/"))) {
  throw new Error("The ADB command must be adb or an absolute file path");
}
const native = await loadLiveInput(config.simlockDist, adb);
if (!Array.isArray(config.devices) || !config.devices.length) {
  throw new Error("Declare one or more Android devices");
}
const devices = new Map();
for (const device of config.devices) {
  if (
    !device ||
    typeof device.id !== "string" ||
    typeof device.address !== "string" ||
    typeof device.serial !== "string" ||
    !/^dev_[A-Za-z0-9-]{1,128}$/.test(device.id) ||
    !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,120}$/.test(device.address) ||
    !/^[A-Za-z0-9_.:-]{1,128}$/.test(device.serial)
  ) {
    throw new Error("Each device needs a valid Simlock ID, ADB address and Android serial");
  }
  if (devices.has(device.id) || [...devices.values()].some((d) => d.address === device.address)) {
    throw new Error("Each Simlock ID and ADB address must be unique");
  }
  devices.set(device.id, { address: device.address, serial: device.serial });
}
const assets = new Map([
  [
    "/mobile-crew-assets/control.js",
    {
      type: "text/javascript; charset=utf-8",
      body: readFileSync(new URL("./simlock-fleet-control.js", import.meta.url)),
    },
  ],
  [
    "/mobile-crew-assets/simlock-touch-client.js",
    {
      type: "text/javascript; charset=utf-8",
      body: readFileSync(new URL("./simlock-touch-client.js", import.meta.url)),
    },
  ],
  [
    "/mobile-crew-assets/control.css",
    {
      type: "text/css; charset=utf-8",
      body: readFileSync(new URL("./simlock-manual-inline.css", import.meta.url)),
    },
  ],
]);
const tags = `<link rel="stylesheet" href="/mobile-crew-assets/control.css">
<script type="module" src="/mobile-crew-assets/control.js"></script>`;

const manualControls = createManualControls(),
  busy = new Set();
setInterval(() => manualControls.clearExpired(), 15000).unref();

function sameBrowser(req) {
  return (
    /^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host ?? "") &&
    req.headers.origin === "http://" + req.headers.host
  );
}
function writeJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}
function error(res, status, message, code) {
  writeJson(res, status, { error: { message, code } });
}
async function canView(token) {
  const result = await fetch(new URL("/v1/workers", origin), {
    headers: { Authorization: "Bearer " + token },
    signal: AbortSignal.timeout(4000),
  });
  if (result.body) await result.body.cancel();
  return result.ok;
}
async function readGesture(req) {
  const n = Number(req.headers["content-length"]);
  if (!Number.isInteger(n) || n < 2 || n > 512) return null;
  let value = "";
  for await (const part of req) {
    value += part;
    if (Buffer.byteLength(value) > 512) return null;
  }
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}
async function android(device, args, timeout = 3500) {
  return (
    await execFile(adb, ["-s", device.address, "shell", ...args], {
      timeout,
      maxBuffer: 512 * 1024,
    })
  ).stdout;
}
async function confirmIdentity(device) {
  const serial = (
    await android(device, ["getprop", "ro.serialno"]).catch(async () => {
      if (!device.address.includes(":")) throw Error("USB device is not reachable");
      await execFile(adb, ["connect", device.address], { timeout: 3500, maxBuffer: 16384 });
      return android(device, ["getprop", "ro.serialno"]);
    })
  ).trim();
  if (serial !== device.serial) throw Error("device identity mismatch");
}
async function sendGesture(req, res, device, id, session, kind) {
  const payload = await readGesture(req);
  if (!payload) {
    error(res, 400, "手势数据无效");
    return;
  }
  if (busy.has(id)) {
    error(res, 429, "上一次操作还在处理");
    return;
  }
  busy.add(id);
  try {
    await confirmIdentity(device);
    const display = await android(device, ["dumpsys", "input"]);
    const gesture = androidGesture(kind, payload, display);
    if (!gesture) {
      error(res, 409, "画面尺寸或方向已变化，或手势无效");
      return;
    }
    if (manualControls.get(id) !== session) {
      error(res, 409, "手动控制已结束");
      return;
    }
    await android(device, ["input", ...gesture], 5000);
    if (manualControls.get(id) !== session) {
      error(res, 409, "手动控制已结束");
      return;
    }
    Object.assign(session, extendSession(Date.now()));
    writeJson(res, 200, { expiresAt: new Date(session.expiresAt).toISOString() });
  } catch {
    error(res, 503, "Android 未确认操作成功，请检查设备是否在线");
  } finally {
    busy.delete(id);
  }
}
function occupied(res) {
  return error(res, 409, "有人正在手动控制", "MANUAL_BUSY");
}
function controlState(id, key) {
  const session = manualControls.get(id);
  if (!session) return busy.has(id) ? "occupied" : "available";
  if (session.owner !== key) return "occupied";
  return session.starting ? "starting" : "controlling";
}
function reportStatus({ res, id, key }) {
  writeJson(res, 200, { enabled: true, state: controlState(id, key), liveInput: !!native });
}
async function confirmClaim(device, id, key, session) {
  try {
    await confirmIdentity(device);
    return manualControls.ready(id, session, !!native);
  } catch {
    manualControls.release(id, key, session);
    return null;
  }
}
async function startSession({ req, res, device, id, key }) {
  req.resume();
  if (busy.has(id) && !manualControls.get(id)) return occupied(res);
  const claim = manualControls.reserve(id, key);
  if (claim.state === "occupied") return occupied(res);
  if (claim.state === "starting") return error(res, 409, "正在连接手动控制", "MANUAL_STARTING");
  if (claim.state === "reserved") {
    const ready = await confirmClaim(device, id, key, claim.session);
    if (ready === null) return error(res, 503, "设备暂时不可连接");
    if (!ready) return error(res, 409, "本次手动控制已结束", "MANUAL_ENDED");
  }
  writeJson(res, 200, { expiresAt: new Date(claim.session.expiresAt).toISOString() });
}
function stopSession({ req, res, id, key }) {
  req.resume();
  manualControls.release(id, key);
  res.writeHead(204).end();
}
async function gestureRequest({ req, res, device, id, key, kind }) {
  const session = manualControls.get(id);
  if (session?.owner === key && !session.starting) {
    await sendGesture(req, res, device, id, session, kind);
    return;
  }
  req.resume();
  if (session && session.owner !== key) return occupied(res);
  error(res, 409, "手动控制已超时，请重新开始", "MANUAL_ENDED");
}
const manualOperations = new Map([
  ["GET/status", reportStatus],
  ["POST/sessions", startSession],
  ["DELETE/sessions", stopSession],
  ["POST/tap", gestureRequest],
  ["POST/swipe", gestureRequest],
]);
async function ownerKey(token, browser, id) {
  if (
    !/^slk_[A-Za-z0-9_-]{1,250}$/.test(token ?? "") ||
    !/^[a-f0-9-]{36}$/.test(browser ?? "") ||
    !(await canView(token))
  )
    return null;
  return createHash("sha256")
    .update(token + "\n" + browser + "\n" + id)
    .digest("hex");
}
function browserKey(req, id) {
  const token = req.headers.authorization?.match(/^Bearer (slk_[A-Za-z0-9_-]+)$/)?.[1];
  return ownerKey(token, req.headers["x-mobilecrew-session"], id);
}
async function authorizeLive(req, id, token, browser) {
  const device = devices.get(id);
  if (!device || !sameBrowser(req)) return null;
  const owner = await ownerKey(token, browser, id);
  const session = manualControls.get(id);
  if (!owner || session?.owner !== owner || session.starting) return null;
  await confirmIdentity(device);
  return {
    id,
    device,
    alive: () => manualControls.get(id) === session,
    attached: () => manualControls.connected(id, session),
    detached: (ended) => {
      if (ended) manualControls.release(id, owner, session);
      else manualControls.disconnected(id, session);
    },
    touch: () => Object.assign(session, extendSession(Date.now())),
  };
}
async function manual(req, res, url) {
  const route = url.pathname.match(
    /^\/mobile-crew-control\/(dev_[A-Za-z0-9-]+)\/(status|sessions|tap|swipe)$/,
  );
  if (!route) return error(res, 404, "未知设备");
  const [, id, kind] = route;
  const device = devices.get(id);
  if (!device) return error(res, 404, "未知设备");
  if (req.method !== "GET" && !sameBrowser(req)) return error(res, 403, "不允许从其他网页操作设备");
  const key = await browserKey(req, id);
  if (!key) return error(res, 403, "请先登录 Simlock 控制台");
  const run = manualOperations.get(req.method + "/" + kind);
  if (!run) return error(res, 404, "未知操作");
  await run({ req, res, device, id, key, kind });
}
async function sendConsole(incoming, res) {
  const status = incoming.statusCode ?? 502;
  if (status !== 200 || !incoming.headers["content-type"]?.includes("text/html")) {
    res.writeHead(status, incoming.headers);
    incoming.pipe(res);
    return;
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of incoming) {
    length += chunk.length;
    if (length > 1024 * 1024) {
      error(res, 502, "Gateway HTML response is too large");
      return;
    }
    chunks.push(chunk);
  }
  const html = Buffer.concat(chunks).toString("utf8");
  const {
    "content-length": _length,
    "last-modified": _time,
    etag: _etag,
    ...headers
  } = incoming.headers;
  res.writeHead(200, { ...headers, "cache-control": "no-store" });
  res.end(html.replace("</head>", tags + "\n</head>"));
}

const server = http.createServer((req, res) => {
  if (!req.url?.startsWith("/") || req.url.startsWith("//")) {
    res.writeHead(400).end();
    return;
  }
  const url = new URL(req.url, origin);
  if (url.pathname.startsWith("/mobile-crew-control/")) {
    manual(req, res, url).catch(() => {
      if (!res.headersSent) error(res, 503, "控制服务暂未响应");
      else res.end();
    });
    return;
  }
  const asset = assets.get(url.pathname);
  if (asset && req.method === "GET") {
    res.writeHead(200, {
      "Content-Type": asset.type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(asset.body);
    return;
  }
  const {
    "accept-encoding": _encoding,
    "if-none-match": _none,
    "if-modified-since": _since,
    ...headers
  } = req.headers;
  const upstream = http.request(
    {
      host: origin.hostname,
      port: origin.port || 80,
      path: req.url,
      method: req.method,
      headers: { ...headers, "accept-encoding": "identity", connection: "close" },
    },
    (incoming) => {
      res.on("close", () => incoming.destroy());
      void sendConsole(incoming, res).catch(() => {
        if (!res.headersSent) error(res, 502, "Gateway response interrupted");
        else res.destroy();
      });
    },
  );
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  req.pipe(upstream);
  res.on("close", () => upstream.destroy());
});
if (native) installLiveInput(server, native, authorizeLive);
server.listen(port, "127.0.0.1", () => console.log("MobileCrew console: http://127.0.0.1:" + port));
