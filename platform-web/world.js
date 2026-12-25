// ============================================================
// world.js — everything the browser draws, read from the game's data
//
// Nothing here is invented: roads and districts come from places.js,
// the city borders from cities.js, and every pin (shops, spawns,
// hospitals, job spots, supply, lots...) from whatever coordinates the
// game modules already export. Move a pin in js-snippets and the web
// world moves with it. places.js is only read, never written.
// ============================================================

const fs = require("fs");
const path = require("path");

const CORE = path.join(__dirname, "..", "js-snippets");
const places = require(path.join(CORE, "places.js"));
const cities = require(path.join(CORE, "cities.js"));

// Modules that aren't data: the platform adapters, the core itself,
// demos and tests, the HUD, and elevation (the island's own height grid).
const SKIP = new Set([
    "game.js", "fivem-server.js", "fivem-client.js", "game.test.js",
    "01-lessons.js", "02-demo.js", "hud.js", "elevation.js", "places.js", "cities.js",
]);

function isPoint(v) {
    return v && typeof v === "object" && !Array.isArray(v)
        && ["x", "y", "z"].every((k) => typeof v[k] === "number" && Number.isFinite(v[k]));
}

// Walk a module's exports and pick up every { x, y, z }. The label is the
// nearest name the data gives it, else where it was found.
function collectPins(value, where, parent, out, seen) {
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (isPoint(value)) {
        const label = (parent && (parent.label || parent.name)) || where;
        out.push({ x: value.x, y: value.y, z: value.z, label: String(label), source: where });
        return;
    }
    for (const [k, v] of Object.entries(value)) {
        if (typeof v === "function") continue;
        collectPins(v, `${where}.${k}`, value, out, seen);
    }
}

function loadPins(dir = CORE) {
    const pins = [];
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".js") && !SKIP.has(f)).sort();
    for (const f of files) {
        let mod;
        try { mod = require(path.join(dir, f)); } catch { continue; } // a module that can't load just has no pins
        collectPins(mod, f.replace(/\.js$/, ""), null, pins, new Set());
    }
    // Same spot from two modules (a shop that's also a job stop): keep one
    const unique = new Map();
    for (const p of pins) {
        const key = `${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)}`;
        if (!unique.has(key)) unique.set(key, p);
    }
    return [...unique.values()];
}

function buildWorld() {
    return {
        roads: places.ROADS.map((r) => ({ name: r.name, city: r.city, kind: r.kind, width: r.width, points: r.points })),
        zones: places.ZONES.map((z) => ({ name: z.name, kind: z.kind, city: z.city, center: z.center, radius: z.radius })),
        borders: [
            { name: "GeePee", y: cities.GEEPEE_STARTS_AT_Y },
            { name: "Chicago", y: cities.CHICAGO_STARTS_AT_Y },
        ],
        pins: loadPins(),
    };
}

module.exports = { buildWorld, loadPins, collectPins, isPoint };
