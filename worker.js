// Three Blades, One Crown: the online server.
// It fights no fights. It keeps a list of who is here and passes each player's news to the others.
// One Lobby object runs for each Discord activity (or web lobby); inside it, two or three players can share a smaller room.
import { DurableObject } from "cloudflare:workers";

const CORS = { "Access-Control-Allow-Origin": "*" };
const MOST_PLAYERS = 30, MOST_ROOMS = 8, MOST_NEWS = 6000, MOST_STATE = 4096; // players in a lobby, rooms for each, characters in one message and in one player's state
const AWAY = 10000, SILENT = 30000; // milliseconds a dropped player keeps his place, and a quiet line is trusted

export default {
  async fetch(request, env) {
    if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket")
      return new Response("The Three Blades, One Crown server is running.", { headers: CORS });
    const lobby = (new URL(request.url).searchParams.get("lobby") || "").replace(/[^\w.-]/g, "").slice(0, 100);
    if (!lobby) return new Response("Which lobby?", { status: 400, headers: CORS });
    return env.LOBBY.get(env.LOBBY.idFromName(lobby)).fetch(request);
  }
};

const okName = s => typeof s === "string" && /^[a-z0-9_.-]{0,48}$/.test(s); // "" is the lobby itself
const okId = s => typeof s === "string" && /^\w{8,40}$/.test(s);

export class Lobby extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.players = new Map(); // id -> { key, line, rooms: Map(name -> state), heard, gone, pace }
    this.clock = null;
  }
  async fetch(request) {
    const q = new URL(request.url).searchParams, id = q.get("id"), key = q.get("key");
    if (!okId(id) || !okId(key)) return new Response("Who are you?", { status: 400 });
    let p = this.players.get(id);
    if (p && p.key !== key) return new Response("That name is taken.", { status: 403 });
    if (!p && this.players.size >= MOST_PLAYERS) return new Response("The lobby is full.", { status: 503 });
    const [theirs, ours] = Object.values(new WebSocketPair());
    ours.accept();
    if (p) { const old = p.line; p.line = ours; if (old) try { old.close(4000, "replaced"); } catch {} } // he is back after a drop
    else { p = { key, line: ours, rooms: new Map() }; this.players.set(id, p); }
    p.heard = Date.now(); p.gone = 0; p.pace = { at: Date.now(), n: 0 };
    ours.addEventListener("message", e => { if (p.line === ours) this.hear(id, p, e.data); });
    const ended = () => { if (p.line === ours) { p.line = null; p.gone = Date.now(); } };
    ours.addEventListener("close", ended); ours.addEventListener("error", ended);
    if (!this.clock) this.clock = setInterval(() => this.sweep(), 2000);
    this.enter(id, p, "");
    return new Response(null, { status: 101, webSocket: theirs });
  }
  hear(id, p, data) {
    const now = Date.now(); p.heard = now;
    if (now - p.pace.at > 5000) p.pace = { at: now, n: 0 };
    if (++p.pace.n > 600 || typeof data !== "string" || data.length > MOST_NEWS) { try { p.line.close(4001, "too much"); } catch {} this.drop(id, p); return; }
    if (data === ".") { this.send(p, "."); return; } // still there
    let m; try { m = JSON.parse(data); } catch { return; }
    if (!Array.isArray(m) || !okName(m[1] ?? "")) return;
    const [what, room = "", body] = m;
    if (what === "bye") this.drop(id, p);
    else if (what === "join" && room) this.enter(id, p, room);
    else if (what === "leave" && room) this.exit(id, p, room);
    else if ((what === "all" || what === "set") && body && typeof body === "object" && !Array.isArray(body)) {
      const old = p.rooms.get(room); if (!old) return;
      const state = what === "all" ? {} : { ...old };
      for (const k of Object.keys(body)) { if (k === "__proto__") continue; if (body[k] === null) delete state[k]; else state[k] = body[k]; }
      if (JSON.stringify(state).length > MOST_STATE) return;
      p.rooms.set(room, state); this.tell(room, id, [what, room, id, body]);
    }
  }
  enter(id, p, room) { // he learns who is there, and they learn of him
    const here = []; for (const [k, o] of this.players) if (k !== id && o.rooms.has(room)) here.push([k, o.rooms.get(room)]);
    if (!p.rooms.has(room)) { if (p.rooms.size > MOST_ROOMS) return; p.rooms.set(room, {}); this.tell(room, id, ["all", room, id, {}]); }
    this.send(p, JSON.stringify(["here", room, here]));
  }
  exit(id, p, room) { if (p.rooms.delete(room)) this.tell(room, id, ["left", room, id]); }
  drop(id, p) { if (this.players.get(id) !== p) return; this.players.delete(id); for (const room of p.rooms.keys()) this.tell(room, id, ["left", room, id]); const l = p.line; p.line = null; if (l) try { l.close(1000, "bye"); } catch {} }
  tell(room, from, m) { const s = JSON.stringify(m); for (const [k, o] of this.players) if (k !== from && o.rooms.has(room)) this.send(o, s); }
  send(p, s) { if (p.line) try { p.line.send(s); } catch {} }
  sweep() {
    const now = Date.now();
    for (const [id, p] of [...this.players]) if (p.gone ? now - p.gone > AWAY : now - p.heard > SILENT) this.drop(id, p);
    if (!this.players.size) { clearInterval(this.clock); this.clock = null; } // nobody here: the server can sleep
  }
}
