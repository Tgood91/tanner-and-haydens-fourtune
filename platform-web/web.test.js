// Tests for the standalone web platform: run with `npm test` (plain Node, nothing to install).
// Each test starts a real server on a free port and talks to it over HTTP.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { createPlatform } = require("./server.js");
const { allowedMove, FOOT_SPEED, CAR_SPEED } = require("./movement.js");
const { createRouter } = require("./router.js");
const { createStore } = require("./store.js");
const { buildWorld } = require("./world.js");

function tmpFile() {
    return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fourtune-web-")), "save.json");
}

async function start(opts = {}) {
    let clock = 1_000_000;
    const p = await createPlatform({ timers: false, now: () => clock, rng: () => 0.5, ...opts });
    const port = await p.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    async function call(route, body, token) {
        const headers = { "Content-Type": "application/json" };
        if (token) headers.Authorization = `Bearer ${token}`;
        const res = await fetch(base + route, { method: "POST", headers, body: JSON.stringify(body || {}) });
        return { status: res.status, body: await res.json() };
    }
    return { p, base, call, advance: (ms) => { clock += ms; }, now: () => clock };
}

// Read Server-Sent Events until `until(events)` is true.
async function collect(base, token, until, ms = 2000) {
    const ctrl = new AbortController();
    const res = await fetch(`${base}/api/events?token=${token}`, { signal: ctrl.signal });
    const events = [];
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
        while (!until(events)) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let i;
            while ((i = buf.indexOf("\n\n")) >= 0) {
                const chunk = buf.slice(0, i);
                buf = buf.slice(i + 2);
                for (const line of chunk.split("\n")) if (line.startsWith("data: ")) events.push(JSON.parse(line.slice(6)));
            }
        }
    } catch (e) { if (e.name !== "AbortError") throw e; }
    clearTimeout(timer);
    ctrl.abort();
    return events;
}

test("terrain: standing on a pin puts you at exactly its height", async () => {
    const { createTerrain } = await import("./public/terrain.mjs");
    const h = createTerrain([{ x: 0, y: 0, z: 30 }, { x: 1000, y: 0, z: 10 }]);
    assert.equal(h(0, 0), 30);
    assert.equal(h(3, 4), 30);       // inside the flat radius
    assert.equal(h(1000, 0), 10);
    const mid = h(500, 0);
    assert.ok(mid > 10 && mid < 30);
    assert.equal(createTerrain([])(5, 5), 0);
});

test("world: roads and districts come from places.js, pins from the modules", () => {
    const w = buildWorld();
    const places = require("../js-snippets/places.js");
    const shops = require("../js-snippets/shops.js");
    assert.equal(w.roads.length, places.ROADS.length);
    assert.equal(w.zones.length, places.ZONES.length);
    for (const shop of Object.values(shops.SHOPS)) {
        assert.ok(w.pins.some((p) => p.x === shop.pos.x && p.y === shop.pos.y && p.z === shop.pos.z), `${shop.label} is a pin`);
    }
    assert.equal(w.borders.length, 2);
});

test("movement: a browser can't report further than the fastest legal speed", () => {
    const a = { x: 0, y: 0 };
    assert.ok(allowedMove(a, { x: 2, y: 0 }, 250, FOOT_SPEED));
    assert.ok(!allowedMove(a, { x: 20, y: 0 }, 250, FOOT_SPEED));
    assert.ok(allowedMove(a, { x: 20, y: 0 }, 250, CAR_SPEED));
    assert.ok(!allowedMove(a, { x: 500, y: 0 }, 250, CAR_SPEED));
    assert.ok(!allowedMove(a, { x: 3, y: 0 }, 250, 0)); // downed: going nowhere
});

test("store: a name gets a key, and only that key plays it", () => {
    const file = tmpFile();
    const s = createStore(file);
    const first = s.claim("Tanner", undefined);
    assert.ok(first.ok && first.created && first.secret);
    s.saveCharacter("tanner", { cash: 5 });
    s.flush();
    const again = createStore(file);
    assert.equal(again.claim("TANNER", "nope").ok, false);
    assert.equal(again.claim("Tanner", undefined).ok, false);
    const back = again.claim("tanner", first.secret);
    assert.ok(back.ok);
    assert.deepEqual(back.saved, { cash: 5 });
    assert.equal(s.claim("x", undefined).ok, false); // too short
    assert.ok(!fs.readFileSync(file, "utf8").includes(first.secret), "the key itself is never written down");
});

