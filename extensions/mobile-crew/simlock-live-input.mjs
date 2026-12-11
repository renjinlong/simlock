import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const liveButtons = new Set(["back", "home", "app_switcher"]);
const port = 5037;

export async function loadLiveInput(dist, adb) {
  if (!dist) return null;
  const load = (path) => import(pathToFileURL(join(dist, path)).href);
  const require = createRequire(pathToFileURL(join(dist, "cli", "main.js")));
  const { WebSocket, WebSocketServer } = require("ws");
  const [
    { createAndroidDeviceInput },
    { SystemClock },
    { NodeProcessRunner },
    { NodeTcpStreamConnector },
    protocol,
    { SCRCPY_SERVER_VERSION },
  ] = await Promise.all([
    load("drivers/android/input/device-input.js"),
    load("ports/clock/index.js"),
    load("ports/process/index.js"),
    load("ports/tcp/index.js"),
    load("driver-api/io/input/index.js"),
    load("drivers/android/screen/index.js"),
  ]);
  const runner = new NodeProcessRunner(),
    tcp = new NodeTcpStreamConnector();
  const input = createAndroidDeviceInput({
    clock: new SystemClock(),
    serverPath: join(dist, "vendor", "scrcpy", "scrcpy-server-v" + SCRCPY_SERVER_VERSION),
    async targetFor(device) {
      const command = (args) => ["-P", String(port), "-s", device.address, ...args];
      return {
        serial: device.address,
        spawn: async (args) => runner.spawn(adb, command(args), { stdio: "ignore" }),
        run: async (args, timeoutMs) =>
          runner.run(adb, command(args), { timeoutMs, maxStdoutBytes: 512 * 1024 }),
        connect: (timeoutMs) => tcp.connect(port, timeoutMs),
      };
    },
  });
  return { input, protocol, WebSocket, WebSocketServer };
}

function assignTouch(state, msg) {
  if (msg.kind !== "touch") return true;
  if (msg.type === "begin") {
    if (state.point) return false;
    state.point = msg;
    return true;
  }
  if (!state.point) return false;
  state.point = msg.type === "end" ? null : msg;
  return true;
}
function permitted(msg) {
  return (
    msg.kind === "touch" ||
    msg.kind === "key" ||
    msg.kind === "scroll" ||
    (msg.kind === "button" && liveButtons.has(msg.button))
  );
}
function rememberKey(state, msg) {
  if (msg.kind !== "key") return;
  if (msg.type === "down") state.keys.add(msg.usage);
  else state.keys.delete(msg.usage);
}
async function releaseInput(input, state) {
  if (state.point) await input.send({ ...state.point, type: "end" });
  for (const usage of state.keys) await input.send({ kind: "key", type: "up", usage });
  await input.close();
}
function watchConnection(socket, isAlive) {
  let awaitingPong = false;
  let nextPing = Date.now() + 5000;
  socket.on("pong", () => {
    awaitingPong = false;
  });
  const timer = setInterval(() => {
    if (!isAlive()) {
      socket.close(4001, "Manual control ended");
      return;
    }
    const now = Date.now();
    if (now < nextPing) return;
    if (awaitingPong) {
      socket.terminate();
      return;
    }
    awaitingPong = true;
    nextPing = now + 5000;
    socket.ping();
  }, 700);
  timer.unref();
  return timer;
}
async function serve(socket, ctx, native, sockets) {
  const controller = new AbortController();
  const state = { point: null, keys: new Set() };
  const signal = controller.signal;
  const fail = () => socket.close(1011, "Android input unavailable");
  let input;
  const cleanup = (code, reason) => {
    controller.abort();
    ctx.detached(code === 1000 && String(reason) === "manual-end");
    if (input)
      void releaseInput(input, state)
        .catch(() => {})
        .finally(() => sockets.delete(ctx.id));
    else sockets.delete(ctx.id);
    clearInterval(alive);
  };
  socket.once("close", cleanup);
  socket.on("error", () => socket.terminate());
  const alive = watchConnection(socket, ctx.alive);
  try {
    const opened = await native.input.open(ctx.device, signal);
    if (opened.unavailable) {
      fail();
      return;
    }
    if (signal.aborted) {
      await opened.close();
      return;
    }
    input = opened;
    bindInput(socket, ctx, native, input, state, fail);
  } catch {
    fail();
  }
}
function bindInput(socket, ctx, native, input, state, fail) {
  const p = native.protocol;
  input.onFailed(fail);
  socket.send(p.encodeInputMessage(p.INPUT_TAG.admitted));
  input.onConfig((config) => {
    if (socket.readyState === native.WebSocket.OPEN)
      socket.send(p.encodeInputMessage(p.INPUT_TAG.config, config));
  });
  socket.on("message", (bytes, binary) => {
    if (!ctx.alive()) {
      socket.close(4001, "Manual control ended");
      return;
    }
    if (!binary) return;
    const msg = p.parseClientMessage(bytes);
    if (!msg || !permitted(msg) || !assignTouch(state, msg)) return;
    rememberKey(state, msg);
    ctx.touch();
    void input.send(msg).catch(fail);
  });
}
async function controlContext(req, authorize) {
  const match = req.url?.match(/^\/mobile-crew-input\/(dev_[A-Za-z0-9-]+)$/);
  const p = (req.headers["sec-websocket-protocol"] ?? "").split(",").map((s) => s.trim());
  if (!match || p.length !== 3 || p[0] !== "mobile-crew-input") return null;
  return authorize(req, match[1], p[1], p[2]);
}
export function installLiveInput(server, native, authorize) {
  const sockets = new Set();
  const wss = new native.WebSocketServer({
    noServer: true,
    maxPayload: 1024,
    handleProtocols: (protocols) =>
      protocols.has("mobile-crew-input") ? "mobile-crew-input" : false,
  });
  async function upgrade(req, socket, head) {
    const ctx = await controlContext(req, authorize);
    if (socket.destroyed) return;
    if (!ctx || sockets.has(ctx.id)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (!ctx.attached()) {
        ws.close(4001, "Manual control ended");
        return;
      }
      sockets.add(ctx.id);
      void serve(ws, ctx, native, sockets);
    });
  }
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    upgrade(req, socket, head).catch(() => socket.destroy());
  });
}
