// ============================================================
// server.js — the standalone web platform for the Fourtune game core
//
// game.js holds every rule and doesn't care what draws the world.
// fivem-server.js was one platform for it. This is another, with no
// game engine, no FXServer and nothing to install: plain Node serves a
// 3D browser client (public/) and runs the same game.js behind it.
//
// Same three jobs as any platform (see the top of game.js):
//   1. tell the game who joined/left and where they are
//   2. pass commands in:   game.command(ctx, "buy", ["water", "2"])
//   3. carry results out:  msg back to the caller, notify + actions
//      out to each browser's event stream (router.js)
//
// The server is the authority, as it is everywhere in this game:
// browsers report where they are, and the server decides whether that
// was possible (movement.js), sets the height itself (terrain.mjs),
// and only lets you into a car that's unlocked and next to you.
//
// HTTP API (JSON in, JSON out):
//   POST /api/join     { name, secret? } -> { token, id, secret?, spawn, world, snapshot }
//   POST /api/state    { pos:{x,y}, heading, plate|null } -> { ok, pos, driving }
//   POST /api/command  { name, args:[] } -> { msg }
//   POST /api/leave    {}
//   GET  /api/events?token=...  Server-Sent Events: chat, action, hud, player, left
//   GET  /world.json   roads, districts, borders and pins, for drawing
//
// Run it:  node platform-web/server.js   (PORT, FOURTUNE_SAVE to change)
// ============================================================

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { pathToFileURL } = require("url");

const { createGame } = require("../js-snippets/game.js");
const { HUD_EVERY_MS } = require("../js-snippets/hud.js");
const { MINUTES_PER_TICK } = require("../js-snippets/environment.js");
const { CITIES } = require("../js-snippets/cities.js");
const { buildWorld } = require("./world.js");
const { createStore, keyOf } = require("./store.js");
const { createRouter } = require("./router.js");
const mv = require("./movement.js");

const PUBLIC = path.join(__dirname, "public");
const MAX_BODY = 8 * 1024;
const TICK_MS = 60 * 1000;          // one world tick a real minute, as on FiveM
const AUTOSAVE_MS = 5 * 60 * 1000;
const SWEEP_MS = 15 * 1000;
const GONE_AFTER_MS = 60 * 1000;    // no event stream for this long = logged off
const KEEPALIVE_MS = 20 * 1000;
const FAILS_ALLOWED = 5;            // wrong keys per name per minute
const MAX_ARGS = 12;
const MAX_ARG_LEN = 64;

const MIME = {
    ".html": "text/html; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".webp": "image/webp",
};

// The page loads three.js from jsDelivr, pinned to one version; nothing else leaves the server.
const CSP = [
    "default-src 'self'",
    "script-src 'self' https://cdn.jsdelivr.net",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
].join("; ");

function securityHeaders(res) {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", CSP);
}

function sendJson(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, { "Content-Type": MIME[".json"], "Cache-Control": "no-store" });
    res.end(text);
}

function readJson(req) {
    return new Promise((resolve, reject) => {
        let size = 0;
        let tooBig = false;
        const chunks = [];
        req.on("data", (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY) {
                if (!tooBig) { tooBig = true; reject(Object.assign(new Error("Too large."), { status: 413 })); }
                return; // keep reading so the answer can be sent, but don't keep it
            }
            chunks.push(chunk);
        });
        req.on("end", () => {
            if (tooBig) return;
            if (chunks.length === 0) return resolve({});
            try {
                const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                resolve(v && typeof v === "object" && !Array.isArray(v) ? v : {});
            } catch { reject(Object.assign(new Error("bad json"), { status: 400 })); }
        });
        req.on("error", reject);
    });
}

function bearer(req) {
    const h = req.headers.authorization || "";
    return h.startsWith("Bearer ") ? h.slice(7).trim() : null;
}