test("router: targeted actions go to one player, shared ones to everyone", () => {
    const r = createRouter();
    const got = { 1: [], 2: [] };
    r.attach(1, (e) => got[1].push(e));
    r.attach(2, (e) => got[2].push(e));
    r.perform({ notify: [{ id: 1, msg: "hi" }], actions: [
        { type: "teleport", target: 2, pos: { x: 1, y: 2, z: 3 } },
        { type: "spawnVehicle", target: 1, model: "sultan", plate: "AB12", pos: { x: 0, y: 0, z: 0 } },
        { type: "setClock", hour: 9, minute: 0 },
    ] });
    assert.deepEqual(got[1].map((e) => e.type === "chat" ? e.msg : e.action.type), ["hi", "spawnVehicle", "setClock"]);
    assert.deepEqual(got[2].map((e) => e.action.type), ["teleport", "spawnVehicle", "setClock"]);
    assert.equal(r.vehicles.get("AB12").pos.x, 3);  // beside you, as on FiveM
    assert.equal(r.vehicles.get("AB12").locked, true);
    assert.equal(r.snapshot().vehicles.length, 1);
});

test("join, command and the event stream", async () => {
    const { p, base, call } = await start({ saveFile: tmpFile() });
    try {
        const page = await fetch(`${base}/`);
        assert.equal(page.status, 200);
        assert.match(page.headers.get("content-security-policy"), /default-src 'self'/);
        assert.equal((await fetch(`${base}/../server.js`)).status, 404);
        assert.equal((await fetch(`${base}/world.json`)).status, 200);

        const join = await call("/api/join", { name: "Tanner" });
        assert.equal(join.status, 200);
        assert.ok(join.body.token && join.body.secret);
        assert.match(join.body.welcome, /Welcome to/);
        assert.ok(join.body.hud.health);

        const help = await call("/api/command", { name: "help", args: [] }, join.body.token);
        assert.match(help.body.msg, /\/inventory/);
        const unknown = await call("/api/command", { name: "flyhack" }, join.body.token);
        assert.match(unknown.body.msg, /Unknown command/);
        const consoleOnly = await call("/api/command", { name: "givemoney", args: ["1", "cash", "999999"] }, join.body.token);
        assert.equal(consoleOnly.body.msg, "Console only.");
        assert.equal((await call("/api/command", { name: "help" }, "bad-token")).status, 401);

        // The HUD and a console grant both arrive on the stream
        const eventsP = collect(base, join.body.token, (ev) => ev.some((e) => e.type === "hud") && ev.some((e) => e.type === "chat"));
        await new Promise((r) => setTimeout(r, 100));
        p.pushHud();
        p.consoleCommand("giveitem 1 water 2");
        const events = await eventsP;
        assert.ok(events.some((e) => e.type === "hud" && e.hud.cash));
        assert.ok(events.some((e) => e.type === "chat"), "the player hears about the grant");
    } finally {
        await p.close();
    }
});

test("the server sets the height and refuses impossible moves", async () => {
    const { p, call, advance } = await start();
    try {
        const { body } = await call("/api/join", { name: "Walker" });
        const start = body.spawn.pos;
        advance(1000);
        const ok = await call("/api/state", { pos: { x: start.x + 5, y: start.y }, heading: 90, plate: null }, body.token);
        assert.equal(ok.body.ok, true);
        assert.equal(ok.body.pos.z, p.heightAt(start.x + 5, start.y), "z is the server's, not the browser's");

        advance(250);
        const jump = await call("/api/state", { pos: { x: start.x + 2000, y: start.y }, heading: 90, plate: null }, body.token);
        assert.equal(jump.body.ok, false);
        assert.equal(jump.body.pos.x, start.x + 5, "put back where the server last had them");

        const bad = await call("/api/state", { pos: { x: "a", y: 1 } }, body.token);
        assert.equal(bad.status, 400);
    } finally {
        await p.close();
    }
});

