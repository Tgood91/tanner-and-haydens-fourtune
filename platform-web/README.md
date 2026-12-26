# platform-web — Fourtune without FiveM

The game's rules live in `js-snippets/game.js` and don't depend on any engine. Until now the only
way to play them was the FiveM adapter (`fivem-server.js` / `fivem-client.js`). This folder is a
second platform, built the way the Calgary GTA game is built: a standalone 3D browser game with
nothing to install, a phone-first HUD and touch controls, and a server you can host on Render.

The difference from Calgary GTA: there, the browser holds the game. Here the **server** holds it,
because Fourtune is multiplayer roleplay. Every browser only draws the world and says what its
player did; money, items, jobs, cars and where you're allowed to be are all decided by the same
`game.js` the 175 tests already check.

## Run it

```
npm run web            # or: node platform-web/server.js
```

Then open http://localhost:3000 on a computer or phone on the same network. Node 20 or newer,
no `npm install`. The page loads three.js 0.170.0 from jsDelivr; nothing else leaves the server.

- `PORT` sets the port (default 3000).
- `FOURTUNE_SAVE` sets the save file (default `data/fourtune-save.json`, which git ignores).
- The terminal is the server console: `giveitem 1 water 2`, `givemoney 1 cash 500`, `settime 21 0`,
  `setjob 1 police 0`, plus `players` and `save`. Ctrl+C saves everyone and stops.

## Playing

| Desktop | Phone | What it does |
|---|---|---|
| W A S D / arrows | the stick | walk, or drive (A/D turn) |
| Shift | Run | run |
| F | F | get in or out of an unlocked car next to you |
| T, Enter or / | / | type a command: every `/command` in `js-snippets/README.md` works |
| M (scroll to zoom) | Map | top-down map |

The first time a name plays, the server gives it a key and the browser remembers it. To play that
character on another device, enter the key there. The server keeps only a hash of it.

## How it fits together

| File | What it does |
|---|---|
| `server.js` | The platform: plain Node `http`. Joins and leaves players, passes `/commands` to `game.command`, runs the world tick every minute, pushes the HUD every 2 s, autosaves every 5 min, logs off a browser that's been gone a minute |
| `router.js` | Turns each `{ notify, actions }` the game returns into events for the right browsers, and keeps the cars, dropped items and animals so a late joiner sees the same world |
| `movement.js` | The speed limits a reported move is held to (12 a second on foot, 95 in a car with fuel and an engine) |
| `store.js` | The save file: characters by name with their key's hash, and the world (trunks, crews, turf, sky, houses, impound). Written to a temp file and renamed, so a crash can't leave half a save |
| `world.js` | What the browser draws, read straight from the game data: the 73 roads and 16 districts in `places.js`, both city borders, and every pin with a height (shops, spawns, hospitals, job spots, supply, lots) |
| `public/terrain.mjs` | The ground: a smooth surface through every pin's height. Shared by both sides, so the server sets your height (the browser never chooses its own) and the browser draws the same hills |
| `public/client.mjs` | The 3D client (three.js): ground, roads, districts, pins, you, other players, cars, items, animals, day/night and weather, HUD, chat, minimap, touch controls |
| `web.test.js` | 12 checks: real server, real HTTP, part of `npm test` |

### What the server won't take from a browser

- **Height.** The browser sends x and y; the server sets z from the terrain.
- **Impossible moves.** Further than the speed limit allows since the last report, and you're put back.
  Downed means you don't move. An empty tank or a dead engine means walking pace.
- **Someone else's car.** You get in only if it's unlocked, within 6 units, and nobody's driving it.
- **Console commands.** `givemoney`, `giveitem` and the rest stay "Console only."
- **Big or broken requests.** Bodies over 8 KB, non-JSON, more than 12 arguments, or five wrong keys
  for a name in a minute are refused.

## Not done yet

1. **Not tried in a real browser yet.** The server and its API are tested; the 3D client passes a syntax
   check and uses only three.js 0.170.0 classes that exist, but nobody has looked at it on a screen.
2. **No shooting or damage.** Health only changes through the game's own rules (hunger, thirst, EMS).
   Guns, ammo and hunting kills need a weapon model in the client and a server check, like `ammo.js` does on FiveM.
3. **Flat placeholder ground.** The terrain only knows the pins' heights. `js-snippets/elevation.js` (the
   island's real heights) isn't used yet.
4. **Saves are a file.** On Render's free plan the disk is wiped on every restart, so a hosted server needs
   the database step (the Neon plan) before characters last there.
5. **No `render.yaml`.** Hosting it is a Render web service running `node platform-web/server.js`; nothing
   here deploys anything.
