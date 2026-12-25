// ============================================================
// client.mjs — the browser side of the Fourtune web platform
//
// This file draws the world and sends what the player does. It decides
// nothing that matters: money, items, jobs, who's down, which car you
// may drive, where you're allowed to be and how high the ground is are
// all the server's (server.js, which runs game.js). If the server
// refuses a move, the player is put back where it says.
//
// Coordinates: the game's (x, y, z) has y pointing north and z up.
// three.js has y up, so a game point (x, y, z) is drawn at (x, z, -y).
// Headings are the game's: degrees, 0 = north, counter-clockwise.
// ============================================================

import * as THREE from "https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js";
import { createTerrain } from "./terrain.mjs";

const $ = (id) => document.getElementById(id);

// ---------------- tuning (the server's limits are in movement.js) ----------------
const WALK = 5;              // units a second
const RUN = 9;               // the server allows 12
const TURN_FOOT = 150;       // degrees a second
const CAR_TOP = 70;          // the server allows 95
const CAR_ACCEL = 22;
const CAR_BRAKE = 40;
const CAR_DRAG = 0.6;
const CAR_TURN = 70;         // degrees a second at speed
const REPORT_MS = 250;       // how often the browser says where it is
const ENTER_RANGE = 5;
const LABEL_RANGE = 160;     // pins show their names this close

// ---------------- state ----------------
const api = { token: null };
const me = { id: null, name: "", pos: { x: 0, y: 0, z: 0 }, heading: 0, speed: 0, driving: null, cuffed: false, down: false };
const clock = { hour: 12, minute: 0, perSecond: 0.5, weather: "CLEAR" };
const vehicles = new Map(); // plate -> { data, mesh }
const others = new Map();   // id -> { data, mesh }
const pickups = new Map();
const animals = new Map();
const keys = new Set();
const touch = { x: 0, y: 0, run: false };
let world = null;
let heightAt = () => 0;
let mapView = false;
let mapHeight = 1600;

// ---------------- network ----------------
async function post(path, body = {}, { keepalive = false } = {}) {
    const headers = { "Content-Type": "application/json" };
    if (api.token) headers.Authorization = `Bearer ${api.token}`;
    const res = await fetch(path, { method: "POST", headers, body: JSON.stringify(body), keepalive });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(json.error || res.statusText), { status: res.status });
    return json;
}

// ---------------- three.js scene ----------------
const canvas = $("scene");
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(62, 1, 0.5, 9000);
const hemi = new THREE.HemisphereLight(0xcfe3ff, 0x4a3b2a, 0.9);
const sun = new THREE.DirectionalLight(0xffffff, 1.4);
scene.add(hemi, sun, sun.target);
scene.fog = new THREE.Fog(0x9cc3e6, 300, 2600);

function resize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
}
window.addEventListener("resize", resize);
resize();

const toScene = (p, lift = 0) => new THREE.Vector3(p.x, (p.z ?? heightAt(p.x, p.y)) + lift, -p.y);

function label(text, { size = 28, color = "#ffffff", scale = 1 } = {}) {
    const c = document.createElement("canvas");
    const ctx = c.getContext("2d");
    ctx.font = `700 ${size}px system-ui, sans-serif`;
    const w = Math.ceil(ctx.measureText(text).width) + 16;
    c.width = w;
    c.height = size + 14;
    ctx.font = `700 ${size}px system-ui, sans-serif`;
    ctx.fillStyle = "rgba(0,0,0,0.55)";
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.fillStyle = color;
    ctx.textBaseline = "middle";
    ctx.fillText(text, 8, c.height / 2);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
    const k = 0.05 * scale;
    sprite.scale.set(c.width * k, c.height * k, 1);
    sprite.renderOrder = 10;
    return sprite;
}