test("cars: only an unlocked car next to you, and it carries you faster than walking", async () => {
    const { p, call, advance } = await start();
    try {
        const { body } = await call("/api/join", { name: "Driver" });
        const at = body.spawn.pos;
        // A car of someone else's, parked right here and left unlocked
        p.router.perform({ actions: [{ type: "spawnVehicle", target: 99, model: "sultan", plate: "TEST01", pos: { x: at.x - 3, y: at.y, z: at.z } }] });
        advance(1000);
        let r = await call("/api/state", { pos: { x: at.x, y: at.y }, plate: "TEST01" }, body.token);
        assert.equal(r.body.driving, null, "locked: can't get in");

        p.router.perform({ actions: [{ type: "setVehicleLocked", plate: "TEST01", locked: false }] });
        advance(1000);
        r = await call("/api/state", { pos: { x: at.x, y: at.y }, plate: "TEST01" }, body.token);
        assert.equal(r.body.driving, "TEST01");

        advance(1000);
        r = await call("/api/state", { pos: { x: at.x + 60, y: at.y }, plate: "TEST01" }, body.token);
        assert.equal(r.body.ok, true, "60 units in a second is fine in a car");
        assert.equal(p.router.vehicles.get("TEST01").pos.x, at.x + 60, "the car went with them");

        // Out of fuel: back to walking pace
        p.router.perform({ actions: [{ type: "setVehicleState", plate: "TEST01", fuel: 0, tank: 60, engine: 1000, body: 1000 }] });
        advance(1000);
        r = await call("/api/state", { pos: { x: at.x + 120, y: at.y }, plate: "TEST01" }, body.token);
        assert.equal(r.body.ok, false);
    } finally {
        await p.close();
    }
});

test("a name already playing can't be joined twice, and wrong keys are limited", async () => {
    const { p, call } = await start();
    try {
        const first = await call("/api/join", { name: "Hayden" });
        assert.equal((await call("/api/join", { name: "hayden", secret: first.body.secret })).status, 409);
        await call("/api/leave", {}, first.body.token);
        for (let i = 0; i < 5; i++) assert.equal((await call("/api/join", { name: "Hayden", secret: "wrong" })).status, 403);
        assert.equal((await call("/api/join", { name: "Hayden", secret: first.body.secret })).status, 429);
    } finally {
        await p.close();
    }
});

test("characters and the world survive a restart", async () => {
    const file = tmpFile();
    let secret;
    {
        const { p, call } = await start({ saveFile: file });
        const j = await call("/api/join", { name: "Saver" });
        secret = j.body.secret;
        p.consoleCommand("givemoney 1 cash 777");
        await call("/api/leave", {}, j.body.token);
        await p.close();
    }
    {
        const { p, call } = await start({ saveFile: file });
        try {
            const j = await call("/api/join", { name: "Saver", secret });
            assert.equal(j.status, 200);
            const bal = await call("/api/command", { name: "balance" }, j.body.token);
            assert.match(bal.body.msg, /\$1,277/); // the starting $500 plus the 777 granted before the restart
        } finally {
            await p.close();
        }
    }
});

test("a player whose browser went away is logged off and saved", async () => {
    const file = tmpFile();
    const { p, call, advance } = await start({ saveFile: file });
    try {
        await call("/api/join", { name: "Ghost" });
        assert.equal(p.sessions().length, 1);
        advance(61 * 1000);
        p.sweep();
        assert.equal(p.sessions().length, 0);
        assert.ok(JSON.parse(fs.readFileSync(file, "utf8")).players.ghost.character);
    } finally {
        await p.close();
    }
});

test("oversized and non-JSON bodies are refused", async () => {
    const { p, base } = await start();
    try {
        const big = await fetch(`${base}/api/join`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "x".repeat(20000) }) });
        assert.equal(big.status, 413);
        const text = await fetch(`${base}/api/join`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "hi" });
        assert.equal(text.status, 415);
    } finally {
        await p.close();
    }
});
