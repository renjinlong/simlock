export const IDLE_MS = 600000;
const LIVE_CONNECT_MS = 25000;
const LIVE_RECONNECT_MS = 8000;

function validSession(session, now) {
  return Boolean(session && now < session.expiresAt && now < (session.connectBy ?? Infinity));
}
export function extendSession(now) {
  return { expiresAt: now + IDLE_MS };
}
function touchPoint(payload, dumpsys) {
  if (!payload || typeof payload !== "object") return null;
  const { x, y, frameWidth, frameHeight } = payload;
  if (
    ![x, y].every((n) => Number.isFinite(n) && n >= 0 && n < 1) ||
    ![frameWidth, frameHeight].every((n) => Number.isInteger(n) && n > 0 && n <= 8192)
  )
    return null;
  const viewport = dumpsys.match(
    /Viewport INTERNAL: displayId=0[^\n]*?logicalFrame=\[(\d+),\s*(\d+),\s*(\d+),\s*(\d+)\][^\n]*?isActive=\[1\]/,
  );
  if (!viewport) return null;
  const [, left, top, right, bottom] = viewport.map(Number);
  const width = right - left,
    height = bottom - top;
  if (!(width > 0 && height > 0) || Math.abs(width / height - frameWidth / frameHeight) > 0.04)
    return null;
  return [String(left + Math.floor(x * width)), String(top + Math.floor(y * height))];
}

// why: manual browser ownership must not block a Simlock test lease.
export function createManualControls(clock = Date.now) {
  const entries = new Map();
  function get(id) {
    const session = entries.get(id);
    if (session && !validSession(session, clock())) {
      entries.delete(id);
      return null;
    }
    return session ?? null;
  }
  return {
    get,
    reserve(id, owner) {
      const held = get(id);
      if (held) {
        if (held.owner !== owner) return { state: "occupied" };
        return { state: held.starting ? "starting" : "owned", session: held };
      }
      const session = { owner, starting: true, expiresAt: clock() + 20000 };
      entries.set(id, session);
      return { state: "reserved", session };
    },
    ready(id, session, needsLive = false) {
      if (get(id) !== session) return false;
      const now = clock();
      Object.assign(session, extendSession(now), { starting: false });
      if (needsLive) session.connectBy = now + LIVE_CONNECT_MS;
      return true;
    },
    connected(id, session) {
      if (get(id) !== session) return false;
      delete session.connectBy;
      return true;
    },
    disconnected(id, session) {
      if (get(id) === session) session.connectBy = clock() + LIVE_RECONNECT_MS;
    },
    release(id, owner, expected) {
      const held = get(id);
      if (held?.owner !== owner || (expected && held !== expected)) return false;
      return entries.delete(id);
    },
    clearExpired() {
      for (const id of entries.keys()) get(id);
    },
  };
}

// why: both endpoints must use the same current Android display before any input is sent.
export function androidGesture(kind, payload, dumpsys) {
  if (kind === "tap") {
    const p = touchPoint(payload, dumpsys);
    return p ? ["tap", ...p] : null;
  }
  if (
    kind !== "swipe" ||
    !Number.isInteger(payload?.durationMs) ||
    payload.durationMs < 100 ||
    payload.durationMs > 1000
  ) {
    return null;
  }
  const { start, end, durationMs } = payload;
  if (
    !start ||
    !end ||
    start.frameWidth !== end.frameWidth ||
    start.frameHeight !== end.frameHeight
  )
    return null;
  const a = touchPoint(start, dumpsys),
    b = touchPoint(end, dumpsys);
  if (!a || !b || (a[0] === b[0] && a[1] === b[1])) return null;
  return ["swipe", ...a, ...b, String(durationMs)];
}