function hashColor(text) {
    let h = 0;
    for (const ch of String(text)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return new THREE.Color().setHSL((h % 360) / 360, 0.55, 0.55);
}

const CITY_TINT = { atlanta: new THREE.Color(0x8c5a3c), geepee: new THREE.Color(0xa39a5c), chicago: new THREE.Color(0x5f7466) };
const ROAD_COLOR = { highway: 0x2b2f33, arterial: 0x363a3f, street: 0x44484d, backroad: 0x6b5a45 };

function cityAt(y) {
    const [geepee, chicago] = world.borders;
    if (y >= chicago.y) return "chicago";
    if (y >= geepee.y) return "geepee";
    return "atlanta";
}

function bounds() {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    const add = (x, y, r = 0) => { minX = Math.min(minX, x - r); maxX = Math.max(maxX, x + r); minY = Math.min(minY, y - r); maxY = Math.max(maxY, y + r); };
    for (const r of world.roads) for (const p of r.points) add(p.x, p.y);
    for (const z of world.zones) add(z.center.x, z.center.y, z.radius);
    for (const p of world.pins) add(p.x, p.y);
    const m = 400;
    return { minX: minX - m, maxX: maxX + m, minY: minY - m, maxY: maxY + m };
}

function buildGround() {
    const b = bounds();
    const w = b.maxX - b.minX;
    const h = b.maxY - b.minY;
    const seg = 220;
    const geo = new THREE.PlaneGeometry(w, h, seg, seg);
    geo.rotateX(-Math.PI / 2);
    const pos = geo.attributes.position;
    const colors = new Float32Array(pos.count * 3);
    const cx = (b.minX + b.maxX) / 2;
    const cy = (b.minY + b.maxY) / 2;
    for (let i = 0; i < pos.count; i++) {
        const gx = pos.getX(i) + cx;
        const gy = -pos.getZ(i) + cy;
        pos.setX(i, gx);
        pos.setZ(i, -gy);
        pos.setY(i, heightAt(gx, gy) - 0.4);
        const tint = CITY_TINT[cityAt(gy)].clone().offsetHSL(0, 0, ((gx * 13 + gy * 7) % 7) / 300);
        colors.set([tint.r, tint.g, tint.b], i * 3);
    }
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geo.computeVertexNormals();
    scene.add(new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ vertexColors: true })));
}

// Each road is a ribbon laid on the ground, sampled every few units so it follows the terrain.
function buildRoads() {
    const byKind = {};
    for (const road of world.roads) {
        const verts = (byKind[road.kind] ||= []);
        const half = road.width / 2;
        for (let i = 0; i < road.points.length - 1; i++) {
            const a = road.points[i];
            const b = road.points[i + 1];
            const len = Math.hypot(b.x - a.x, b.y - a.y);
            if (len === 0) continue;
            const nx = -(b.y - a.y) / len;
            const ny = (b.x - a.x) / len;
            const steps = Math.max(1, Math.ceil(len / 12));
            for (let s = 0; s < steps; s++) {
                const t0 = s / steps;
                const t1 = (s + 1) / steps;
                const p0 = { x: a.x + (b.x - a.x) * t0, y: a.y + (b.y - a.y) * t0 };
                const p1 = { x: a.x + (b.x - a.x) * t1, y: a.y + (b.y - a.y) * t1 };
                const z0 = heightAt(p0.x, p0.y) + 0.15;
                const z1 = heightAt(p1.x, p1.y) + 0.15;
                const l0 = [p0.x + nx * half, z0, -(p0.y + ny * half)];
                const r0 = [p0.x - nx * half, z0, -(p0.y - ny * half)];
                const l1 = [p1.x + nx * half, z1, -(p1.y + ny * half)];
                const r1 = [p1.x - nx * half, z1, -(p1.y - ny * half)];
                verts.push(...l0, ...r0, ...l1, ...r0, ...r1, ...l1);
            }
        }
    }
    for (const [kind, verts] of Object.entries(byKind)) {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.Float32BufferAttribute(verts, 3));
        geo.computeVertexNormals();
        const mat = new THREE.MeshLambertMaterial({ color: ROAD_COLOR[kind] || ROAD_COLOR.street, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2 });
        scene.add(new THREE.Mesh(geo, mat));
    }
    // Names along the roads, shown up close like the pins
    for (const road of world.roads) {
        const mid = road.points[Math.floor(road.points.length / 2)];
        const s = label(road.name, { size: 22, color: "#d7dde2", scale: 1.2 });
        s.position.copy(toScene({ x: mid.x, y: mid.y }, 6));
        s.userData.near = { x: mid.x, y: mid.y, range: LABEL_RANGE * 2 };
        scene.add(s);
    }
}

