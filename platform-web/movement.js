// ============================================================
// movement.js — how far a browser may say it moved
//
// The browser draws the player and reports where they are. The server
// doesn't take its word: a report further than the fastest legal speed
// allows is refused, and the player is put back where the server last
// had them. The same rule the game already uses for ammo and damage:
// the client can only ever report what's possible.
// ============================================================

const FOOT_SPEED = 12;      // units a second, sprinting with a little slack
const CAR_SPEED = 95;       // the fastest car flat out, with slack
const ENTER_RANGE = 6;      // how close you must be to get in a car
const MIN_REPORT_MS = 150;  // faster reports than this are ignored

// prev, next: { x, y }. dtMs: time since the last accepted report.
function allowedMove(prev, next, dtMs, speed) {
    if (!prev) return true;
    const dt = Math.max(dtMs, MIN_REPORT_MS) / 1000;
    const d = Math.hypot(next.x - prev.x, next.y - prev.y);
    return d <= speed * dt + 1; // +1: rounding between two frames
}

function isFinitePos(p) {
    return p && typeof p === "object" && Number.isFinite(p.x) && Number.isFinite(p.y)
        && Math.abs(p.x) < 50000 && Math.abs(p.y) < 50000;
}

module.exports = { FOOT_SPEED, CAR_SPEED, ENTER_RANGE, MIN_REPORT_MS, allowedMove, isFinitePos };
