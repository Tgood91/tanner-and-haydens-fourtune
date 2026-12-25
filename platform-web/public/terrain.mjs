// ============================================================
// terrain.mjs — the ground, from the game's own pins
//
// The web world has no GTA heightmap under it. What it does have is
// every coordinate the game already knows: shop counters, spawns,
// hospitals, job stations. Each of those has a height (z), and the
// rules measure distance in 3D (a counter is 3 m away, not 3 m on a
// map). So the ground here is a smooth surface drawn through every
// pin: stand on a pin and you are at exactly its height.
//
// One function, shared: the server uses it to set the height of every
// position a browser reports (the browser never chooses its own z),
// and the browser uses it to draw the same ground.
// Plain ES module, no dependencies, so Node and the browser load it.
// ============================================================

export const FLAT_RADIUS = 6;   // within this of a pin, the ground is the pin's height
export const POWER = 2;         // inverse-distance weighting

function finite(n) {
    return typeof n === "number" && Number.isFinite(n);
}

// pins: [{ x, y, z }] in game units. Returns heightAt(x, y).
export function createTerrain(pins, { flatRadius = FLAT_RADIUS, power = POWER } = {}) {
    const pts = (pins || []).filter((p) => p && finite(p.x) && finite(p.y) && finite(p.z));
    const average = pts.length ? pts.reduce((s, p) => s + p.z, 0) / pts.length : 0;
    const flat2 = flatRadius * flatRadius;

    return function heightAt(x, y) {
        if (!finite(x) || !finite(y)) return average;
        let nearest = null;
        let nearestD2 = Infinity;
        let num = 0;
        let den = 0;
        for (const p of pts) {
            const dx = x - p.x;
            const dy = y - p.y;
            const d2 = dx * dx + dy * dy;
            if (d2 < nearestD2) { nearestD2 = d2; nearest = p; }
            const w = 1 / Math.pow(Math.max(d2, 1e-6), power / 2);
            num += w * p.z;
            den += w;
        }
        if (nearest && nearestD2 <= flat2) return nearest.z;
        const z = den > 0 ? num / den : average;
        return Math.round(z * 100) / 100;
    };
}