function buildZones() {
    for (const z of world.zones) {
        const park = z.kind === "park";
        const geo = park ? new THREE.CircleGeometry(z.radius, 48) : new THREE.RingGeometry(z.radius - 3, z.radius, 96);
        geo.rotateX(-Math.PI / 2);
        const mat = new THREE.MeshBasicMaterial({ color: park ? 0x3f8f4f : 0xf2c14e, transparent: true, opacity: park ? 0.45 : 0.55, depthWrite: false });
        const mesh = new THREE.Mesh(geo, mat);
        mesh.position.copy(toScene(z.center, 0.3));
        scene.add(mesh);
        const s = label(z.name, { size: 34, color: park ? "#bdf0c6" : "#f2c14e", scale: 4 });
        s.position.copy(toScene(z.center, 60));
        scene.add(s);
    }
    const b = bounds();
    for (const border of world.borders) {
        const pts = [];
        for (let x = b.minX; x <= b.maxX; x += 40) pts.push(new THREE.Vector3(x, heightAt(x, border.y) + 1, -border.y));
        scene.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: 0xffffff })));
    }
}

function buildPins() {
    for (const p of world.pins) {
        const color = hashColor(p.source.split(".")[0]);
        const post = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.5, 4, 8), new THREE.MeshLambertMaterial({ color }));
        post.position.copy(toScene(p, 2));
        scene.add(post);
        const s = label(p.label, { size: 24, color: `#${color.getHexString()}` });
        s.position.copy(toScene(p, 6));
        s.userData.near = { x: p.x, y: p.y, range: LABEL_RANGE };
        scene.add(s);
    }
}

function personMesh(color, name) {
    const g = new THREE.Group();
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.4, 1.0, 4, 8), new THREE.MeshLambertMaterial({ color }));
    body.position.y = 0.9;
    const nose = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.4), new THREE.MeshLambertMaterial({ color: 0x111111 }));
    nose.position.set(0, 1.5, -0.45);
    g.add(body, nose);
    if (name) {
        const s = label(name, { size: 24 });
        s.position.y = 2.6;
        g.add(s);
    }
    scene.add(g);
    return g;
}

function carMesh(v) {
    const g = new THREE.Group();
    const color = hashColor(v.model);
    const body = new THREE.Mesh(new THREE.BoxGeometry(2, 0.9, 4.4), new THREE.MeshLambertMaterial({ color }));
    body.position.y = 0.7;
    const cabin = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.7, 2.2), new THREE.MeshLambertMaterial({ color: 0x1d2530 }));
    cabin.position.set(0, 1.45, 0.2);
    const plate = label(v.plate, { size: 22, color: "#111111" });
    plate.material.color = new THREE.Color(0xffffff);
    plate.position.y = 2.6;
    g.add(body, cabin, plate);
    scene.add(g);
    return g;
}

function place(mesh, pos, heading = 0) {
    mesh.position.copy(toScene(pos));
    mesh.rotation.y = THREE.MathUtils.degToRad(heading);
}

const mine = personMesh(0xf2c14e, null);

// ---------------- the world's things ----------------
function upsertVehicle(v) {
    let entry = vehicles.get(v.plate);
    if (!entry) { entry = { data: v, mesh: carMesh(v) }; vehicles.set(v.plate, entry); }
    entry.data = { ...entry.data, ...v };
    place(entry.mesh, entry.data.pos, entry.data.heading || 0);
}

function removeVehicle(plate) {
    const entry = vehicles.get(plate);
    if (entry) scene.remove(entry.mesh);
    vehicles.delete(plate);
    if (me.driving === plate) me.driving = null;
}

function upsertThing(map, item, make) {
    let entry = map.get(item.id);
    if (!entry) { entry = { data: item, mesh: make(item) }; map.set(item.id, entry); }
    entry.data = item;
    place(entry.mesh, item.pos, item.heading || 0);
}

