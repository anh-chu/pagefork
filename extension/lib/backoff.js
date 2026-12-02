// Pure reconnect-delay policy for the extension's WebSocket.
export const BASE_MS = 1000;
export const CAP_MS = 30000;
export const STABLE_MS = 10000;
export const JITTER = 0.2;

// attempt 0 -> 1s, 1 -> 2s, ... capped at 30s. After an auth failure the delay stays at the cap.
export function delayFor(attempt, { slow = false, rand = Math.random } = {}) {
  const base = slow ? CAP_MS : Math.min(BASE_MS * 2 ** attempt, CAP_MS);
  return Math.round(base * (1 + (rand() * 2 - 1) * JITTER));
}

// A connection that held for STABLE_MS resets the backoff.
export function nextAttempt(attempt, heldMs) {
  return heldMs >= STABLE_MS ? 0 : attempt + 1;
}
