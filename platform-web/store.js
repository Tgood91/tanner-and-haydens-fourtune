// ============================================================
// store.js — where characters and the world are kept between runs
//
// One JSON file. Characters are kept by name, and each name has a key:
// the first time a name plays, the server hands out a random key and
// keeps only its hash. The browser remembers the key; anyone else who
// types that name without it is turned away.
//
// Writes go to a temp file first and are renamed into place, so a crash
// mid-save can't leave half a file. On Render's free plan the disk is
// wiped on every restart, so this file is for running it yourself; a
// database (the Neon plan) is the next step for a hosted server.
// ============================================================

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const NAME_RE = /^[A-Za-z0-9 _.'-]{3,24}$/;

function keyOf(name) {
    return String(name).trim().replace(/\s+/g, " ").toLowerCase();
}

function hashSecret(secret, salt) {
    return crypto.scryptSync(String(secret), salt, 32).toString("hex");
}

function validName(name) {
    return typeof name === "string" && NAME_RE.test(name.trim());
}

function createStore(file = null) {
    let data = { version: 1, players: {}, world: null };
    if (file && fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        data = { version: 1, players: parsed.players || {}, world: parsed.world || null };
    }

    // { ok, secret?, saved, name } — secret only on a brand-new name
    function claim(name, secret) {
        if (!validName(name)) return { ok: false, msg: "Names are 3-24 letters, numbers, spaces, _ . ' or -." };
        const key = keyOf(name);
        const rec = data.players[key];
        if (!rec) {
            const fresh = crypto.randomBytes(18).toString("base64url");
            const salt = crypto.randomBytes(16).toString("hex");
            data.players[key] = { name: name.trim(), salt, hash: hashSecret(fresh, salt), character: null };
            return { ok: true, secret: fresh, saved: null, name: name.trim(), created: true };
        }
        if (typeof secret !== "string" || secret.length === 0) return { ok: false, msg: "That name is taken. Enter its key to play it." };
        const want = Buffer.from(rec.hash, "hex");
        const got = Buffer.from(hashSecret(secret, rec.salt), "hex");
        if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return { ok: false, msg: "Wrong key for that name." };
        return { ok: true, saved: rec.character, name: rec.name, created: false };
    }

    function saveCharacter(name, character) {
        const rec = data.players[keyOf(name)];
        if (rec && character) rec.character = character;
    }

    function saveWorld(world) {
        data.world = world;
    }

    function world() {
        return data.world;
    }

    function flush() {
        if (!file) return;
        fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(data));
        fs.renameSync(tmp, file);
    }

    return { claim, saveCharacter, saveWorld, world, flush, keyOf };
}

module.exports = { createStore, keyOf, validName, NAME_RE };