function removeThing(map, id) {
    const entry = map.get(id);
    if (entry) scene.remove(entry.mesh);
    map.delete(id);
}

const pickupMesh = () => { const m = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.6, 0.6), new THREE.MeshLambertMaterial({ color: 0xffd166 })); scene.add(m); return m; };
const animalMesh = (a) => { const m = new THREE.Mesh(new THREE.BoxGeometry(0.7, 1, 1.6), new THREE.MeshLambertMaterial({ color: a.model.includes("boar") ? 0x3b2d22 : 0x8a6440 })); scene.add(m); return m; };

function upsertPlayer(p) {
    if (p.id === me.id) return;
    let entry = others.get(p.id);
    if (!entry) { entry = { data: p, mesh: personMesh(0x6ec6ff, p.name) }; others.set(p.id, entry); }
    entry.data = p;
    entry.mesh.visible = !p.plate;
    place(entry.mesh, p.pos, p.heading || 0);
    if (p.plate && vehicles.has(p.plate)) upsertVehicle({ plate: p.plate, pos: p.pos, heading: p.heading });
}

function removePlayer(id) {
    const entry = others.get(id);
    if (entry) scene.remove(entry.mesh);
    others.delete(id);
}

// ---------------- what the server sends ----------------
function applyAction(a) {
    switch (a.type) {
        case "teleport":
            me.pos = { ...a.pos };
            if (Number.isFinite(a.heading)) me.heading = a.heading;
            me.driving = null;
            me.speed = 0;
            break;
        case "revive":
            me.down = false;
            if (a.pos) me.pos = { ...a.pos };
            banner(null);
            break;
        case "setHealth":
            me.down = a.value <= 0;
            banner(me.down ? "You're down" : null);
            break;
        case "setCuffed":
            me.cuffed = Boolean(a.cuffed);
            if (me.cuffed) me.driving = null;
            break;
        case "setClock":
            clock.hour = a.hour;
            clock.minute = a.minute;
            if (a.weather) clock.weather = a.weather;
            break;
        case "setWeather":
            clock.weather = a.weather;
            break;
        case "spawnVehicle":
            upsertVehicle({ plate: a.plate, model: a.model, pos: a.pos, locked: a.locked });
            break;
        case "despawnVehicle":
            removeVehicle(a.plate);
            break;
        case "setVehicleLocked":
            if (vehicles.has(a.plate)) vehicles.get(a.plate).data.locked = a.locked;
            break;
        case "setVehicleState":
            if (vehicles.has(a.plate)) Object.assign(vehicles.get(a.plate).data, { fuel: a.fuel, tank: a.tank, engine: a.engine, body: a.body });
            break;
        case "pickupCreated": upsertThing(pickups, a, pickupMesh); break;
        case "pickupRemoved": removeThing(pickups, a.id); break;
        case "spawnAnimal": upsertThing(animals, a, animalMesh); break;
        case "despawnAnimal": removeThing(animals, a.id); break;
        default:
            // giveWeapon, setAmmo, setAppearance...: the HUD and chat already say what changed
            break;
    }
}

function onEvent(e) {
    if (e.type === "chat") say(e.msg);
    else if (e.type === "hud") renderHud(e.hud);
    else if (e.type === "action") applyAction(e.action);
    else if (e.type === "player") upsertPlayer(e.player);
    else if (e.type === "left") removePlayer(e.id);
}

function listen() {
    const es = new EventSource(`/api/events?token=${encodeURIComponent(api.token)}`);
    es.onmessage = (m) => { try { onEvent(JSON.parse(m.data)); } catch (err) { console.error(err); } };
    es.onerror = () => { if (es.readyState === EventSource.CLOSED) say("Lost the server. Reload the page to play again."); };
}

// ---------------- HUD and chat ----------------
function setBar(id, part) {
    const el = $(id);
    el.className = `bar ${part.level}`;
    el.querySelector("i").style.width = `${Math.max(0, Math.min(100, part.value))}%`;
}

