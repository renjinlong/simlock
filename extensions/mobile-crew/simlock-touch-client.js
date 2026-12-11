export const TOUCH = 3,
  BUTTON = 4,
  KEY = 6,
  SCROLL = 11;
const specialKeys = new Map(
  Object.entries({
    Enter: 40,
    Escape: 41,
    Backspace: 42,
    Tab: 43,
    Space: 44,
    Minus: 45,
    Equal: 46,
    BracketLeft: 47,
    BracketRight: 48,
    Backslash: 49,
    Semicolon: 51,
    Quote: 52,
    Backquote: 53,
    Comma: 54,
    Period: 55,
    Slash: 56,
    ArrowRight: 79,
    ArrowLeft: 80,
    ArrowDown: 81,
    ArrowUp: 82,
    ControlLeft: 224,
    ShiftLeft: 225,
    AltLeft: 226,
    ControlRight: 228,
    ShiftRight: 229,
    AltRight: 230,
  }),
);
export function hidUsage(code) {
  if (/^Key[A-Z]$/.test(code)) return code.charCodeAt(3) - 61;
  if (/^Digit[1-9]$/.test(code)) return Number(code[5]) + 29;
  if (code === "Digit0") return 39;
  return specialKeys.get(code);
}
export function inputPacket(tag, fields) {
  const payload = new TextEncoder().encode(JSON.stringify(fields));
  const frame = new Uint8Array(payload.length + 1);
  frame[0] = tag;
  frame.set(payload, 1);
  return frame;
}
export function connectTouch(id, token, session, onState) {
  const url = new URL("/mobile-crew-input/" + id, location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url, ["mobile-crew-input", token, session]);
  const live = { socket, config: null };
  socket.binaryType = "arraybuffer";
  const timer = setTimeout(() => socket.close(), 18000);
  socket.onmessage = (e) => {
    const message = new Uint8Array(e.data);
    if (message[0] !== 0x82) return;
    clearTimeout(timer);
    const result = JSON.parse(new TextDecoder().decode(message.subarray(1)));
    if (result.inputUnavailable) {
      socket.close();
      return;
    }
    live.config = result;
    onState(live);
  };
  socket.onclose = () => {
    clearTimeout(timer);
    live.config = null;
    onState(live);
  };
  return live;
}
