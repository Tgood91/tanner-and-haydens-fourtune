// ============================================================
// router.js — carries the game's results to the right browsers
//
// game.js answers every call with { notify, actions }. In FiveM those
// became natives and net events (fivem-server.js). Here each one becomes
// an event on a player's stream:
//   notify            -> { type: "chat", msg } to that player
//   action with target -> { type: "action", action } to that player
//   action without     -> to everyone (a car, a dropped item, the sky)
//
// It also keeps what's in the world (cars, dropped items, animals), so a
// browser that joins late is handed the same world everyone else sees.
// ============================================================

const SPAWN_OFFSET = 3; // the car appears beside you, as fivem-server.js does

function createRouter() {
    const players = new Map();   // id -> { send(event) }
    const vehicles = new Map();  // plate -> { plate, model, pos, heading, locked, fuel, tank, engine, body, spawnedBy }
    const pickups = new Map();   // id -> { id, item, pos }
    const animals = new Map();   // id -> { id, model, pos, heading }

    function attach(id, send) {
        players.set(id, { send });
    }

    function detach(id) {
        players.delete(id);
    }

    function sendTo(id, event) {
        const p = players.get(id);
        if (p) p.send(event);
    }

    function broadcast(event) {
        for (const p of players.values()) p.send(event);
    }

    // Keep the world registry in step, and fill in what the browser needs
    // that the game leaves to the platform (where a spawned car stands).
    function track(a) {
        switch (a.type) {
            case "spawnVehicle": {
                const pos = { x: a.pos.x + SPAWN_OFFSET, y: a.pos.y, z: a.pos.z };
                const v = { plate: a.plate, model: a.model, pos, heading: 0, locked: true, spawnedBy: a.target ?? null };
                vehicles.set(a.plate, v);
                return { ...a, pos, locked: true };
            }
            case "despawnVehicle":
                vehicles.delete(a.plate);
                return a;
            case "setVehicleLocked": {
                const v = vehicles.get(a.plate);
                if (v) v.locked = Boolean(a.locked);
                return a;
            }
            case "setVehicleState": {
                const v = vehicles.get(a.plate);
                if (v) Object.assign(v, { fuel: a.fuel, tank: a.tank, engine: a.engine, body: a.body });
                return a;
            }
            case "pickupCreated":
                pickups.set(a.id, { id: a.id, item: a.item, pos: a.pos });
                return a;
            case "pickupRemoved":
                pickups.delete(a.id);
                return a;
            case "spawnAnimal":
                animals.set(a.id, { id: a.id, model: a.model, pos: a.pos, heading: a.heading });
                return a;
            case "despawnAnimal":
                animals.delete(a.id);
                return a;
            default:
                return a;
        }
    }

    // Cars, dropped items and animals are everyone's; the rest goes to the
    // target when there is one, else to everyone (the clock, the weather).
    const SHARED = new Set(["spawnVehicle", "despawnVehicle", "setVehicleLocked", "setVehicleState",
        "pickupCreated", "pickupRemoved", "spawnAnimal", "despawnAnimal"]);

    // onAction(action) lets the server see actions that move a player
    // (teleport, revive) so it can reset where it thinks they are.
    function perform(result, onAction = () => {}) {
        if (!result) return;
        for (const n of result.notify || []) {
            if (n && n.msg) sendTo(n.id, { type: "chat", msg: n.msg });
        }
        for (const raw of result.actions || []) {
            const a = track(raw);
            onAction(a);
            const event = { type: "action", action: a };
            if (SHARED.has(a.type) || a.target === undefined || a.target === null) broadcast(event);
            else sendTo(a.target, event);
        }
    }

    function snapshot() {
        return {
            vehicles: [...vehicles.values()],
            pickups: [...pickups.values()],
            animals: [...animals.values()],
        };
    }

    // The closest car within range, the way fivem-server.js finds the car
    // a command is about (/lock, /trunk, /refuel).
    function nearestVehicle(pos, range = 4) {
        let best = null;
        for (const v of vehicles.values()) {
            const d = Math.hypot(pos.x - v.pos.x, pos.y - v.pos.y, (pos.z || 0) - (v.pos.z || 0));
            if (d <= range && (!best || d < best.d)) best = { d, v };
        }
        return best ? best.v : null;
    }

    return { attach, detach, sendTo, broadcast, perform, snapshot, nearestVehicle, vehicles, pickups, animals };
}

module.exports = { createRouter, SPAWN_OFFSET };