function renderHud(h) {
    if (!h) return;
    setBar("bar-health", h.health);
    setBar("bar-hunger", h.hunger);
    setBar("bar-thirst", h.thirst);
    $("money").textContent = `${h.cash} cash · ${h.bank} bank · ${h.gold} gold`;
    $("job").textContent = h.crew ? `${h.job} · [${h.crew.tag}] ${h.crew.turf} turf` : h.job;
    $("flags").replaceChildren(...h.status.map((f) => { const s = document.createElement("span"); s.textContent = f.text; s.className = f.tone; return s; }));
    $("where").textContent = `${h.place} · ${h.cityLabel} ${h.cityCode}`;
    $("sky").textContent = h.time ? `${h.time} · ${h.weather}` : "";
    const car = $("car");
    if (h.vehicle) {
        car.classList.remove("hidden");
        car.textContent = `${h.vehicle.plate} · fuel ${h.vehicle.fuel.value}/${h.vehicle.fuel.tank} L · engine ${h.vehicle.engine}%`;
    } else car.classList.add("hidden");
    me.down = h.status.some((f) => f.text === "DOWN");
    me.cuffed = h.status.some((f) => f.text === "CUFFED");
}

function say(text, cls = "") {
    const log = $("log");
    for (const line of String(text).split("\n")) {
        const p = document.createElement("p");
        p.textContent = line;
        if (cls) p.className = cls;
        log.append(p);
    }
    while (log.children.length > 80) log.firstChild.remove();
    log.scrollTop = log.scrollHeight;
}

function banner(text) {
    const b = $("banner");
    if (!text) { b.classList.add("hidden"); return; }
    b.textContent = text;
    b.classList.remove("hidden");
}

async function sendLine(text) {
    const line = text.trim();
    if (!line) return;
    if (!line.startsWith("/")) { say("Commands start with /. Try /help"); return; }
    say(line, "me");
    const [name, ...args] = line.slice(1).split(/\s+/);
    try {
        const out = await post("/api/command", { name, args });
        if (out.msg) say(out.msg);
    } catch (err) { say(err.message); }
}

$("say").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $("line");
    sendLine(input.value);
    input.value = "";
    input.blur();
});

// ---------------- the minimap ----------------
const mini = $("minimap").getContext("2d");
function drawMinimap() {
    const size = 180;
    const range = 450;
    const k = size / (2 * range);
    mini.clearRect(0, 0, size, size);
    mini.save();
    mini.beginPath();
    mini.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
    mini.clip();
    const sx = (x) => size / 2 + (x - me.pos.x) * k;
    const sy = (y) => size / 2 - (y - me.pos.y) * k;
    for (const z of world.zones) {
        mini.strokeStyle = z.kind === "park" ? "#3f8f4f" : "rgba(242,193,78,0.6)";
        mini.beginPath();
        mini.arc(sx(z.center.x), sy(z.center.y), z.radius * k, 0, Math.PI * 2);
        mini.stroke();
    }
    for (const r of world.roads) {
        mini.strokeStyle = r.kind === "highway" ? "#e9eef2" : r.kind === "backroad" ? "#8a7356" : "#b7c0c8";
        mini.lineWidth = Math.max(1, r.width * k);
        mini.beginPath();
        r.points.forEach((p, i) => (i ? mini.lineTo(sx(p.x), sy(p.y)) : mini.moveTo(sx(p.x), sy(p.y))));
        mini.stroke();
    }
    mini.fillStyle = "#6ec6ff";
    for (const o of others.values()) mini.fillRect(sx(o.data.pos.x) - 2, sy(o.data.pos.y) - 2, 4, 4);
    mini.restore();
    // you: an arrow pointing the way you face (0 = north, counter-clockwise)
    mini.save();
    mini.translate(size / 2, size / 2);
    mini.rotate(-THREE.MathUtils.degToRad(me.heading));
    mini.fillStyle = "#f2c14e";
    mini.beginPath();
    mini.moveTo(0, -8);
    mini.lineTo(6, 6);
    mini.lineTo(-6, 6);
    mini.closePath();
    mini.fill();
    mini.restore();
}

