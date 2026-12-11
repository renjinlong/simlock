import {
  connectTouch,
  hidUsage,
  inputPacket,
  TOUCH,
  BUTTON,
  KEY,
  SCROLL,
} from "./simlock-touch-client.js";

// why: the proxy validates which device IDs the current console can control.
const browserSession = crypto.randomUUID();
const screenSelector = 'canvas[aria-label="The device\'s screen"]';
let current;
async function call(id, path, { method = "GET", body, keepalive = false } = {}) {
  const token = sessionStorage.getItem("simlock.operatorToken") ?? "";
  const r = await fetch("/mobile-crew-control/" + id + path, {
    method,
    keepalive,
    cache: "no-store",
    signal: AbortSignal.timeout(18000),
    headers: {
      Authorization: "Bearer " + token,
      "X-MobileCrew-Session": browserSession,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = r.headers.get("content-type")?.includes("application/json") ? await r.json() : null;
  if (!r.ok)
    throw Object.assign(Error(json?.error?.message ?? "Simlock HTTP " + r.status), {
      code: json?.error?.code,
      status: r.status,
    });
  return json;
}
function show(s, message) {
  s.status.textContent = message;
  s.status.title = message;
}
function updateButton(s) {
  s.start.disabled = !s.allowed || s.occupied || s.beginning || s.ending || !!s.control;
}
function markBusy(s) {
  s.occupied = true;
  s.attempted = true;
  updateButton(s);
  show(s, "有人正在手动控制");
}
function clearControlState(s) {
  s.control = null;
  closeTouch(s);
  clearTimeout(s.timer);
  s.stop.disabled = true;
}
function applyStatus(s, status) {
  const previouslyBusy = s.occupied;
  const first = !s.allowed;
  s.allowed = status.enabled;
  s.liveSupported = status.liveInput;
  s.root.hidden = false;
  if (status.state === "occupied") {
    clearControlState(s);
    markBusy(s);
    return;
  }
  s.occupied = false;
  if (s.control && status.state !== "controlling") {
    clearControlState(s);
    show(s, "手动控制已结束");
  } else if (!s.control && (first || previouslyBusy)) {
    show(s, previouslyBusy ? "设备空闲，可以手动控制" : "打开投屏后即可操作");
  }
  updateButton(s);
  reconcile();
}
function statusFailed(s, e) {
  if (current !== s) return;
  if (e.status === 404 || e.status === 403) {
    s.allowed = false;
    updateButton(s);
    s.root.hidden = true;
  } else if (!s.allowed) show(s, e.message);
}
async function pollStatus(s) {
  if (s.polling || s.beginning || s.ending) return;
  s.polling = true;
  const epoch = s.epoch;
  try {
    const status = await call(s.id, "/status");
    if (current === s && s.epoch === epoch && !s.beginning && !s.ending) applyStatus(s, status);
  } catch (e) {
    statusFailed(s, e);
  } finally {
    s.polling = false;
  }
}
function scheduleExpiry(s) {
  clearTimeout(s.timer);
  s.timer = setTimeout(
    () => void end(s, true),
    Math.max(1, Date.parse(s.control.expiresAt) - Date.now()),
  );
}
async function end(s, expired = false) {
  if (!s.control) return;
  s.control = null;
  closeTouch(s);
  s.epoch++;
  s.ending = true;
  clearTimeout(s.timer);
  s.start.disabled = s.stop.disabled = true;
  show(s, expired ? "10 分钟未操作，手动控制已结束" : "手动控制已结束");
  try {
    await call(s.id, "/sessions", { method: "DELETE", keepalive: true });
  } catch {
    /* The server expires the stopped session automatically. */
  } finally {
    s.ending = false;
    updateButton(s);
    void pollStatus(s);
  }
}
async function begin(s) {
  if (s.start.disabled) return;
  s.retriedTouch = false;
  s.attempted = true;
  s.epoch++;
  s.beginning = true;
  s.start.disabled = true;
  show(s, "正在连接手动控制…");
  try {
    s.control = await call(s.id, "/sessions", { method: "POST" });
    if (current !== s || s.watchStopped) {
      await end(s);
      return;
    }
    scheduleExpiry(s);
    s.stop.disabled = false;
    if (s.liveSupported) enableTouch(s);
    else show(s, "可点击或拖动滑屏；10 分钟无操作会停止");
  } catch (e) {
    if (s.control) await end(s);
    if (e.code === "MANUAL_BUSY") markBusy(s);
    else show(s, e.message);
  } finally {
    s.beginning = false;
    updateButton(s);
  }
}
function node(tag, text) {
  const e = document.createElement(tag);
  if (text) e.textContent = text;
  return e;
}
function reconcile() {
  const route = location.pathname.match(/^\/fleet\/[^/]+\/devices\/(dev_[^/]+)\/?$/);
  const id = route?.[1];
  if (current && (current.id !== id || !current.root.isConnected)) {
    const s = current;
    current = null;
    clearInterval(s.statusTimer);
    s.root.remove();
    void end(s);
  }
  const watch = watchButton();
  if (current) refreshPlacement(current, watch);
  else if (id && watch) mountControls(id, watch);
}
function watchButton() {
  const actions = document.querySelector("main .stream-page > header.page-head .page-actions");
  return Array.from(actions?.children ?? []).find(
    (e) => e.matches("button") && ["Watch", "Stop watching"].includes(e.textContent.trim()),
  );
}
function refreshPlacement(s, watch) {
  if (watch && s.root.nextElementSibling !== watch) watch.before(s.root);
  if (
    !s.start.disabled &&
    !s.attempted &&
    !s.watchStopped &&
    document.querySelector(screenSelector)
  )
    void begin(s);
}
function mountControls(id, watch) {
  const root = node("section"),
    start = node("button", "开始手动控制"),
    stop = node("button", "结束手动控制"),
    status = node("span");
  root.className = "mobile-crew-controls mobile-crew-controls--inline";
  root.setAttribute("aria-label", "MobileCrew 手动控制");
  status.setAttribute("role", "status");
  start.className = "button button-primary mobile-crew-controls__start";
  stop.className = "button button-secondary mobile-crew-controls__stop";
  root.hidden = true;
  start.type = stop.type = "button";
  start.disabled = stop.disabled = true;
  const commands = deviceCommands();
  root.append(status, commands, start, stop);
  watch.before(root);
  const s = {
    id,
    root,
    start,
    stop,
    status,
    commands,
    keys: new Set(),
    allowed: false,
    occupied: false,
    attempted: false,
    epoch: 0,
  };
  current = s;
  start.onclick = () => {
    s.watchStopped = false;
    void begin(s);
  };
  stop.onclick = () => void end(s);
  show(s, "正在确认登录…");
  s.statusTimer = setInterval(() => void pollStatus(s), 2500);
  void pollStatus(s);
}
function deviceCommands() {
  const box = node("div");
  box.className = "mobile-crew-device-commands";
  box.hidden = true;
  for (const [label, action] of [
    ["返回", "back"],
    ["主页", "home"],
    ["最近任务", "app_switcher"],
    ["截图", "capture"],
    ["全屏", "fullscreen"],
  ]) {
    const button = node("button", label);
    button.type = "button";
    button.className = "button button-secondary";
    button.onclick = () => performCommand(action);
    box.append(button);
  }
  const download = node("a", "下载截图");
  download.className = "button button-secondary";
  download.download = "android-screen.png";
  download.hidden = true;
  box.append(download);
  return box;
}
function captureScreen() {
  const s = current;
  const canvas = document.querySelector(screenSelector);
  canvas?.toBlob((blob) => {
    if (!blob || !s || current !== s || !s.control) return;
    const link = s.commands.querySelector("a[download]");
    clearCapture(s);
    s.captureUrl = URL.createObjectURL(blob);
    link.href = s.captureUrl;
    link.download = "android-screen-" + Date.now() + ".png";
    link.hidden = false;
    show(s, "截图已生成：下载截图");
  });
}
function clearCapture(s) {
  if (s.captureUrl) URL.revokeObjectURL(s.captureUrl);
  s.captureUrl = null;
  const link = s.commands.querySelector("a[download]");
  link.removeAttribute("href");
  link.hidden = true;
}
function performCommand(action) {
  const s = current;
  if (action === "capture") captureScreen();
  else if (action === "fullscreen")
    void document
      .querySelector(screenSelector)
      ?.requestFullscreen()
      .catch(() => {});
  else if (s) sendLive(s, BUTTON, { button: action });
}
function enableTouch(s) {
  show(s, "正在连接实时触控…");
  s.live = connectTouch(
    s.id,
    sessionStorage.getItem("simlock.operatorToken") ?? "",
    browserSession,
    (live) => {
      if (current !== s || s.live !== live) return;
      s.commands.hidden = !live.config;
      if (live.config) show(s, "实时触控就绪：拖动、长按或使用键盘");
      else if (s.control) retryTouch(s, live);
    },
  );
}
function retryTouch(s, previous) {
  if (s.retriedTouch) {
    void end(s);
    show(s, "实时触控断开，请重新开始");
    return;
  }
  s.retriedTouch = true;
  show(s, "实时触控断开，正在重连…");
  setTimeout(() => {
    if (current === s && s.control && s.live === previous) enableTouch(s);
  }, 650);
}
function closeTouch(s) {
  const live = s.live;
  s.live = null;
  s.keys.clear();
  s.commands.hidden = true;
  clearCapture(s);
  live?.socket.close();
}
function sendLive(s, tag, fields) {
  const socket = s.live?.socket;
  if (socket?.readyState !== WebSocket.OPEN || !s.live.config || !s.control) return false;
  socket.send(inputPacket(tag, fields));
  s.control.expiresAt = new Date(Date.now() + 600000).toISOString();
  scheduleExpiry(s);
  return true;
}
function sameScreen(s, p) {
  const cfg = s.live?.config;
  if (!cfg) return !s.liveSupported;
  return Math.abs(cfg.width / cfg.height - p.frameWidth / p.frameHeight) < 0.05;
}
function point(canvas, event, clamp = false) {
  const box = canvas.getBoundingClientRect(),
    frameWidth = canvas.width,
    frameHeight = canvas.height;
  const ratio = frameWidth / frameHeight,
    width = Math.min(box.width, box.height * ratio),
    height = width / ratio;
  if (!(width > 0 && height > 0)) return null;
  const x = (event.clientX - box.left - (box.width - width) / 2) / width;
  const y = (event.clientY - box.top - (box.height - height) / 2) / height;
  if (!clamp && (x < 0 || x >= 1 || y < 0 || y >= 1)) return null;
  const fraction = (n) => Math.max(0, Math.min(0.999999, n));
  return { x: fraction(x), y: fraction(y), frameWidth, frameHeight };
}
document.addEventListener("click", async (event) => {
  const s = current;
  if (!s) return;
  const button = event.target instanceof Element ? event.target.closest("button") : null;
  if (button?.textContent.trim() === "Stop watching") {
    s.watchStopped = true;
    await end(s);
    return;
  }
  if (button?.textContent.trim() === "Watch") {
    s.watchStopped = false;
    s.attempted = false;
  }
});
let gesture;
function prepareDrag(event) {
  const s = current,
    canvas = document.querySelector(screenSelector);
  if (!s?.control || s.sending || event.target !== canvas) return null;
  if (Date.now() >= Date.parse(s.control.expiresAt)) {
    void end(s, true);
    return null;
  }
  const start = point(canvas, event);
  if (!start || !sameScreen(s, start)) return null;
  return {
    s,
    canvas,
    start,
    mouseX: event.clientX,
    mouseY: event.clientY,
    id: event.pointerId,
    at: performance.now(),
  };
}
document.addEventListener("pointerdown", (event) => {
  if (gesture || !event.isPrimary || event.button !== 0) return;
  gesture = prepareDrag(event);
  if (!gesture) return;
  const { s, canvas, start } = gesture;
  canvas.setPointerCapture(event.pointerId);
  canvas.tabIndex = 0;
  canvas.focus({ preventScroll: true });
  if (s.liveSupported && !sendLive(s, TOUCH, { type: "begin", x: start.x, y: start.y }))
    gesture = null;
  event.preventDefault();
});
function canSendMove(drag) {
  return (
    performance.now() - (drag.lastMove ?? 0) >= 12 && drag.s.live.socket.bufferedAmount <= 4096
  );
}
function moveLive(event) {
  const drag = gesture;
  if (!drag?.s.live || drag.id !== event.pointerId || !activeDrag(drag)) return;
  if (!canSendMove(drag)) return;
  const p = point(drag.canvas, event, true);
  if (!p || !sameScreen(drag.s, p)) return;
  if (sendLive(drag.s, TOUCH, { type: "move", x: p.x, y: p.y })) drag.lastMove = performance.now();
}
function finishLive(drag, event) {
  const pointAtEnd = event?.type === "pointerup" ? point(drag.canvas, event, true) : null;
  const p = pointAtEnd && sameScreen(drag.s, pointAtEnd) ? pointAtEnd : drag.start;
  sendLive(drag.s, TOUCH, { type: "end", x: p.x, y: p.y });
  show(drag.s, "已发送触控；空闲计时重新开始");
}
function cancelDrag(event) {
  if (gesture?.id !== event.pointerId) return;
  const drag = gesture;
  gesture = null;
  if (drag.s.liveSupported) finishLive(drag, event);
}
document.addEventListener("pointermove", moveLive);
document.addEventListener("pointercancel", cancelDrag);
document.addEventListener("lostpointercapture", cancelDrag);
function gestureFromDrag(drag, event) {
  const { canvas, start } = drag;
  const endPoint = point(canvas, event, true);
  if (
    !endPoint ||
    start.frameWidth !== endPoint.frameWidth ||
    start.frameHeight !== endPoint.frameHeight
  )
    return null;
  if (Math.hypot(event.clientX - drag.mouseX, event.clientY - drag.mouseY) < 9) {
    return { path: "/tap", body: endPoint, description: "已点击" };
  }
  const durationMs = Math.max(100, Math.min(1000, Math.round(performance.now() - drag.at)));
  return { path: "/swipe", body: { start, end: endPoint, durationMs }, description: "已滑动" };
}
async function sendGesture(s, { path, body, description }) {
  s.sending = true;
  try {
    const next = await call(s.id, path, { method: "POST", body });
    if (s.control) {
      s.control = next;
      scheduleExpiry(s);
      show(s, description + "；空闲计时重新开始");
    }
  } catch (e) {
    if (e.code === "MANUAL_BUSY" || e.code === "MANUAL_ENDED") await pollStatus(s);
    else if (s.control) show(s, e.message);
  } finally {
    s.sending = false;
  }
}
function activeDrag({ s, canvas }) {
  return current === s && canvas.isConnected && s.control && !s.sending;
}
document.addEventListener("pointerup", async (event) => {
  if (gesture?.id !== event.pointerId) return;
  const drag = gesture;
  gesture = null;
  const { s } = drag;
  if (!activeDrag(drag)) return;
  if (Date.now() >= Date.parse(s.control.expiresAt)) {
    await end(s, true);
    return;
  }
  if (s.liveSupported) {
    finishLive(drag, event);
    return;
  }
  const payload = gestureFromDrag(drag, event);
  if (!payload) {
    show(s, "画面方向已变，请重新操作");
    return;
  }
  await sendGesture(s, payload);
});
function wheel(event) {
  const s = current,
    canvas = document.querySelector(screenSelector);
  if (!s?.live?.config || event.target !== canvas) return;
  const p = point(canvas, event);
  if (!p || !sameScreen(s, p)) return;
  const clamp = (n) => Math.max(-1, Math.min(1, n));
  if (
    sendLive(s, SCROLL, {
      x: p.x,
      y: p.y,
      dx: -clamp(event.deltaX / 240),
      dy: -clamp(event.deltaY / 240),
    })
  )
    event.preventDefault();
}
function focusedControl(event) {
  return event.target === document.querySelector(screenSelector) ? current : null;
}
function hardwareShortcut(event) {
  return event.metaKey || (document.fullscreenElement && event.code === "Escape");
}
function keyboard(event) {
  const s = focusedControl(event);
  const usage = hidUsage(event.code);
  if (!s?.live?.config || !usage || hardwareShortcut(event)) return;
  const down = event.type === "keydown";
  if (!sendLive(s, KEY, { type: down ? "down" : "up", usage })) return;
  if (down) s.keys.add(usage);
  else s.keys.delete(usage);
  event.preventDefault();
}
function releaseKeys(event) {
  const s = focusedControl(event);
  if (!s) return;
  for (const usage of s.keys) sendLive(s, KEY, { type: "up", usage });
  s.keys.clear();
}
document.addEventListener("wheel", wheel, { passive: false });
document.addEventListener("keydown", keyboard);
document.addEventListener("keyup", keyboard);
document.addEventListener("focusout", releaseKeys);
window.addEventListener("pagehide", () => {
  if (current) void end(current);
});
new MutationObserver(reconcile).observe(document.querySelector("#root"), {
  childList: true,
  subtree: true,
});
reconcile();
