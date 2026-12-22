// ==UserScript==
// @name         planets.nu Info Sender
// @namespace    planets-info-sender
// @version      0.1.2
// @description  Sends planet, starbase, ship, minefield and map marking data to other players as coded in-game messages, and takes received data over into notes, drawings and map markers.
// @license      Apache-2.0
// @match        https://planets.nu/*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

/*
 * Sender: picks objects on the map, chooses recipients and sends them as an
 * in-game message. The message carries a short readable summary and a coded
 * block "#PIS1:...#" (base64url JSON with a CRC32), split into several
 * messages when it is long.
 *
 * Receiver: the script finds coded blocks in the game chat (mcenter,
 * nu.api.loadConversations / loadMessages) and in the turn messages
 * (vgap.mymessages) and lists them. Nothing is taken over until the player
 * accepts an item:
 *   - planet and starbase data: prepended to the planet's note; a planet
 *     the player does not know yet also becomes a map marker
 *   - map markings: added to a layer of the client's drawing tool
 *   - ships and minefields: stored as the script's own map markers in a
 *     private game note, drawn on the map, can be hidden
 *
 * Received data is only read: it is checked field by field and never run.
 * Studied from the planets.nu client nu.js 1.24: vgap.sendMessage,
 * vgap.processSendMessage, vgap.getNote, vgap.saveObjectNote, vgap.save,
 * vgap.map.drawingtool, vgap.map.checkForHit, vgap.map.centerMap.
 */