// ---------------- input ----------------
const typing = () => document.activeElement === $("line") || document.activeElement?.tagName === "INPUT";

window.addEventListener("keydown", (e) => {
    if (typing()) return;
    const k = e.key.toLowerCase();
    if (k === "t" || k === "/" || k === "enter") { e.preventDefault(); $("line").focus(); if (k === "/") $("line").value = "/"; return; }
    if (k === "f") toggleCar();
    if (k === "m") toggleMap();
    keys.add(k);
});
window.addEventListener("keyup", (e) => keys.delete(e.key.toLowerCase()));
window.addEventListener("blur", () => keys.clear());
window.addEventListener("wheel", (e) => { if (mapView) mapHeight = Math.max(200, Math.min(6000, mapHeight * (e.deltaY > 0 ? 1.15 : 0.87))); });

function toggleMap() {
    mapView = !mapView;
    $("btn-map").classList.toggle("on", mapView);
}

function nearestCar() {
    let best = null;
    for (const { data } of vehicles.values()) {
        const d = Math.hypot(data.pos.x - me.pos.x, data.pos.y - me.pos.y);
        if (d <= ENTER_RANGE && (!best || d < best.d)) best = { d, data };
    }
    return best ? best.data : null;
}

function toggleCar() {
    if (me.driving) {
        const v = vehicles.get(me.driving)?.data;
        me.driving = null;
        me.speed = 0;
        if (v) { const r = THREE.MathUtils.degToRad(v.heading || 0); me.pos = { x: v.pos.x - Math.cos(r) * 2.2, y: v.pos.y - Math.sin(r) * 2.2, z: v.pos.z }; }
        return;
    }
    const car = nearestCar();
    if (!car) return say("No car within reach.");
    if (car.locked) return say(`${car.plate} is locked. /lock opens your own car.`);
    me.driving = car.plate; // the server confirms (or refuses) on the next report
    me.speed = 0;
    me.pos = { ...car.pos };
    me.heading = car.heading || 0;
}

// Touch: a stick for moving, buttons for the rest
const stick = $("stick");
const knob = $("knob");
let stickId = null;
stick.addEventListener("pointerdown", (e) => { stickId = e.pointerId; stick.setPointerCapture(e.pointerId); moveStick(e); });
stick.addEventListener("pointermove", (e) => { if (e.pointerId === stickId) moveStick(e); });
const endStick = (e) => { if (e.pointerId !== stickId) return; stickId = null; touch.x = 0; touch.y = 0; knob.style.left = "35px"; knob.style.top = "35px"; };
stick.addEventListener("pointerup", endStick);
stick.addEventListener("pointercancel", endStick);
function moveStick(e) {
    const r = stick.getBoundingClientRect();
    let dx = (e.clientX - (r.left + r.width / 2)) / (r.width / 2);
    let dy = (e.clientY - (r.top + r.height / 2)) / (r.height / 2);
    const m = Math.hypot(dx, dy);
    if (m > 1) { dx /= m; dy /= m; }
    touch.x = dx;
    touch.y = -dy;
    knob.style.left = `${35 + dx * 35}px`;
    knob.style.top = `${35 + dy * 35}px`;
}
$("btn-run").addEventListener("click", () => { touch.run = !touch.run; $("btn-run").classList.toggle("on", touch.run); });
$("btn-car").addEventListener("click", toggleCar);
$("btn-chat").addEventListener("click", () => { $("line").value = "/"; $("line").focus(); });
$("btn-map").addEventListener("click", toggleMap);

// ---------------- moving ----------------
function input() {
    let fwd = touch.y;
    let turn = -touch.x;
    if (keys.has("w") || keys.has("arrowup")) fwd += 1;
    if (keys.has("s") || keys.has("arrowdown")) fwd -= 1;
    if (keys.has("a") || keys.has("arrowleft")) turn += 1;
    if (keys.has("d") || keys.has("arrowright")) turn -= 1;
    return { fwd: Math.max(-1, Math.min(1, fwd)), turn: Math.max(-1, Math.min(1, turn)), run: keys.has("shift") || touch.run };
}