// opts: { saveFile, timers (default true), now(), rng }
async function createPlatform(opts = {}) {
    const now = opts.now || (() => Date.now());
    const { createTerrain } = await import(pathToFileURL(path.join(PUBLIC, "terrain.mjs")).href);

    const game = createGame(opts.rng ? { rng: opts.rng } : {});
    const router = createRouter();
    const store = createStore(opts.saveFile || null);
    const world = buildWorld();
    const worldJson = JSON.stringify(world);
    const heightAt = createTerrain(world.pins);

    // Put the world back the way it was saved: trunks, crews, turf, sky, houses, lots
    const savedWorld = store.world();
    if (savedWorld) {
        if (savedWorld.trunks) game.loadTrunks(savedWorld.trunks);
        if (savedWorld.gangs) game.loadGangs(savedWorld.gangs);
        if (savedWorld.turf) game.loadTurf(savedWorld.turf);
        if (savedWorld.environment) game.loadEnvironment(savedWorld.environment);
        if (savedWorld.houses) game.loadHouses(savedWorld.houses);
        if (savedWorld.impound) game.loadImpound(savedWorld.impound);
    }

    const sessions = new Map();  // token -> session
    const byId = new Map();      // player id -> session
    const fails = new Map();     // name key -> [times]
    let nextId = 1;

    // The public file list is read once: only these names are ever served.
    const files = new Set(fs.readdirSync(PUBLIC).filter((f) => MIME[path.extname(f)]));

    function perform(result) {
        router.perform(result, (a) => {
            // The game moved someone (jail, release, respawn, revive): that's
            // where they are now, whatever their browser last said.
            const s = a.target !== undefined ? byId.get(a.target) : null;
            if (s && (a.type === "teleport" || (a.type === "revive" && a.pos))) {
                s.pos = { ...a.pos };
                s.driving = null;
                s.lastMoveAt = now();
            }
            if (s && a.type === "setCuffed") {
                s.cuffed = Boolean(a.cuffed);
                if (s.cuffed) s.driving = null;
            }
            if (a.type === "despawnVehicle") {
                for (const other of byId.values()) if (other.driving === a.plate) other.driving = null;
            }
        });
    }

    function publicPlayer(s) {
        return { id: s.id, name: s.name, pos: s.pos, heading: s.heading, plate: s.driving };
    }

    function others(except) {
        return [...byId.values()].filter((s) => s !== except && s.pos).map(publicPlayer);
    }

    function failedTooOften(key) {
        const t = now();
        const recent = (fails.get(key) || []).filter((x) => t - x < 60 * 1000);
        fails.set(key, recent);
        return recent.length >= FAILS_ALLOWED;
    }

    // ---------------- players ----------------
    function join(body) {
        const name = typeof body.name === "string" ? body.name : "";
        const key = keyOf(name || "");
        if (failedTooOften(key)) return [429, { error: "Too many wrong keys for that name. Wait a minute." }];
        for (const s of byId.values()) {
            if (keyOf(s.name) === key) return [409, { error: "That character is already playing." }];
        }
        const claim = store.claim(name, body.secret);
        if (!claim.ok) {
            if (claim.msg.startsWith("Wrong key")) fails.get(key).push(now());
            return [claim.msg.startsWith("Names") ? 400 : 403, { error: claim.msg }];
        }

        const id = nextId++;
        game.join(id, claim.name, claim.saved);
        const spot = game.loginSpawn(id);
        const s = {
            token: crypto.randomBytes(24).toString("base64url"),
            id, name: claim.name,
            pos: { ...spot.pos }, heading: spot.heading || 0,
            driving: null, cuffed: false,
            lastMoveAt: now(), lastSeen: now(), stream: null, keepAlive: null,
        };
        sessions.set(s.token, s);
        byId.set(id, s);
        if (claim.created) store.flush(); // the key's hash is on disk before the browser is told the key

        let welcome = `Welcome back, ${claim.name}. Try /help`;
        const c = game.get(id);
        if (spot.reason === "jail") welcome = `You still have ${c.jailMinutes} min left on your sentence.`;
        else if (spot.reason === "new") welcome = `Welcome to ${CITIES[spot.city].label}, you're at ${spot.label}. Try /help`;

        router.broadcast({ type: "player", player: publicPlayer(s) });
        return [200, {
            token: s.token, id, name: claim.name,
            secret: claim.secret || null,
            spawn: { pos: s.pos, heading: s.heading, label: spot.label, city: spot.city },
            world: game.worldState(),
            clockPerSecond: MINUTES_PER_TICK / (TICK_MS / 1000),
            snapshot: router.snapshot(),
            players: others(s),
            hud: game.hudFor(id, null),
            welcome,
        }];
    }

    function leave(s) {
        if (!sessions.has(s.token)) return;
        sessions.delete(s.token);
        byId.delete(s.id);
        if (s.keepAlive) clearInterval(s.keepAlive);
        if (s.stream) { try { s.stream.end(); } catch { /* already closed */ } }
        router.detach(s.id);
        const { saved, actions, notify } = game.leave(s.id);
        perform({ actions, notify });
        store.saveCharacter(s.name, saved);
        store.flush();
        router.broadcast({ type: "left", id: s.id });
    }

    // ---------------- where they are ----------------
    function state(s, body) {
        const t = now();
        if (!mv.isFinitePos(body.pos)) return [400, { error: "pos must be { x, y } numbers" }];
        if (t - s.lastMoveAt < mv.MIN_REPORT_MS) return [200, { ok: true, pos: s.pos, driving: s.driving }];
        const c = game.get(s.id);

        // Getting in: an unlocked car, right next to you, that isn't running out from under someone else
        const want = typeof body.plate === "string" && body.plate ? body.plate : null;
        if (want !== s.driving) {
            if (want === null) s.driving = null;
            else {
                const v = router.vehicles.get(want);
                const taken = [...byId.values()].some((o) => o !== s && o.driving === want);
                const near = v && Math.hypot(v.pos.x - s.pos.x, v.pos.y - s.pos.y) <= mv.ENTER_RANGE;
                if (v && !v.locked && near && !taken && !s.cuffed && !(c && c.downed)) s.driving = want;
                else s.driving = null;
            }
        }

        const car = s.driving ? router.vehicles.get(s.driving) : null;
        const engineOk = car && !(typeof car.fuel === "number" && car.fuel <= 0) && !(typeof car.engine === "number" && car.engine <= 0);
        let speed = car && engineOk ? mv.CAR_SPEED : mv.FOOT_SPEED;
        if (c && c.downed) speed = 0;

        const next = { x: body.pos.x, y: body.pos.y };
        if (!mv.allowedMove(s.pos, next, t - s.lastMoveAt, speed)) {
            s.lastMoveAt = t;
            return [200, { ok: false, pos: s.pos, driving: s.driving }];
        }

        s.pos = { x: next.x, y: next.y, z: heightAt(next.x, next.y) };
        s.heading = Number.isFinite(body.heading) ? body.heading : s.heading;
        s.lastMoveAt = t;
        perform(game.updatePosition(s.id, s.pos, t));
        if (car) {
            car.pos = { ...s.pos };
            car.heading = s.heading;
            perform(game.updateVehicle(s.driving, { pos: s.pos }, t));
        }
        for (const o of byId.values()) if (o !== s) router.sendTo(o.id, { type: "player", player: publicPlayer(s) });
        return [200, { ok: true, pos: s.pos, driving: s.driving }];
    }

    // ---------------- commands ----------------
    const commandNames = new Set(game.commandNames);

    function command(s, body) {
        const name = typeof body.name === "string" ? body.name.replace(/^\//, "").toLowerCase() : "";
        if (!commandNames.has(name)) return [200, { msg: `Unknown command /${name}. Try /help` }];
        const args = Array.isArray(body.args) ? body.args : [];
        if (args.length > MAX_ARGS || args.some((a) => typeof a !== "string" || a.length > MAX_ARG_LEN)) {
            return [400, { error: `Up to ${MAX_ARGS} arguments, each a string under ${MAX_ARG_LEN} characters.` }];
        }
        const near = s.driving || router.nearestVehicle(s.pos)?.plate || null;
        const result = game.command({ id: s.id, pos: s.pos, vehiclePlate: near, now: now() }, name, args);
        perform(result);
        return [200, { msg: result.msg || "" }];
    }

    // The server operator's console: the commands that are console-only in game.js.
    function consoleCommand(line) {
        const [name, ...args] = String(line).trim().split(/\s+/);
        if (!name) return "";
        if (name === "save") { autosave(); return "Saved."; }
        if (name === "players") return [...byId.values()].map((s) => `${s.id} ${s.name}`).join("\n") || "Nobody online.";
        const result = game.command({ isConsole: true }, name, args);
        perform(result);
        return result.msg || "";
    }

    // ---------------- clocks ----------------
    function tickNow(minutes = 1) {
        perform(game.tick(minutes, now()));
    }

    function pushHud() {
        for (const s of byId.values()) {
            const payload = game.hudFor(s.id, s.driving);
            if (payload) router.sendTo(s.id, { type: "hud", hud: payload });
        }
    }

    function sweep() {
        const t = now();
        for (const s of [...byId.values()]) {
            if (!s.stream && t - s.lastSeen > GONE_AFTER_MS) leave(s);
        }
    }

    function autosave() {
        const snap = game.saveAll();
        for (const [id, saved] of Object.entries(snap.players)) {
            const s = byId.get(Number(id));
            if (s) store.saveCharacter(s.name, saved);
        }
        store.saveWorld({
            trunks: snap.trunks, gangs: snap.gangs, turf: snap.turf,
            environment: snap.environment, houses: snap.houses, impound: snap.impound,
        });
        store.flush();
    }

    // ---------------- http ----------------
    function openStream(req, res, s) {
        if (s.stream) { try { s.stream.end(); } catch { /* replaced */ } }
        if (s.keepAlive) clearInterval(s.keepAlive);
        res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-store",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
        });
        res.write("retry: 2000\n\n");
        s.stream = res;
        s.lastSeen = now();
        router.attach(s.id, (event) => {
            if (s.stream === res) res.write(`data: ${JSON.stringify(event)}\n\n`);
        });
        s.keepAlive = setInterval(() => { if (s.stream === res) res.write(": keep-alive\n\n"); }, KEEPALIVE_MS);
        s.keepAlive.unref?.();
        req.on("close", () => {
            if (s.stream === res) {
                s.stream = null;
                s.lastSeen = now();
                clearInterval(s.keepAlive);
                s.keepAlive = null;
            }
        });
    }

    async function handle(req, res) {
        securityHeaders(res);
        const url = new URL(req.url, "http://local");
        const route = url.pathname;

        if (req.method === "GET") {
            if (route === "/api/events") {
                const s = sessions.get(url.searchParams.get("token") || "");
                if (!s) return sendJson(res, 401, { error: "Not logged in." });
                return openStream(req, res, s);
            }
            if (route === "/world.json") {
                res.writeHead(200, { "Content-Type": MIME[".json"], "Cache-Control": "no-cache" });
                return res.end(worldJson);
            }
            if (route === "/healthz") return sendJson(res, 200, { ok: true, players: byId.size });
            const file = route === "/" ? "index.html" : route.slice(1);
            if (files.has(file)) {
                res.writeHead(200, { "Content-Type": MIME[path.extname(file)], "Cache-Control": "no-cache" });
                return fs.createReadStream(path.join(PUBLIC, file)).pipe(res);
            }
            return sendJson(res, 404, { error: "Not found." });
        }

        if (req.method !== "POST" || !route.startsWith("/api/")) return sendJson(res, 405, { error: "Method not allowed." });
        if (!(req.headers["content-type"] || "").startsWith("application/json")) return sendJson(res, 415, { error: "Send JSON." });

        let body;
        try { body = await readJson(req); } catch (e) {
            res.setHeader("Connection", "close");
            return sendJson(res, e.status || 400, { error: e.message });
        }

        if (route === "/api/join") {
            const [status, out] = join(body);
            return sendJson(res, status, out);
        }

        const s = sessions.get(bearer(req) || "");
        if (!s) return sendJson(res, 401, { error: "Not logged in." });
        s.lastSeen = now();

        if (route === "/api/state") { const [status, out] = state(s, body); return sendJson(res, status, out); }
        if (route === "/api/command") { const [status, out] = command(s, body); return sendJson(res, status, out); }
        if (route === "/api/leave") { leave(s); return sendJson(res, 200, { ok: true }); }
        return sendJson(res, 404, { error: "Not found." });
    }

    const server = http.createServer((req, res) => {
        handle(req, res).catch((e) => {
            console.error(e);
            if (!res.headersSent) sendJson(res, 500, { error: "Server error." });
            else res.end();
        });
    });

    const timers = [];
    if (opts.timers !== false) {
        timers.push(setInterval(() => tickNow(1), TICK_MS));
        timers.push(setInterval(pushHud, HUD_EVERY_MS));
        timers.push(setInterval(sweep, SWEEP_MS));
        timers.push(setInterval(autosave, AUTOSAVE_MS));
        timers.push(setTimeout(() => tickNow(0), 2000)); // put the herd out now, not at the first minute
    }

    function listen(port = 0, host = "0.0.0.0") {
        return new Promise((resolve) => server.listen(port, host, () => resolve(server.address().port)));
    }

    async function close() {
        for (const t of timers) { clearInterval(t); clearTimeout(t); }
        for (const s of [...byId.values()]) leave(s);
        autosave();
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(() => resolve()));
    }

    return {
        server, listen, close, game, router, store, world, heightAt,
        tickNow, pushHud, sweep, autosave, consoleCommand,
        sessions: () => [...byId.values()],
    };
}

module.exports = { createPlatform, TICK_MS, GONE_AFTER_MS };

// ---------------- run it ----------------
if (require.main === module) {
    (async () => {
        const saveFile = process.env.FOURTUNE_SAVE || path.join(__dirname, "..", "data", "fourtune-save.json");
        const platform = await createPlatform({ saveFile });
        const port = await platform.listen(Number(process.env.PORT) || 3000);
        console.log(`Fourtune web platform on http://localhost:${port}  (saves to ${saveFile})`);
        console.log("Console: type a console command (giveitem 1 water 2, givemoney 1 cash 500, settime 21 0), players, save");

        const readline = require("readline");
        const rl = readline.createInterface({ input: process.stdin });
        rl.on("line", (line) => { const out = platform.consoleCommand(line); if (out) console.log(out); });

        let closing = false;
        const stop = async () => {
            if (closing) return;
            closing = true;
            console.log("Saving and stopping...");
            await platform.close();
            process.exit(0);
        };
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
    })().catch((e) => { console.error(e); process.exit(1); });
}