(function () {
    "use strict";

    const PLUGIN_NAME = "InfoSender";
    const STORAGE_PREFIX = "planets-info-sender:";
    const BLOCK_TAG = "PIS1"; // marks a coded block; the number is the format version
    const FORMAT_VERSION = 1;
    const CHUNK_SIZE = 1500; // coded characters per message; the server's limit is not known
    const MARKER_NOTE = { id: 0, type: -517331 }; // the script's private game note for ship / minefield markers
    const DRAWING_NOTE = { id: 0, type: -133919 }; // the client's drawing tool layers
    const PLANET_NOTE_TYPE = 1;
    const MAX_ITEMS = 40; // per sending
    const MAX_MARKERS = 500; // kept in the marker note; the oldest go first
    const MAX_MARKUPS = 200; // per marking item
    const MAX_TEXT = 100;
    const SEND_TIMEOUT_MS = 30000;
    const PICK_RADIUS_PX = 12; // how close a click must be to a drawing to offer it
    const BUTTON_LABEL = "Send Info";
    const BUTTON_ORDER = 50;
    const COLORS = { ship: "#ffb347", minefield: "#ff6ad5", planet: "#7fdc8f", starbase: "#7fdc8f" };

    const BLOCK_RE = new RegExp("#" + BLOCK_TAG + ":([A-Za-z0-9]{6}):(\\d{1,3})/(\\d{1,3}):([A-Za-z0-9_-]+):([0-9a-f]{8})#", "g");

    let compatible = true;
    let panel = null;
    let toggle = null;
    let tab = "send";
    let selection = []; // items to send
    let candidates = []; // items found by the last pick
    let recipients = new Set();
    let confirming = false;
    let sending = false;
    let status = ""; // last send result
    let pick = "off"; // "off" | "armed" | "pressed"
    let pickPoint = null;
    let swallowClickUntil = 0;
    let loadedGame = null;
    let chatLoading = false;
    // Chat messages with a coded block, by message id: { userid, body }.
    const chatMessages = new Map();

    // ---------- game adapter ----------
    // The only place that touches the planets.nu client (vgap). All of it is
    // the client's internal code, not a public API, so a client update may
    // change it. missingFeatures() names what the script needs and no longer
    // finds; the script then turns itself off instead of doing wrong things.

    const isFn = (f) => typeof f === "function";

    const REQUIRED_FEATURES = [
        ["vgap.registerPlugin", () => isFn(vgap.registerPlugin)],
        ["vgap.planets / players / minefields", () =>
            Array.isArray(vgap.planets) && Array.isArray(vgap.players) && Array.isArray(vgap.minefields)],
        ["vgap.getPlanet / getShip / getStarbase / getPlayer / getRace / getHull", () =>
            isFn(vgap.getPlanet) && isFn(vgap.getShip) && isFn(vgap.getStarbase) && isFn(vgap.getPlayer) &&
            isFn(vgap.getRace) && isFn(vgap.getHull)],
        ["vgap.planetAt / shipsAt / minefieldsAt", () => isFn(vgap.planetAt) && isFn(vgap.shipsAt) && isFn(vgap.minefieldsAt)],
        ["vgap.sendMessage / processSendMessage", () => isFn(vgap.sendMessage) && isFn(vgap.processSendMessage)],
        ["vgap.getNote / saveObjectNote / save", () => isFn(vgap.getNote) && isFn(vgap.saveObjectNote) && isFn(vgap.save)],
        ["vgap.map.draw / centerMap / checkForHit", () =>
            !!vgap.map && isFn(vgap.map.draw) && isFn(vgap.map.centerMap) && isFn(vgap.map.checkForHit)],
        ["vgap.map.screenX / screenY / mapX / mapY", () =>
            isFn(vgap.map.screenX) && isFn(vgap.map.screenY) && isFn(vgap.map.mapX) && isFn(vgap.map.mapY)],
        ["vgap.map.ctx / canvas / zoom", () =>
            !!vgap.map.ctx && isFn(vgap.map.ctx.arc) && vgap.map.canvas instanceof HTMLCanvasElement && typeof vgap.map.zoom === "number"],
        ["vgap.map.drawingtool", () => !!vgap.map.drawingtool && Array.isArray(vgap.map.drawingtool.overlays)],
    ];

    const game = {
        // The client script has loaded.
        loaded() {
            return typeof vgap !== "undefined" && !!vgap && isFn(vgap.registerPlugin);
        },

        // A game is open and its turn data exists.
        ready() {
            return game.loaded() && !!vgap.map && !!vgap.player && vgap.player.id > 0 && Array.isArray(vgap.planets);
        },

        missingFeatures() {
            return REQUIRED_FEATURES.filter(([, test]) => {
                try {
                    return !test();
                } catch (e) {
                    return true;
                }
            }).map(([name]) => name);
        },

        gameId() {
            return vgap.game && vgap.game.id ? vgap.game.id : null;
        },

        playerId() {
            return vgap.player.id;
        },

        // The turn shown; 0 if unknown.
        turn() {
            return (vgap.settings && vgap.settings.turn) || vgap.nowTurn || 0;
        },

        // Changes are possible: the current turn, not a past one, and not a view-only mode.
        writable() {
            return !vgap.inHistory && !vgap.isAdminView && !vgap.editmode && !vgap.readOnly &&
                !(vgap.isMentorView && !vgap.canmessage);
        },

        registerPlugin(hooks, name) {
            vgap.registerPlugin(hooks, name);
        },

        // "Race (user name)" of a player id, or "unowned" / "player N".
        playerLabel(id) {
            if (!(id > 0)) return "unowned";
            try {
                const player = vgap.getPlayer(id);
                if (!player) return "player " + id;
                const race = vgap.getRace(player.raceid);
                const raceName = race ? race.shortname || race.name : "";
                return (raceName || "player " + id) + (player.username ? " (" + player.username + ")" : "");
            } catch (e) {
                return "player " + id;
            }
        },

        // The other players of the game.
        otherPlayers() {
            return vgap.players
                .filter((p) => p.id > 0 && p.id !== vgap.player.id)
                .map((p) => ({ id: p.id, label: game.playerLabel(p.id) }));
        },

        hullName(hullId) {
            try {
                const hull = vgap.getHull(hullId);
                return hull ? hull.name : "hull " + hullId;
            } catch (e) {
                return "hull " + hullId;
            }
        },

        planet(id) {
            const p = vgap.getPlanet(id);
            return p && p.id > 0 ? p : null;
        },

        starbase(planetId) {
            return vgap.getStarbase(planetId) || null;
        },

        // Real minefields only: no sphere copies, no empty fields.
        minefieldsAt(x, y) {
            return vgap.minefieldsAt(x, y).filter((mf) => mf.id > 0 && mf.units > 0);
        },

        // The planet or ship the client would select at this map point, or null.
        hitAt(x, y) {
            try {
                return vgap.map.checkForHit(x, y) || null;
            } catch (e) {
                return null;
            }
        },

        planetAt(x, y) {
            const p = vgap.planetAt(x, y);
            return p && p.id > 0 ? p : null;
        },

        shipsAt(x, y) {
            return (vgap.shipsAt(x, y) || []).filter((s) => s.id > 0);
        },

        layers() {
            return vgap.map.drawingtool.overlays;
        },

        // ----- messages -----
        // planets.nu has two kinds of player messages: the turn messages
        // (vgap.mymessages) and the game chat, conversations of the activity
        // feed that the client's messaging sidebar shows (mcenter, nu.api).
        // Messages sent with vgap.sendMessage arrive in the chat. Both are
        // read; the chat is optional, so a missing part does not turn the
        // script off.

        // Player messages as { body, from, turn }. from is the sending player
        // as the server stored it, 0 for own messages and unknown senders.
        playerMessages() {
            const list = [];
            for (const m of Array.isArray(vgap.mymessages) ? vgap.mymessages : [])
                if (m) list.push({ body: m.body, from: game.messagePartner(m), turn: Number(m.turn) || 0 });
            for (const m of chatMessages.values())
                list.push({ body: m.body, from: game.playerOfAccount(m.userid), turn: 0 });
            return list;
        },

        // The player of this game with this account id; 0 for the own account.
        playerOfAccount(accountId) {
            if (!accountId) return 0;
            const player = vgap.players.find((p) => p.accountid && String(p.accountid) === String(accountId));
            return player && player.id !== vgap.player.id ? player.id : 0;
        },

        chatAvailable() {
            return typeof nu !== "undefined" && !!nu && !!nu.api && isFn(nu.api.loadConversations) && isFn(nu.api.loadMessages);
        },

        // Wraps the client's chat display once, so every chat message the
        // client loads anyway (its inbox is polled every minute) is seen,
        // without requests of its own.
        watchChat(onData) {
            if (typeof mcenter === "undefined" || !mcenter) return;
            for (const name of ["showMessages", "processGameInbox"]) {
                const original = mcenter[name];
                if (!isFn(original) || original.infoSenderWrapped) continue;
                const wrapped = function (data, ...rest) {
                    try {
                        onData(data);
                    } catch (e) {
                        console.warn("[" + PLUGIN_NAME + "] reading chat failed", e);
                    }
                    return original.call(this, data, ...rest);
                };
                wrapped.infoSenderWrapped = true;
                mcenter[name] = wrapped;
            }
        },

        // Loads every chat conversation of the game with the client's own
        // requests. done() is called when all have answered or time is up.
        loadChat(onData, done) {
            const gameId = game.gameId();
            let finished = false;
            const finish = () => {
                if (finished) return;
                finished = true;
                clearTimeout(timer);
                done();
            };
            const timer = setTimeout(finish, SEND_TIMEOUT_MS);
            nu.api.loadConversations("game" + gameId, 50, 1, (data) => {
                onData(data);
                const conversations = data && Array.isArray(data.conversations) ? data.conversations : [];
                let open = conversations.length;
                if (open === 0) return finish();
                for (const c of conversations) {
                    nu.api.loadMessages(c.conversationurl, gameId, (messages) => {
                        onData(messages);
                        if (--open === 0) finish();
                    });
                }
            });
        },

        // The other player of a player message, as the server stored it: the
        // client lists a message under a player when ownerid or target is
        // that player (dash.showPlayerMessages). 0 if there is none.
        messagePartner(message) {
            if (!message) return 0;
            const me = vgap.player.id;
            const owner = Number(message.ownerid);
            const target = Number(message.target);
            const other = owner === me ? target : owner;
            return other > 0 && other !== me ? other : 0;
        },

        // Sends one message and resolves when the server confirmed it. The
        // client has no callback for this: its answer goes to
        // vgap.processSendMessage, which is wrapped for the time of the call.
        sendMessage(toIds, body) {
            return new Promise((resolve, reject) => {
                if (vgap.sendingMessage) return reject(new Error("Another message is being sent."));
                if (vgap.disconnect) return reject(new Error("planets.nu is disconnected."));
                const original = vgap.processSendMessage;
                let timer = null;
                const restore = () => {
                    vgap.processSendMessage = original;
                    clearTimeout(timer);
                };
                timer = setTimeout(() => {
                    restore();
                    const error = new Error("planets.nu did not confirm the message.");
                    error.timeout = true;
                    reject(error);
                }, SEND_TIMEOUT_MS);
                vgap.processSendMessage = function (result) {
                    restore();
                    try {
                        original.call(this, result);
                    } catch (e) {
                        console.warn("[" + PLUGIN_NAME + "] client failed to show the sent message", e);
                    }
                    if (result && result.success) resolve();
                    else reject(new Error((result && result.error) || "The message was not sent."));
                };
                vgap.sendMessage(toIds.join(",") + ",", body);
                if (!vgap.sendingMessage) {
                    restore();
                    reject(new Error("planets.nu did not send the message."));
                }
            });
        },

        // ----- notes -----

        planetNote(planetId) {
            return vgap.getNote(planetId, PLANET_NOTE_TYPE);
        },

        // Writes a planet's note the way the client's note editor does. The
        // body is not put through cleanUserInput again: that would turn
        // entities such as &lt; in the player's own text into tags. A planet
        // this player does not know yet (planet null) still gets its note:
        // the client attaches it when the planet becomes known.
        setPlanetNote(planetId, planet, body) {
            const note = vgap.getNote(planetId, PLANET_NOTE_TYPE);
            note.body = String(body);
            note.changed = 1;
            if (!planet) return;
            planet.note = note.body || note.color ? note : null;
            if (isFn(vgap.setPlanetColors)) vgap.setPlanetColors(planet);
        },

        // The raw text of a private object note ("" if there is none).
        objectNoteBody(ref) {
            const note = vgap.getNote(ref.id, ref.type);
            return note && typeof note.body === "string" ? note.body : "";
        },

        saveObjectNote(ref, value) {
            vgap.saveObjectNote(ref.id, ref.type, value);
        },

        // Sends changed notes to the server with the client's own save.
        save() {
            try {
                vgap.save();
            } catch (e) {
                console.warn("[" + PLUGIN_NAME + "] save failed", e);
            }
        },

        // ----- map -----

        redraw() {
            vgap.map.draw();
        },

        goTo(x, y) {
            vgap.map.centerMap(x, y, true);
            vgap.map.draw();
        },

        context() {
            return vgap.map.ctx;
        },

        zoom() {
            return vgap.map.zoom;
        },

        toScreen(x, y) {
            return { x: vgap.map.screenX(x), y: vgap.map.screenY(y) };
        },

        // Mouse position to map coordinates, the way the client does it (map.showInfo).
        toMap(clientX, clientY) {
            return { x: Math.round(vgap.map.mapX(clientX)), y: Math.round(vgap.map.mapY(clientY)) };
        },

        isMapCanvas(target) {
            return target === vgap.map.canvas;
        },
    };

    // ---------- storage ----------

    function readJson(key, fallback) {
        try {
            const raw = localStorage.getItem(STORAGE_PREFIX + key);
            return raw ? JSON.parse(raw) : fallback;
        } catch (e) {
            return fallback;
        }
    }

    function writeJson(key, value) {
        try {
            localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(value));
        } catch (e) {
            // storage full or blocked: the script still works for this session
        }
    }

    // What the player did with received messages, per game:
    // { messageId: { accepted: [item index, ...], dismissed: bool } }
    function handledKey() {
        return "handled:" + (game.gameId() || "unknown");
    }

    function loadHandled() {
        const value = readJson(handledKey(), {});
        return value && typeof value === "object" ? value : {};
    }

    function markHandled(messageId, change) {
        const handled = loadHandled();
        const entry = handled[messageId] || { accepted: [], dismissed: false };
        if (change.accepted !== undefined && !entry.accepted.includes(change.accepted)) entry.accepted.push(change.accepted);
        if (change.dismissed !== undefined) entry.dismissed = change.dismissed;
        handled[messageId] = entry;
        writeJson(handledKey(), handled);
    }

    // Which marker kinds are drawn (a display choice of this browser).
    // Starbase markers go with the planet markers.
    function loadShown() {
        const shown = readJson("shown", {});
        const planet = shown.planet !== false;
        return { ship: shown.ship !== false, minefield: shown.minefield !== false, planet, starbase: planet };
    }

    // ---------- values ----------
    // Every value that comes from a message goes through these, so the rest
    // of the script only sees numbers in range and short plain texts.

    function int(value, min, max) {
        if (value === null || value === undefined || value === "") return null; // Number(null) would be 0
        const n = Math.round(Number(value));
        if (!Number.isFinite(n)) return null;
        return Math.max(min, Math.min(max, n));
    }

    // The client marks unknown values with a negative number; they become null ("?").
    function known(n) {
        return n === null || n < 0 ? null : n;
    }

    function num(value) {
        return known(int(value, -1, 1e9));
    }

    function text(value, max) {
        if (value === null || value === undefined) return "";
        // No < > or & at all: the client shows note texts as HTML, and an entity
        // such as &lt; would turn into a tag there.
        return String(value).replace(/<[^>]*>/g, "").replace(/[<>&]/g, "").replace(/[\u0000-\u001f\u007f]/g, " ")
            .trim().slice(0, max || MAX_TEXT);
    }

    function color(value) {
        const c = String(value || "");
        return /^#[0-9a-fA-F]{3,8}$/.test(c) ? c : "#ffffff";
    }

    function coord(value) {
        return int(value, -100000, 100000);
    }

    // ---------- items ----------
    // An item is one thing to send. read*() builds it from the client's
    // objects on the sender's side; sanitizeItem() checks it on the
    // receiver's side (and on the sender's, so both see the same).

    function minerals(source, prefix) {
        return {
            neu: num(source[prefix + "neutronium"]),
            dur: num(source[prefix + "duranium"]),
            tri: num(source[prefix + "tritanium"]),
            mol: num(source[prefix + "molybdenum"]),
        };
    }

    function readPlanet(p, turn) {
        return {
            kind: "planet", id: p.id, name: p.name, x: p.x, y: p.y, owner: p.ownerid,
            turn: p.infoturn > 0 ? p.infoturn : turn,
            fc: p.friendlycode, temp: p.temp, clans: p.clans,
            natives: { race: p.nativeracename, gov: p.nativegovernmentname, clans: p.nativeclans },
            surface: minerals(p, ""), ground: minerals(p, p.groundneutronium < 0 && p.totalneutronium > 0 ? "total" : "ground"),
            density: minerals(p, "density"),
            mc: p.megacredits, supplies: p.supplies, mines: p.mines, factories: p.factories, defense: p.defense,
        };
    }

    function readStarbase(p, sb, turn) {
        return {
            kind: "starbase", id: p.id, name: p.name, x: p.x, y: p.y, owner: p.ownerid,
            turn: p.infoturn > 0 ? p.infoturn : turn,
            defense: sb.defense, fighters: sb.fighters, damage: sb.damage,
            tech: { hull: sb.hulltechlevel, engine: sb.enginetechlevel, beam: sb.beamtechlevel, torp: sb.torptechlevel },
        };
    }

    function readShip(s, turn) {
        return {
            kind: "ship", id: s.id, name: s.name, owner: s.ownerid, hullId: s.hullid, hull: game.hullName(s.hullid),
            x: s.x, y: s.y, heading: s.heading, warp: s.warp, mass: s.mass,
            turn: s.infoturn > 0 ? s.infoturn : turn,
        };
    }

    function readMinefield(mf, turn) {
        return {
            kind: "minefield", id: mf.id, owner: mf.ownerid, x: mf.x, y: mf.y, radius: mf.radius, units: mf.units,
            web: !!mf.isweb, turn: mf.infoturn > 0 ? mf.infoturn : turn,
        };
    }

    function readMarking(layerName, markups) {
        return { kind: "marking", layer: layerName, markups };
    }

    function sanitizeMinerals(m) {
        m = m && typeof m === "object" ? m : {};
        return { neu: num(m.neu), dur: num(m.dur), tri: num(m.tri), mol: num(m.mol) };
    }

    function sanitizeMarkup(m) {
        if (!m || typeof m !== "object") return null;
        const c = color(m.color);
        switch (m.type) {
            case "point":
                return { type: "point", x: coord(m.x), y: coord(m.y), text: text(m.text), snapto: true, attr: { stroke: c }, color: c };
            case "text": {
                const t = text(m.text);
                return t ? { type: "text", x: coord(m.x), y: coord(m.y), text: t, attr: { fill: c }, color: c } : null;
            }
            case "circle": {
                const r = int(m.r, 1, 5000);
                return r ? { type: "circle", x: coord(m.x), y: coord(m.y), r, attr: { stroke: c }, color: c } : null;
            }
            case "line": {
                const points = (Array.isArray(m.points) ? m.points : []).slice(0, 100)
                    .map((p) => ({ x: coord(p && p.x), y: coord(p && p.y) }))
                    .filter((p) => p.x !== null && p.y !== null);
                return points.length >= 2 ? { type: "line", points, attr: { stroke: c }, color: c } : null;
            }
            default:
                return null;
        }
    }

    function hasPosition(m) {
        return m.type === "line" || (m.x !== null && m.y !== null);
    }

    // A checked copy of an item, or null if it is not usable.
    function sanitizeItem(item) {
        if (!item || typeof item !== "object") return null;
        const base = { id: int(item.id, 1, 1e7), owner: int(item.owner, 0, 100), turn: int(item.turn, 0, 10000) };
        const at = { x: coord(item.x), y: coord(item.y) };
        switch (item.kind) {
            case "planet":
                if (!base.id || at.x === null || at.y === null) return null;
                return {
                    kind: "planet", ...base, ...at, name: text(item.name, 50), fc: text(item.fc, 3), temp: num(item.temp), clans: num(item.clans),
                    natives: {
                        race: text(item.natives && item.natives.race, 30), gov: text(item.natives && item.natives.gov, 30),
                        clans: num(item.natives && item.natives.clans),
                    },
                    surface: sanitizeMinerals(item.surface), ground: sanitizeMinerals(item.ground), density: sanitizeMinerals(item.density),
                    mc: num(item.mc), supplies: num(item.supplies), mines: num(item.mines), factories: num(item.factories), defense: num(item.defense),
                };
            case "starbase": {
                if (!base.id || at.x === null || at.y === null) return null;
                const tech = item.tech && typeof item.tech === "object" ? item.tech : {};
                return {
                    kind: "starbase", ...base, ...at, name: text(item.name, 50),
                    defense: num(item.defense), fighters: num(item.fighters), damage: num(item.damage),
                    tech: {
                        hull: known(int(tech.hull, -1, 10)), engine: known(int(tech.engine, -1, 10)),
                        beam: known(int(tech.beam, -1, 10)), torp: known(int(tech.torp, -1, 10)),
                    },
                };
            }
            case "ship":
                if (!base.id || at.x === null || at.y === null) return null;
                return {
                    kind: "ship", ...base, ...at, name: text(item.name, 50), hullId: int(item.hullId, 0, 10000), hull: text(item.hull, 50),
                    heading: known(int(item.heading, -1, 360)), warp: known(int(item.warp, -1, 10)), mass: num(item.mass),
                };
            case "minefield":
                if (!base.id || at.x === null || at.y === null) return null;
                return {
                    kind: "minefield", ...base, ...at, radius: int(item.radius, 0, 5000), units: num(item.units), web: item.web === true,
                };
            case "marking": {
                const markups = (Array.isArray(item.markups) ? item.markups : []).slice(0, MAX_MARKUPS)
                    .map(sanitizeMarkup).filter((m) => m && hasPosition(m));
                if (markups.length === 0) return null;
                return { kind: "marking", layer: text(item.layer, 40) || "Markings", markups };
            }
            default:
                return null;
        }
    }

    function itemKey(item) {
        return item.kind + ":" + (item.kind === "marking" ? item.layer + ":" + JSON.stringify(item.markups) : item.id);
    }

    function itemLabel(item) {
        switch (item.kind) {
            case "planet":
                return "Planet " + item.id + " " + item.name + " (T" + item.turn + ")";
            case "starbase":
                return "Starbase at " + item.id + " " + item.name + " (T" + item.turn + ")";
            case "ship":
                return "Ship #" + item.id + " " + (item.hull || item.name) + " (T" + item.turn + ")";
            case "minefield":
                return (item.web ? "Web minefield #" : "Minefield #") + item.id + " (T" + item.turn + ")";
            case "marking":
                return item.markups.length + " marking" + (item.markups.length === 1 ? "" : "s") + " from layer " + item.layer;
            default:
                return item.kind;
        }
    }

    const show = (v) => (v === null || v === undefined ? "?" : String(v));
    const mineralText = (m) => "N " + show(m.neu) + " / D " + show(m.dur) + " / T " + show(m.tri) + " / M " + show(m.mol);

    // The details of an item as plain text lines; also used for planet notes.
    function itemDetails(item) {
        switch (item.kind) {
            case "planet": {
                const lines = [
                    "Owner " + game.playerLabel(item.owner) + ", FC " + (item.fc || "?") + ", temp " + show(item.temp),
                    "Colonists " + show(item.clans) + " clans",
                ];
                if (item.natives.clans > 0)
                    lines.push("Natives " + (item.natives.race || "?") + " (" + (item.natives.gov || "?") + "), " + item.natives.clans + " clans");
                lines.push("Surface " + mineralText(item.surface));
                lines.push("Ground " + mineralText(item.ground));
                lines.push("Density " + mineralText(item.density));
                lines.push("MC " + show(item.mc) + ", supplies " + show(item.supplies));
                lines.push("Mines " + show(item.mines) + ", factories " + show(item.factories) + ", defense " + show(item.defense));
                return lines;
            }
            case "starbase":
                return [
                    "Owner " + game.playerLabel(item.owner),
                    "Defense " + show(item.defense) + ", fighters " + show(item.fighters) + ", damage " + show(item.damage) + "%",
                    "Tech hull " + show(item.tech.hull) + " / engine " + show(item.tech.engine) + " / beam " + show(item.tech.beam) +
                        " / torp " + show(item.tech.torp),
                ];
            case "ship":
                return [
                    "Owner " + game.playerLabel(item.owner) + ", " + (item.hull || "hull " + item.hullId) + (item.name ? ' "' + item.name + '"' : ""),
                    "At " + item.x + ", " + item.y + ", heading " + (item.heading !== null ? item.heading + "°" : "?") +
                        ", warp " + show(item.warp) + ", mass " + show(item.mass),
                ];
            case "minefield":
                return [
                    "Owner " + game.playerLabel(item.owner) + (item.web ? ", web mines" : ""),
                    "At " + item.x + ", " + item.y + ", radius " + show(item.radius) + " ly, " + show(item.units) + " mines",
                ];
            case "marking":
                return item.markups.map(markupText);
            default:
                return [];
        }
    }

    function markupText(m) {
        switch (m.type) {
            case "point":
                return "Point " + m.x + ", " + m.y + (m.text ? ' "' + m.text + '"' : "");
            case "text":
                return 'Text "' + m.text + '" at ' + m.x + ", " + m.y;
            case "circle":
                return "Circle " + m.r + " ly at " + m.x + ", " + m.y;
            case "line":
                return "Line " + m.points.map((p) => p.x + "," + p.y).join(" → ");
            default:
                return m.type;
        }
    }

    // The point to center the map on for an item.
    function itemPoint(item) {
        if (item.kind !== "marking") return { x: item.x, y: item.y };
        const m = item.markups[0];
        return m.type === "line" ? m.points[0] : { x: m.x, y: m.y };
    }

    // ---------- coding ----------

    const CRC_TABLE = (() => {
        const table = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
            table[n] = c >>> 0;
        }
        return table;
    })();

    function crc32(str) {
        let crc = 0xffffffff;
        for (let i = 0; i < str.length; i++) crc = CRC_TABLE[(crc ^ str.charCodeAt(i)) & 0xff] ^ (crc >>> 8);
        return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
    }

    function toBase64Url(str) {
        const bytes = new TextEncoder().encode(str);
        let binary = "";
        for (const b of bytes) binary += String.fromCharCode(b);
        return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    }

    function fromBase64Url(data) {
        const binary = atob(data.replace(/-/g, "+").replace(/_/g, "/"));
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return new TextDecoder().decode(bytes);
    }

    function randomId() {
        const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
        let id = "";
        for (let i = 0; i < 6; i++) id += chars[Math.floor(Math.random() * chars.length)];
        return id;
    }

    function summary(items) {
        const count = (kind) => items.filter((i) => i.kind === kind).length;
        const parts = [];
        for (const [kind, one, many] of [["planet", "planet", "planets"], ["starbase", "starbase", "starbases"], ["ship", "ship", "ships"],
            ["minefield", "minefield", "minefields"], ["marking", "marking layer", "marking layers"]]) {
            const n = count(kind);
            if (n > 0) parts.push(n + " " + (n === 1 ? one : many));
        }
        return parts.join(", ");
    }

    // Drawings without the parts sanitizeMarkup() rebuilds (attr, snapto), to keep messages short.
    function compactItem(item) {
        if (item.kind !== "marking") return item;
        return {
            ...item,
            markups: item.markups.map((m) => {
                const copy = { ...m };
                delete copy.attr;
                delete copy.snapto;
                if (!copy.text) delete copy.text;
                return copy;
            }),
        };
    }

    // The message bodies for a sending: a readable part and a coded block each.
    function encodeMessages(items) {
        const payload = { v: FORMAT_VERSION, game: game.gameId(), from: game.playerId(), turn: game.turn(), items: items.map(compactItem) };
        const data = toBase64Url(JSON.stringify(payload));
        const id = randomId();
        const chunks = [];
        for (let i = 0; i < data.length; i += CHUNK_SIZE) chunks.push(data.slice(i, i + CHUNK_SIZE));
        const readable = items.map(itemLabel);
        return chunks.map((chunk, i) => {
            const lines = ["[Info Sender] Turn " + payload.turn + ": " + summary(items) +
                (chunks.length > 1 ? " (part " + (i + 1) + " of " + chunks.length + ")" : "")];
            if (i === 0) for (const label of readable) lines.push("- " + label);
            lines.push("The userscript planets.nu Info Sender is needed to take this data over automatically.");
            lines.push("#" + BLOCK_TAG + ":" + id + ":" + (i + 1) + "/" + chunks.length + ":" + chunk + ":" + crc32(chunk) + "#");
            return lines.join("\n");
        });
    }

    // The coded blocks in a message body. The server may turn line breaks
    // into <br/> or add spaces, so tags and white space are removed first.
    function findBlocks(body) {
        const flat = String(body || "").replace(/<[^>]*>/g, "").replace(/\s+/g, "");
        const blocks = [];
        BLOCK_RE.lastIndex = 0;
        let m;
        while ((m = BLOCK_RE.exec(flat)) !== null) {
            const part = Number(m[2]);
            const total = Number(m[3]);
            if (part < 1 || part > total || crc32(m[4]) !== m[5]) continue;
            blocks.push({ id: m[1], part, total, data: m[4] });
        }
        return blocks;
    }

    // Received sendings, newest first: { id, from, turn, items, incomplete }.
    // The sender is the other player of the message as the server stored it,
    // never only what the coded data claims. Parts are put together per
    // sender, so nobody can add parts to another player's sending. Own sent
    // messages and other games' data are left out.
    function receivedSendings() {
        const byId = {};
        for (const message of game.playerMessages()) {
            const other = message.from;
            if (!other) continue;
            for (const block of findBlocks(message.body)) {
                const key = other + ":" + block.id;
                const entry = byId[key] || (byId[key] = {
                    id: key, other, total: block.total, parts: {}, msgTurn: message.turn || 0,
                });
                if (block.total === entry.total) entry.parts[block.part] = block.data;
            }
        }
        const result = [];
        for (const entry of Object.values(byId)) {
            const have = Object.keys(entry.parts).length;
            if (have < entry.total) {
                result.push({ id: entry.id, incomplete: have + " of " + entry.total + " parts", turn: entry.msgTurn, from: entry.other, items: [] });
                continue;
            }
            let payload = null;
            try {
                let data = "";
                for (let i = 1; i <= entry.total; i++) data += entry.parts[i];
                payload = JSON.parse(fromBase64Url(data));
            } catch (e) {
                continue;
            }
            if (!payload || payload.v !== FORMAT_VERSION || !Array.isArray(payload.items)) continue;
            // A sending that claims another sender than the message's is forged.
            const from = int(payload.from, 0, 100);
            if (from !== entry.other) continue;
            if (payload.game && game.gameId() && String(payload.game) !== String(game.gameId())) continue;
            const items = payload.items.slice(0, MAX_ITEMS).map(sanitizeItem);
            result.push({ id: entry.id, from, turn: int(payload.turn, 0, 10000) || entry.msgTurn, items });
        }
        return result.sort((a, b) => b.turn - a.turn);
    }

    // Keeps the chat messages of a client answer (conversation list or
    // conversation) that carry a coded block.
    function collectChat(data) {
        if (!data || typeof data !== "object") return;
        const found = [];
        if (Array.isArray(data.messages)) found.push(...data.messages);
        if (Array.isArray(data.conversations))
            for (const c of data.conversations) if (c) found.push(c.firstmessage, c.lastmessage);
        let added = false;
        for (const m of found) {
            if (!m || typeof m.body !== "string" || m.body.indexOf("#" + BLOCK_TAG + ":") < 0) continue;
            const id = String(m.ausermessageid || m.id || m.body);
            if (chatMessages.has(id)) continue;
            chatMessages.set(id, { userid: m.userid, body: m.body });
            added = true;
        }
        if (added) render();
    }

    function loadChat() {
        if (chatLoading || !game.chatAvailable()) return;
        chatLoading = true;
        status = "Loading the game chat…";
        render();
        try {
            game.loadChat(collectChat, () => {
                chatLoading = false;
                status = "";
                render();
            });
        } catch (e) {
            chatLoading = false;
            status = "The game chat could not be loaded.";
            render();
        }
    }

    function openCount() {
        const handled = loadHandled();
        return receivedSendings().filter((s) => {
            const h = handled[s.id];
            if (h && h.dismissed) return false;
            return s.items.some((item, i) => item && !(h && h.accepted.includes(i)));
        }).length;
    }

    // ---------- taking data over ----------

    function noteHeader(item, from) {
        return "[" + (item.kind === "starbase" ? "Starbase" : "Planet") + " info T" + item.turn + " from " + game.playerLabel(from) + "]";
    }

    // Planet and starbase data go to the start of the planet's note. In games
    // where not every player knows every planet, a planet the receiver does
    // not know yet also becomes a map marker, so the data can be seen now.
    function acceptIntoNote(item, from) {
        const planet = game.planet(item.id);
        if (planet && (planet.x !== item.x || planet.y !== item.y))
            throw new Error("Planet " + item.id + " is not at " + item.x + ", " + item.y + " in this game.");
        const block = [noteHeader(item, from), ...itemDetails(item)].join("\n");
        const old = game.planetNote(item.id).body || "";
        if (!old.includes(block)) // already taken over, e.g. on another computer
            game.setPlanetNote(item.id, planet, old ? block + "\n\n" + old : block);
        if (!planet) acceptMarker(item, from);
    }

    // Map markings go to a drawing tool layer named after the sender.
    function acceptMarking(item, from) {
        const name = text("Info: " + item.layer + " (" + game.playerLabel(from) + ")", 60);
        const layers = game.layers();
        let layer = layers.find((l) => String(l.name) === name);
        if (!layer) {
            layer = { name, active: true, markups: [] };
            layers.push(layer);
        }
        if (!Array.isArray(layer.markups)) layer.markups = [];
        const known = new Set(layer.markups.map((m) => JSON.stringify(m)));
        for (const m of item.markups) {
            const copy = JSON.parse(JSON.stringify(m));
            if (!known.has(JSON.stringify(copy))) layer.markups.push(copy);
        }
        game.saveObjectNote(DRAWING_NOTE, layers);
    }

    // ----- markers (ships, minefields, planets not known yet) -----

    // The map is redrawn often; the note is only parsed again when it changed.
    let markerCache = { body: null, markers: [] };

    function loadMarkers() {
        const body = game.objectNoteBody(MARKER_NOTE);
        if (body !== markerCache.body) {
            let stored = null;
            try {
                stored = body ? JSON.parse(body) : null;
            } catch (e) {
                stored = null;
            }
            const list = stored && Array.isArray(stored.markers) ? stored.markers : [];
            const markers = list.map((m) => {
                const item = sanitizeItem(m);
                return item && item.kind !== "marking" ? { ...item, from: int(m.from, 0, 100) } : null;
            }).filter(Boolean);
            markerCache = { body, markers };
        }
        return markerCache.markers.map((m) => ({ ...m }));
    }

    function saveMarkers(markers) {
        markers.sort((a, b) => a.turn - b.turn);
        game.saveObjectNote(MARKER_NOTE, { v: FORMAT_VERSION, markers: markers.slice(-MAX_MARKERS) });
    }

    // One marker per kind and id; newer information replaces older.
    function acceptMarker(item, from) {
        const markers = loadMarkers();
        const old = markers.findIndex((m) => m.kind === item.kind && m.id === item.id);
        if (old >= 0) {
            if (markers[old].turn > item.turn) return;
            markers.splice(old, 1);
        }
        markers.push({ ...item, from });
        saveMarkers(markers);
    }

    function acceptItem(item, from) {
        if (!game.writable()) throw new Error("Data can only be taken over in the current turn.");
        if (item.kind === "planet" || item.kind === "starbase") acceptIntoNote(item, from);
        else if (item.kind === "marking") acceptMarking(item, from);
        else acceptMarker(item, from);
    }

    function acceptItems(sending, indexes) {
        const errors = [];
        const handled = loadHandled()[sending.id];
        for (const i of indexes) {
            const item = sending.items[i];
            if (!item || (handled && handled.accepted.includes(i))) continue;
            try {
                acceptItem(item, sending.from);
                markHandled(sending.id, { accepted: i });
            } catch (e) {
                errors.push(itemLabel(item) + ": " + e.message);
            }
        }
        game.save();
        game.redraw();
        return errors;
    }

    // ---------- drawing ----------

    function drawMarkers() {
        if (!compatible || !game.ready()) return;
        let markers;
        try {
            markers = loadMarkers();
        } catch (e) {
            return;
        }
        if (markers.length === 0) return;
        const shown = loadShown();
        const ctx = game.context();
        const zoom = game.zoom();
        ctx.save();
        ctx.font = "11px Arial, sans-serif";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        for (const m of markers) {
            if (!shown[m.kind]) continue;
            const p = game.toScreen(m.x, m.y);
            ctx.strokeStyle = COLORS[m.kind];
            ctx.fillStyle = COLORS[m.kind];
            ctx.lineWidth = 1;
            if (m.kind === "ship") {
                ctx.setLineDash([]);
                ctx.beginPath();
                ctx.moveTo(p.x, p.y - 5);
                ctx.lineTo(p.x + 5, p.y);
                ctx.lineTo(p.x, p.y + 5);
                ctx.lineTo(p.x - 5, p.y);
                ctx.closePath();
                ctx.stroke();
                if (m.warp > 0 && m.heading !== null) {
                    // the distance a ship at this warp covers in one turn
                    const len = m.warp * m.warp * zoom;
                    const rad = (m.heading * Math.PI) / 180;
                    ctx.setLineDash([4, 3]);
                    ctx.beginPath();
                    ctx.moveTo(p.x, p.y);
                    ctx.lineTo(p.x + Math.sin(rad) * len, p.y - Math.cos(rad) * len);
                    ctx.stroke();
                }
                ctx.fillText("#" + m.id + " " + (m.hull || "") + " T" + m.turn, p.x + 8, p.y);
            } else if (m.kind === "planet") {
                ctx.setLineDash([2, 2]);
                ctx.beginPath();
                ctx.arc(p.x, p.y, 6, 0, Math.PI * 2, false);
                ctx.stroke();
                ctx.fillText("P" + m.id + " " + (m.name || "") + " T" + m.turn, p.x + 9, p.y);
            } else if (m.kind === "starbase") {
                ctx.setLineDash([]);
                ctx.strokeRect(p.x - 9, p.y - 9, 18, 18);
                ctx.fillText("SB T" + m.turn, p.x + 9, p.y + 12);
            } else {
                ctx.setLineDash([5, 4]);
                ctx.beginPath();
                ctx.arc(p.x, p.y, Math.max(2, m.radius * zoom), 0, Math.PI * 2, false);
                ctx.stroke();
                ctx.textAlign = "center";
                ctx.fillText("MF #" + m.id + " T" + m.turn, p.x, p.y);
                ctx.textAlign = "left";
            }
        }
        ctx.restore();
    }

    // ---------- picking on the map ----------

    function swallow(event) {
        event.stopPropagation();
        event.preventDefault();
    }

    // Takes one whole click on the map away from the game, as the Minefield
    // Simulation does: the press, the release and the browser's click event.
    function onMapMouse(event) {
        if (event.type === "mousedown") swallowClickUntil = 0;
        if (event.type === "click" && Date.now() < swallowClickUntil && !panel.contains(event.target)) {
            swallowClickUntil = 0;
            swallow(event);
            return;
        }
        if (pick === "off" || !compatible || !game.ready()) return;
        if (pick === "pressed") {
            if (event.type !== "mouseup") return;
            swallow(event);
            pick = "armed"; // stays on for the next object until the player stops it
            swallowClickUntil = Date.now() + 500;
            finishPick();
            return;
        }
        if (!game.isMapCanvas(event.target)) return;
        swallow(event);
        if (event.type === "mousedown" && event.button === 0) {
            pickPoint = game.toMap(event.clientX, event.clientY);
            pick = "pressed";
        }
    }

    function stopPick() {
        pick = "off";
        if (panel) render();
    }

    function distanceToMarkup(m, x, y) {
        const d = (ax, ay) => Math.hypot(ax - x, ay - y);
        if (m.type === "circle") return Math.min(d(m.x, m.y), Math.abs(d(m.x, m.y) - m.r));
        if (m.type === "line") return Math.min(...m.points.map((p) => d(p.x, p.y)));
        return d(m.x, m.y);
    }

    // Everything at the picked point that can be sent.
    function finishPick() {
        const turn = game.turn();
        const found = [];
        const hit = game.hitAt(pickPoint.x, pickPoint.y);
        const at = hit && typeof hit.x === "number" ? { x: hit.x, y: hit.y } : pickPoint;
        const planet = game.planetAt(at.x, at.y);
        if (planet) {
            found.push(readPlanet(planet, turn));
            const sb = game.starbase(planet.id);
            if (sb) found.push(readStarbase(planet, sb, turn));
        }
        for (const ship of game.shipsAt(at.x, at.y)) found.push(readShip(ship, turn));
        for (const mf of game.minefieldsAt(pickPoint.x, pickPoint.y)) found.push(readMinefield(mf, turn));
        const near = PICK_RADIUS_PX / Math.max(game.zoom(), 0.01);
        for (const layer of game.layers()) {
            const markups = (layer.markups || []).map(sanitizeMarkup)
                .filter((m) => m && hasPosition(m) && distanceToMarkup(m, pickPoint.x, pickPoint.y) <= near);
            if (markups.length > 0) found.push(readMarking(String(layer.name || "Markings"), markups));
        }
        candidates = found.map(sanitizeItem).filter(Boolean);
        render();
    }

    function addToSelection(items) {
        for (const item of items) {
            if (selection.length >= MAX_ITEMS) break;
            if (!selection.some((s) => itemKey(s) === itemKey(item))) selection.push(item);
        }
        confirming = false;
        status = "";
    }

    // ---------- sending ----------

    async function sendSelection() {
        if (sending) return;
        const to = Array.from(recipients);
        if (selection.length === 0 || to.length === 0) return;
        if (!game.writable()) {
            status = "Messages can only be sent in the current turn.";
            confirming = false;
            render();
            return;
        }
        sending = true;
        status = "Sending…";
        render();
        const bodies = encodeMessages(selection);
        let sent = 0;
        try {
            for (let i = 0; i < bodies.length; i++) {
                status = "Sending message " + (i + 1) + " of " + bodies.length + "…";
                render();
                await game.sendMessage(to, bodies[i]);
                sent++;
            }
            status = "Sent " + bodies.length + " message" + (bodies.length === 1 ? "" : "s") + " to " +
                to.map(game.playerLabel).join(", ") + ".";
            selection = [];
            candidates = [];
        } catch (e) {
            status = "Not sent: " + e.message;
            if (e.timeout) status += " It may still arrive: check your sent messages before you send again.";
            if (sent > 0) status += " " + sent + " of " + bodies.length + " messages were sent; the recipients see the sending as incomplete.";
        }
        sending = false;
        confirming = false;
        render();
    }

    // ---------- panel ----------

    function escapeHtml(value) {
        return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }

    function itemHtml(item, buttons) {
        return "<div class='is-item'><div class='is-item-head'><span class='is-label'>" + escapeHtml(itemLabel(item)) + "</span>" +
            "<span class='is-buttons'>" + buttons + "</span></div>" +
            "<div class='is-details'>" + itemDetails(item).map(escapeHtml).join("<br>") + "</div></div>";
    }

    function renderSend() {
        let html = "<div class='is-row'><button data-action='pick'>" + (pick === "off" ? "Pick on map" : "Stop picking") + "</button>" +
            (pick === "off" ? "" : "<span class='is-hint'>Click planets, ships, minefields or markings on the map.</span>") + "</div>";

        if (candidates.length > 0) {
            html += "<div class='is-title'>At the picked point</div>";
            html += candidates.map((item, i) => itemHtml(item, "<button data-action='add' data-index='" + i + "'>Add</button>")).join("");
            html += "<div class='is-row'><button data-action='add-all'>Add all</button></div>";
        }

        const layers = game.layers().filter((l) => Array.isArray(l.markups) && l.markups.length > 0);
        if (layers.length > 0) {
            html += "<div class='is-row'><select id='is-layer'>" +
                layers.map((l, i) => "<option value='" + i + "'>" + escapeHtml(l.name || "Layer " + (i + 1)) + " (" + l.markups.length + ")</option>").join("") +
                "</select><button data-action='add-layer'>Add whole layer</button></div>";
        }

        html += "<div class='is-title'>To send (" + selection.length + ")</div>";
        if (selection.length === 0) html += "<div class='is-hint'>Nothing picked yet.</div>";
        html += selection.map((item, i) => itemHtml(item, "<button data-action='remove' data-index='" + i + "'>Remove</button>")).join("");

        html += "<div class='is-title'>Recipients</div><div class='is-recipients'>";
        for (const p of game.otherPlayers())
            html += "<label><input type='checkbox' data-recipient='" + p.id + "'" + (recipients.has(p.id) ? " checked" : "") + "> " +
                escapeHtml(p.label) + "</label>";
        html += "</div>";

        if (selection.length > 0 && recipients.size > 0) {
            const bodies = encodeMessages(selection);
            html += "<div class='is-title'>Preview" + (bodies.length > 1 ? " (" + bodies.length + " messages)" : "") + "</div>" +
                "<pre class='is-preview'>" + escapeHtml(bodies[0]) + "</pre>";
            if (confirming) {
                html += "<div class='is-confirm'>Send " + summary(selection) + " to " +
                    escapeHtml(Array.from(recipients).map(game.playerLabel).join(", ")) + "?" +
                    "<div class='is-row'><button data-action='send-confirm' class='is-primary'" + (sending ? " disabled" : "") + ">Send now</button>" +
                    "<button data-action='send-cancel'>Cancel</button></div></div>";
            } else {
                html += "<div class='is-row'><button data-action='send' class='is-primary'>Send…</button></div>";
            }
        }
        if (status) html += "<div class='is-status'>" + escapeHtml(status) + "</div>";
        return html;
    }

    function renderReceived() {
        const sendings = receivedSendings();
        const handled = loadHandled();
        let html = game.chatAvailable()
            ? "<div class='is-row'><button data-action='load-chat'" + (chatLoading ? " disabled" : "") + ">Load chat messages</button>" +
                "<span class='is-hint'>Reads every chat conversation of this game.</span></div>"
            : "";
        if (sendings.length === 0)
            return html + "<div class='is-hint'>No Info Sender messages received.</div>" +
                (status ? "<div class='is-status'>" + escapeHtml(status) + "</div>" : "");
        for (const s of sendings) {
            const h = handled[s.id] || { accepted: [], dismissed: false };
            if (h.dismissed) continue;
            html += "<div class='is-sending'><div class='is-title'>From " + escapeHtml(s.from ? game.playerLabel(s.from) : "?") +
                ", turn " + s.turn + "</div>";
            if (s.incomplete) {
                html += "<div class='is-hint'>Incomplete: " + escapeHtml(s.incomplete) + " received.</div></div>";
                continue;
            }
            s.items.forEach((item, i) => {
                if (!item) {
                    html += "<div class='is-hint'>An item could not be read.</div>";
                    return;
                }
                const accepted = h.accepted.includes(i);
                html += itemHtml(item,
                    "<button data-action='goto' data-sending='" + s.id + "' data-index='" + i + "'>Go to</button>" +
                    (accepted ? "<span class='is-done'>Accepted</span>"
                        : "<button data-action='accept' data-sending='" + s.id + "' data-index='" + i + "'>Accept</button>"));
            });
            html += "<div class='is-row'><button data-action='accept-all' data-sending='" + s.id + "'>Accept all</button>" +
                "<button data-action='dismiss' data-sending='" + s.id + "'>Hide</button></div></div>";
        }
        const hidden = sendings.filter((s) => handled[s.id] && handled[s.id].dismissed).length;
        if (hidden > 0) html += "<div class='is-row'><button data-action='unhide'>Show " + hidden + " hidden</button></div>";
        if (status) html += "<div class='is-status'>" + escapeHtml(status) + "</div>";
        if (!sendings.some((s) => !(handled[s.id] && handled[s.id].dismissed)))
            html += "<div class='is-hint'>All received messages are hidden.</div>";
        return html;
    }

    function renderMarkers() {
        const markers = loadMarkers();
        const shown = loadShown();
        let html = "<div class='is-row'>" +
            "<label><input type='checkbox' data-shown='ship'" + (shown.ship ? " checked" : "") + "> Ship markers</label>" +
            "<label><input type='checkbox' data-shown='minefield'" + (shown.minefield ? " checked" : "") + "> Minefield markers</label>" +
            "<label><input type='checkbox' data-shown='planet'" + (shown.planet ? " checked" : "") + "> Planet markers</label></div>";
        if (markers.length === 0) return html + "<div class='is-hint'>No markers yet. Accept received ships, minefields or planets you do not know yet to add them.</div>";
        markers.sort((a, b) => b.turn - a.turn);
        html += markers.map((m) => itemHtml(m,
            "<button data-action='marker-goto' data-kind='" + m.kind + "' data-id='" + m.id + "'>Go to</button>" +
            "<button data-action='marker-delete' data-kind='" + m.kind + "' data-id='" + m.id + "'>Delete</button>")).join("");
        html += "<div class='is-row'><button data-action='markers-clear'>Delete all markers</button></div>";
        if (status) html += "<div class='is-status'>" + escapeHtml(status) + "</div>";
        return html;
    }

    function updateButton() {
        if (!toggle) return;
        let count = 0;
        try {
            if (compatible && game.ready()) count = openCount();
        } catch (e) {
            count = 0;
        }
        toggle.textContent = BUTTON_LABEL + (count > 0 ? " (" + count + ")" : "");
    }

    function render() {
        updateButton();
        if (!panel || panel.style.display !== "block") return;
        for (const b of panel.querySelectorAll("[data-tab]")) b.classList.toggle("is-active", b.getAttribute("data-tab") === tab);
        const body = panel.querySelector("#is-body");
        if (!compatible) {
            body.innerHTML = "";
            return;
        }
        if (!game.ready()) {
            body.innerHTML = "<div class='is-hint'>Open a game first.</div>";
            return;
        }
        try {
            body.innerHTML = tab === "send" ? renderSend() : tab === "received" ? renderReceived() : renderMarkers();
        } catch (e) {
            console.warn("[" + PLUGIN_NAME + "] render failed", e);
            body.innerHTML = "<div class='is-status'>Something went wrong (see browser console).</div>";
        }
    }

    function findSending(id) {
        return receivedSendings().find((s) => s.id === id) || null;
    }

    function onPanelClick(e) {
        const button = e.target.closest && e.target.closest("button");
        if (!button) return;
        if (button.getAttribute("data-action") === "close") {
            closePanel();
            return;
        }
        if (!compatible || !game.ready()) return;
        const tabName = button.getAttribute("data-tab");
        if (tabName) {
            tab = tabName;
            status = "";
            if (tab !== "send") pick = "off";
            render();
            return;
        }
        const action = button.getAttribute("data-action");
        const index = parseInt(button.getAttribute("data-index"), 10);
        try {
            switch (action) {
                case "pick":
                    pick = pick === "off" ? "armed" : "off";
                    break;
                case "add":
                    if (candidates[index]) addToSelection([candidates[index]]);
                    break;
                case "add-all":
                    addToSelection(candidates);
                    candidates = [];
                    break;
                case "add-layer": {
                    const select = panel.querySelector("#is-layer");
                    const layers = game.layers().filter((l) => Array.isArray(l.markups) && l.markups.length > 0);
                    const layer = layers[parseInt(select.value, 10)];
                    const item = layer && sanitizeItem(readMarking(String(layer.name || "Markings"), layer.markups));
                    if (item) addToSelection([item]);
                    break;
                }
                case "remove":
                    selection.splice(index, 1);
                    confirming = false;
                    break;
                case "send":
                    confirming = true;
                    status = "";
                    break;
                case "send-cancel":
                    confirming = false;
                    break;
                case "send-confirm":
                    sendSelection();
                    return;
                case "goto": {
                    const sending = findSending(button.getAttribute("data-sending"));
                    const item = sending && sending.items[index];
                    if (item) {
                        const p = itemPoint(item);
                        game.goTo(p.x, p.y);
                    }
                    return;
                }
                case "accept":
                case "accept-all": {
                    const sending = findSending(button.getAttribute("data-sending"));
                    if (!sending) break;
                    const indexes = action === "accept" ? [index] : sending.items.map((_, i) => i);
                    const errors = acceptItems(sending, indexes);
                    status = errors.length ? "Not taken over: " + errors.join("; ") : "";
                    break;
                }
                case "load-chat":
                    loadChat();
                    return;
                case "dismiss":
                    markHandled(button.getAttribute("data-sending"), { dismissed: true });
                    break;
                case "unhide": {
                    const handled = loadHandled();
                    for (const entry of Object.values(handled)) entry.dismissed = false;
                    writeJson(handledKey(), handled);
                    break;
                }
                case "marker-goto": {
                    const m = loadMarkers().find((x) => x.kind === button.getAttribute("data-kind") && x.id === Number(button.getAttribute("data-id")));
                    if (m) game.goTo(m.x, m.y);
                    return;
                }
                case "marker-delete":
                case "markers-clear": {
                    if (!game.writable()) {
                        status = "Markers can only be changed in the current turn.";
                        break;
                    }
                    const kind = button.getAttribute("data-kind");
                    const id = Number(button.getAttribute("data-id"));
                    const markers = action === "markers-clear" ? [] : loadMarkers().filter((m) => !(m.kind === kind && m.id === id));
                    saveMarkers(markers);
                    game.save();
                    game.redraw();
                    break;
                }
                default:
                    return;
            }
        } catch (err) {
            console.warn("[" + PLUGIN_NAME + "] action failed: " + action, err);
            status = "Something went wrong (see browser console).";
        }
        render();
    }

    function onPanelChange(e) {
        const recipient = e.target.getAttribute("data-recipient");
        const shownKind = e.target.getAttribute("data-shown");
        if (recipient) {
            const id = Number(recipient);
            if (e.target.checked) recipients.add(id);
            else recipients.delete(id);
            confirming = false;
            render();
        }
        if (shownKind) {
            const shown = loadShown();
            shown[shownKind] = e.target.checked;
            writeJson("shown", shown);
            game.redraw();
        }
    }

    // ---------- shared button bar ----------
    // The planets.nu userscripts Minefields, MS calc, Check turn, Turn tasks
    // and Send Info share one button bar at the bottom left of the map. Each
    // script carries this same code and works on its own: the first script
    // that starts creates the bar, the others add their button to it. The
    // buttons are sorted by their order number, whichever script starts first:
    // Minefields 10, MS calc 20, Check turn 30, Turn tasks 40, Send Info 50.
    // Change this block only in all five scripts at once, so it stays the same.

    const BUTTON_BAR_ID = "planets-addon-bar";

    function addToButtonBar(button, order) {
        let bar = document.getElementById(BUTTON_BAR_ID);
        if (!bar) {
            bar = document.createElement("div");
            bar.id = BUTTON_BAR_ID;
            // pointer-events: the gaps between the buttons do not block the map
            bar.style.cssText = "position: fixed; left: 10px; bottom: 10px; z-index: 10001; display: flex; gap: 8px; " +
                "align-items: flex-end; pointer-events: none;";
            document.body.appendChild(bar);
        }
        button.setAttribute("data-order", String(order));
        button.style.pointerEvents = "auto";
        const next = Array.from(bar.children).find((b) => Number(b.getAttribute("data-order")) > order);
        bar.insertBefore(button, next || null);
    }

    // Only one panel of these scripts is open at a time. A script that opens
    // its panel sends this event; the other scripts close their own panels.
    const PANEL_OPEN_EVENT = "planets-addon-panel-open";

    // Call before a panel opens: places it above its button and tells the
    // other scripts to close their panels.
    function prepareOpenPanel(panelElement, button) {
        if (!panelElement) return;
        if (button) {
            const rect = button.getBoundingClientRect();
            if (rect.width > 0) panelElement.style.left = Math.max(0, Math.round(rect.left)) + "px";
        }
        document.dispatchEvent(new CustomEvent(PANEL_OPEN_EVENT, { detail: { id: panelElement.id } }));
    }

    // Calls close() when another script's panel opens while this one is open.
    function closeWhenOtherPanelOpens(panelElement, close) {
        document.addEventListener(PANEL_OPEN_EVENT, (e) => {
            if (e.detail && e.detail.id !== panelElement.id && panelElement.style.display === "block") close();
        });
    }

    // The client has no plugin hook for leaving a game (End Turn or Exit): it
    // removes the game and shows the account page. The first script wraps
    // vgap.continueExiting once and sends this event; each script then hides
    // its own button and panel.
    const GAME_EXIT_EVENT = "planets-addon-game-exit";

    // Calls callback() when the player leaves the game.
    function onGameExit(callback) {
        document.addEventListener(GAME_EXIT_EVENT, callback);
        if (typeof vgap === "undefined" || !vgap || typeof vgap.continueExiting !== "function") return;
        if (vgap.continueExiting.planetsAddonWrapped) return;
        const original = vgap.continueExiting;
        const wrapped = function (...args) {
            try {
                return original.apply(this, args);
            } finally {
                document.dispatchEvent(new CustomEvent(GAME_EXIT_EVENT));
            }
        };
        wrapped.planetsAddonWrapped = true;
        vgap.continueExiting = wrapped;
    }

    function closePanel() {
        panel.style.display = "none";
        stopPick();
    }

    function createPanel() {
        const style = document.createElement("style");
        style.textContent = `
#is-toggle { padding: 6px 10px; background: #1d2533; color: #7fd4ff;
  border: 1px solid #7fd4ff; border-radius: 4px; font: 13px sans-serif; cursor: pointer; display: none; }
#is-panel { position: fixed; left: 10px; bottom: 46px; z-index: 10001; width: 400px; max-height: 72vh; overflow-y: auto;
  background: rgba(20, 26, 38, 0.96); color: #dde; border: 1px solid #7fd4ff; border-radius: 4px; padding: 10px;
  font: 12px sans-serif; display: none; }
#is-panel button { background: #2b3850; color: #dde; border: 1px solid #556; border-radius: 3px; padding: 3px 8px; cursor: pointer; font: 12px sans-serif; }
#is-panel button.is-active { border-color: #7fd4ff; color: #7fd4ff; }
#is-panel button.is-primary { border-color: #7fdc8f; color: #b8f5c2; }
#is-panel button:disabled { opacity: 0.5; cursor: default; }
#is-panel select { background: #111824; color: #dde; border: 1px solid #556; font: 12px sans-serif; max-width: 240px; }
#is-panel .is-tabs, #is-panel .is-row { display: flex; gap: 6px; margin-bottom: 8px; align-items: center; flex-wrap: wrap; }
#is-panel .is-title { font-weight: bold; margin: 8px 0 4px; color: #7fd4ff; }
#is-panel .is-item { padding: 4px; border: 1px solid #334; border-radius: 3px; margin-bottom: 4px; }
#is-panel .is-item-head { display: flex; justify-content: space-between; gap: 6px; align-items: center; }
#is-panel .is-buttons { display: flex; gap: 4px; flex-shrink: 0; align-items: center; }
#is-panel .is-details { color: #aab; margin-top: 3px; }
#is-panel .is-hint { color: #aab; }
#is-panel .is-done { color: #7fdc8f; }
#is-panel .is-status { color: #ffcc66; margin-top: 6px; }
#is-panel .is-confirm { border: 1px solid #ffcc66; border-radius: 3px; padding: 6px; margin-top: 6px; }
#is-panel .is-recipients label { display: block; }
#is-panel .is-sending { border-top: 1px solid #445; padding-top: 4px; margin-top: 4px; }
#is-panel .is-preview { white-space: pre-wrap; word-break: break-all; background: #111824; border: 1px solid #334;
  padding: 4px; max-height: 140px; overflow-y: auto; font: 11px monospace; margin: 0 0 8px; }
#is-compat { display: none; color: #ff7b7b; border: 1px solid #ff7b7b; border-radius: 3px; padding: 4px; margin-bottom: 8px; }
`;
        document.head.appendChild(style);

        toggle = document.createElement("button");
        toggle.id = "is-toggle";
        toggle.textContent = BUTTON_LABEL;
        addToButtonBar(toggle, BUTTON_ORDER);

        panel = document.createElement("div");
        panel.id = "is-panel";
        panel.innerHTML =
            "<div id='is-compat'></div>" +
            "<div class='is-tabs'><button data-tab='send'>Send</button><button data-tab='received'>Received</button>" +
            "<button data-tab='markers'>Markers</button><button data-action='close'>Close</button></div>" +
            "<div id='is-body'></div>";
        document.body.appendChild(panel);
        closeWhenOtherPanelOpens(panel, closePanel);

        toggle.addEventListener("click", () => {
            const open = panel.style.display !== "block";
            if (!open) {
                closePanel();
                return;
            }
            prepareOpenPanel(panel, toggle);
            panel.style.display = "block";
            if (openCount() > 0) tab = "received";
            render();
        });
        panel.addEventListener("click", onPanelClick);
        panel.addEventListener("change", onPanelChange);

        for (const type of ["mousedown", "mouseup", "click"])
            document.addEventListener(type, onMapMouse, true);
        document.addEventListener("keydown", (e) => {
            if (e.key === "Escape" && pick !== "off") stopPick();
        });
    }

    function checkCompatibility() {
        const missing = game.missingFeatures();
        compatible = missing.length === 0;
        const box = panel.querySelector("#is-compat");
        if (compatible) {
            box.style.display = "none";
            return;
        }
        box.style.display = "block";
        box.innerHTML = "The planets.nu client has changed. Info Sender is off because it no longer finds: " +
            missing.map(escapeHtml).join(", ") + ".";
    }

    // ---------- start ----------

    function init() {
        if (!game.loaded()) {
            setTimeout(init, 500);
            return;
        }
        createPanel();

        const onGameShown = () => {
            if (!game.ready()) return;
            toggle.style.display = "block";
            checkCompatibility();
            const gameId = game.gameId();
            game.watchChat(collectChat);
            if (gameId !== loadedGame) {
                loadedGame = gameId;
                chatMessages.clear();
                selection = [];
                candidates = [];
                recipients = new Set();
                confirming = false;
                status = "";
            }
            render();
        };

        // On the dashboard and after leaving the game
        const hideAddon = () => {
            toggle.style.display = "none";
            closePanel();
        };

        game.registerPlugin({
            processload: onGameShown,
            loadmap: onGameShown,
            showmap: onGameShown,
            draw: drawMarkers,
            showdashboard: hideAddon,
        }, PLUGIN_NAME);
        onGameExit(hideAddon);

        // The script may start after a game is already open.
        onGameShown();
    }

    init();
})();