function step(dt) {
    if (typing()) keys.clear();
    const { fwd, turn, run } = input();
    if (me.down) { me.speed = 0; return; }

    if (me.driving) {
        const car = vehicles.get(me.driving)?.data;
        const dead = car && ((typeof car.fuel === "number" && car.fuel <= 0) || (typeof car.engine === "number" && car.engine <= 0));
        if (fwd > 0 && !dead) me.speed += CAR_ACCEL * fwd * dt;
        else if (fwd < 0) me.speed -= (me.speed > 0 ? CAR_BRAKE : CAR_ACCEL * 0.5) * -fwd * dt;
        me.speed -= me.speed * CAR_DRAG * dt;
        me.speed = Math.max(-15, Math.min(CAR_TOP, me.speed));
        const grip = Math.min(1, Math.abs(me.speed) / 12) * Math.sign(me.speed || 1);
        me.heading += turn * CAR_TURN * grip * dt;
    } else {
        me.heading += turn * TURN_FOOT * dt;
        me.speed = fwd * (run ? RUN : WALK);
    }
    me.heading = ((me.heading % 360) + 360) % 360;
    const r = THREE.MathUtils.degToRad(me.heading);
    // heading 0 = north (+y), counter-clockwise: forward is (-sin, cos)
    me.pos.x += -Math.sin(r) * me.speed * dt;
    me.pos.y += Math.cos(r) * me.speed * dt;
    me.pos.z = heightAt(me.pos.x, me.pos.y);
}

let reporting = false;
let lastReport = 0;
async function report(t) {
    if (reporting || t - lastReport < REPORT_MS) return;
    reporting = true;
    lastReport = t;
    const asked = me.driving;
    try {
        const out = await post("/api/state", { pos: { x: me.pos.x, y: me.pos.y }, heading: me.heading, plate: me.driving });
        if (!out.ok) { me.pos = { ...out.pos }; me.speed = 0; }
        if (asked && out.driving !== asked && me.driving === asked) {
            me.driving = out.driving;
            me.speed = 0;
            say("The car's locked, or you're not close enough to get in.");
        }
    } catch (err) {
        if (err.status === 401) say("Logged out by the server. Reload to play again.");
    } finally {
        reporting = false;
    }
}

// ---------------- sky ----------------
const DAY = new THREE.Color(0x9cc3e6);
const DUSK = new THREE.Color(0xe39a6a);
const NIGHT = new THREE.Color(0x0b1220);
function updateSky(dt) {
    clock.minute += clock.perSecond * dt;
    while (clock.minute >= 60) { clock.minute -= 60; clock.hour = (clock.hour + 1) % 24; }
    const h = clock.hour + clock.minute / 60;
    const daylight = Math.max(0, Math.sin(((h - 6) / 12) * Math.PI)); // 0 at 06:00 and 18:00, 1 at noon
    const sky = NIGHT.clone().lerp(daylight < 0.25 ? DUSK : DAY, Math.min(1, daylight * 3));
    const wet = /RAIN|THUNDER|FOG|SMOG|SNOW|BLIZZARD|OVERCAST|CLOUD/i.test(clock.weather);
    if (wet) sky.lerp(new THREE.Color(0x6d7680), 0.45);
    scene.background = sky;
    scene.fog.color.copy(sky);
    scene.fog.far = /FOG|SMOG|BLIZZARD/i.test(clock.weather) ? 600 : wet ? 1400 : 2600;
    sun.intensity = 0.15 + daylight * 1.4;
    hemi.intensity = 0.25 + daylight * 0.7;
    const ang = ((h - 6) / 12) * Math.PI;
    sun.position.set(me.pos.x + Math.cos(ang) * 800, 50 + Math.sin(ang) * 900, -me.pos.y - 300);
    sun.target.position.copy(toScene(me.pos));
}

// ---------------- the loop ----------------
const camPos = new THREE.Vector3();
let last = performance.now();
function frame(t) {
    const dt = Math.min(0.1, (t - last) / 1000);
    last = t;
    if (world && api.token) {
        step(dt);
        report(t);

        const car = me.driving ? vehicles.get(me.driving) : null;
        mine.visible = !car;
        if (car) { car.data.pos = { ...me.pos }; car.data.heading = me.heading; place(car.mesh, me.pos, me.heading); }
        else place(mine, me.pos, me.heading);

        const target = toScene(me.pos, 1.5);
        const r = THREE.MathUtils.degToRad(me.heading);
        if (mapView) {
            camPos.set(target.x, target.y + mapHeight, target.z + 0.01);
            camera.position.copy(camPos);
            camera.up.set(0, 0, -1);
            camera.lookAt(target);
        } else {
            const back = car ? 13 : 7;
            const up = car ? 5 : 3;
            const want = new THREE.Vector3(target.x + Math.sin(r) * back, target.y + up, target.z + Math.cos(r) * back);
            const groundUnder = heightAt(want.x, -want.z) + 1.5;
            if (want.y < groundUnder) want.y = groundUnder;
            camPos.lerp(want, 1 - Math.pow(0.001, dt));
            camera.position.copy(camPos);
            camera.up.set(0, 1, 0);
            camera.lookAt(target);
        }

        for (const obj of scene.children) {
            const near = obj.userData.near;
            if (near) obj.visible = mapView || Math.hypot(near.x - me.pos.x, near.y - me.pos.y) <= near.range;
        }
        updateSky(dt);
        drawMinimap();
    }
    renderer.render(scene, camera);
    requestAnimationFrame(frame);
}

// ---------------- logging in ----------------
const keyFor = (name) => `fourtune.key.${name.trim().toLowerCase()}`;
$("name").value = localStorage.getItem("fourtune.lastName") || "";
$("secret").value = localStorage.getItem(keyFor($("name").value)) || "";
$("name").addEventListener("input", () => { $("secret").value = localStorage.getItem(keyFor($("name").value)) || ""; });

async function play() {
    const name = $("name").value.trim();
    const secret = $("secret").value.trim();
    $("login-error").textContent = "";
    try {
        if (!world) {
            world = await (await fetch("/world.json")).json();
            heightAt = createTerrain(world.pins);
            buildGround();
            buildRoads();
            buildZones();
            buildPins();
        }
        const out = await post("/api/join", { name, secret: secret || undefined });
        api.token = out.token;
        me.id = out.id;
        me.name = out.name;
        me.pos = { ...out.spawn.pos };
        me.heading = out.spawn.heading || 0;
        clock.hour = out.world.hour ?? clock.hour;
        clock.minute = out.world.minute ?? clock.minute;
        clock.weather = out.world.weather || clock.weather;
        clock.perSecond = out.clockPerSecond || clock.perSecond;
        localStorage.setItem("fourtune.lastName", out.name);
        if (out.secret) localStorage.setItem(keyFor(out.name), out.secret);

        for (const v of out.snapshot.vehicles) upsertVehicle(v);
        for (const p of out.snapshot.pickups) upsertThing(pickups, p, pickupMesh);
        for (const a of out.snapshot.animals) upsertThing(animals, a, animalMesh);
        for (const p of out.players) upsertPlayer(p);
        camPos.copy(toScene(me.pos, 8));

        $("login").classList.add("hidden");
        for (const id of ["hud", "chat", "minimap"]) $(id).classList.remove("hidden");
        if (matchMedia("(pointer: coarse)").matches) $("touch").classList.remove("hidden");
        renderHud(out.hud);
        say(out.welcome);
        if (out.secret) say(`Your key for ${out.name} is ${out.secret}. This browser remembers it. Keep a copy to play ${out.name} anywhere else.`);
        listen();
    } catch (err) {
        $("login-error").textContent = err.message;
    }
}

$("play").addEventListener("click", play);
$("secret").addEventListener("keydown", (e) => { if (e.key === "Enter") play(); });
$("name").addEventListener("keydown", (e) => { if (e.key === "Enter") play(); });
window.addEventListener("pagehide", () => { if (api.token) post("/api/leave", {}, { keepalive: true }).catch(() => {}); });

requestAnimationFrame(frame);
