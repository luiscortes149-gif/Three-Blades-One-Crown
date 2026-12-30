// Three Blades, One Crown: the online server.
// It fights no fights. It keeps a list of who is here and passes each player's news to the others.
// One Lobby object runs for each Discord activity (or web lobby); inside it, two or three players can share a smaller room.
// Matchmaking: one more Lobby object for each mode is only a waiting line. It pairs the next players in it, tells them the
// name of a fresh lobby, and they meet there.
// Whenever nobody has anything to say, an object sleeps with its connections still open, so waiting uses next to nothing.
import { DurableObject } from "cloudflare:workers";

const CORS = { "Access-Control-Allow-Origin": "*" };
const MOST_PLAYERS = 30, MOST_ROOMS = 8, MOST_NEWS = 6000, MOST_STATE = 4096; // players in a lobby, rooms for each, characters in one message and in one player's state
const MOST_TALK = 300, TALK_TIME = 5000; // messages one player may send in that many milliseconds. A fight needs about a quarter of it
const SIZES = { duel: 2, tri: 3 }, FRESH = 15000, MOST_WAITING = 500; // players in a match, milliseconds since a waiting player was last heard, players in one line
const SAME_PLACE = 2, MOST_WORDS = 20; // places in one line for one address outside Discord, and words from one waiting player
const AWAY = 10000, SILENT = 30000; // milliseconds a dropped player keeps his place, and a quiet line is trusted

// Discord hides its players' addresses: they all arrive from this one. It must never be treated as a single person.
const viaDiscord = address => address.startsWith("2a06:98c0:3600:");

export default {
  async fetch(request, env) {
    if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket")
      return new Response("The Three Blades, One Crown server is running.", { headers: CORS });
    // how often one address may connect: DOOR for each address outside Discord, HALL for everyone in Discord together (see wrangler.jsonc)
    const address = request.headers.get("CF-Connecting-IP") || "unknown", door = viaDiscord(address) ? env.HALL : env.DOOR;
    if (door) { let ok = true; try { ok = (await door.limit({ key: address })).success; } catch {} if (!ok) return new Response("Too many tries. Wait a minute.", { status: 429, headers: CORS }); }
    const q = new URL(request.url).searchParams, mode = q.get("queue");
    if (mode) {
      if (!Object.hasOwn(SIZES, mode) || !/^\d{1,4}$/.test(q.get("v") || "")) return new Response("Which line?", { status: 400, headers: CORS });
      return env.LOBBY.get(env.LOBBY.idFromName(`queue-${mode}-${q.get("v")}`)).fetch(request); // only players with the same rules meet
    }
    const lobby = (q.get("lobby") || "").replace(/[^\w.-]/g, "").slice(0, 100);
    if (!lobby || lobby.startsWith("queue-")) return new Response("Which lobby?", { status: 400, headers: CORS });
    return env.LOBBY.get(env.LOBBY.idFromName(lobby)).fetch(request);
  }
};

const okName = s => typeof s === "string" && /^[a-z0-9_.-]{0,48}$/.test(s); // "" is the lobby itself
const okId = s => typeof s === "string" && /^\w{8,40}$/.test(s);
const lasting = state => { const { f, f3, ...rest } = state; return rest; }; // all but the blow-by-blow news, which is old within a moment

export class Lobby extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.players = new Map(); // id -> { key, line, rooms: Map(name -> state), heard, gone, pace }
    this.owners = new Map(); // connection -> id
    this.swept = 0;
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(".", ".")); // "still there" is answered without waking anyone
    for (const w of this.ctx.getWebSockets()) { // awake again: each connection remembers whose it is
      const c = this.card(w); if (c.done || !c.id || !c.rooms) continue;
      this.players.set(c.id, { key: c.key, line: w, rooms: new Map(Object.entries(c.rooms)), heard: c.at || 0, gone: 0, pace: { at: Date.now(), n: 0 } });
      this.owners.set(w, c.id);
    }
  }
  async fetch(request) {
    const q = new URL(request.url).searchParams, id = q.get("id"), key = q.get("key");
    if (!okId(id) || !okId(key)) return new Response("Who are you?", { status: 400 });
    if (q.get("queue")) return this.lineUp(id, SIZES[q.get("queue")], request.headers.get("CF-Connecting-IP") || "unknown");
    this.sweep();
    let p = this.players.get(id);
    if (p && p.key !== key) return new Response("That name is taken.", { status: 403 });
    if (!p && this.players.size >= ((q.get("lobby") || "").startsWith("m-") ? 3 : MOST_PLAYERS)) return new Response("The lobby is full.", { status: 503 });
    const [theirs, ours] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(ours);
    if (p) { const old = p.line; p.line = ours; if (old) { this.owners.delete(old); this.done(old, 4000); } } // he is back after a drop
    else { p = { key, line: ours, rooms: new Map() }; this.players.set(id, p); }
    this.owners.set(ours, id);
    p.heard = Date.now(); p.gone = 0; p.pace = { at: Date.now(), n: 0 };
    this.remember(id, p);
    this.enter(id, p, "");
    return new Response(null, { status: 101, webSocket: theirs });
  }
  webSocketMessage(w, data) {
    const id = this.owners.get(w), p = this.players.get(id);
    if (p && p.line === w) this.hear(id, p, data); else if (this.card(w).size) this.waiting(w, data);
  }
  webSocketClose(w) { this.ended(w); }
  webSocketError(w) { this.ended(w); }
  ended(w) {
    if (this.card(w).size) { this.done(w, 1000); this.pair(); return; }
    const id = this.owners.get(w), p = this.players.get(id); this.owners.delete(w); this.done(w, 1000);
    if (!p || p.line !== w) return;
    p.line = null; p.gone = Date.now(); // his place is kept for a moment
    setTimeout(() => { if (p.gone && Date.now() - p.gone >= AWAY - 200) this.drop(id, p); }, AWAY);
  }
  hear(id, p, data) {
    const now = Date.now(); p.heard = now;
    if (now - p.pace.at > TALK_TIME) p.pace = { at: now, n: 0 };
    if (++p.pace.n > MOST_TALK || typeof data !== "string" || data.length > MOST_NEWS) { this.drop(id, p, 4001); return; }
    if (now - this.swept > 5000) this.sweep();
    if (data === ".") { this.send(p, "."); return; }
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
      if (JSON.stringify(lasting(state)) !== JSON.stringify(lasting(old))) this.remember(id, p);
    }
  }
  remember(id, p) { // written down with the connection, for after a sleep
    if (!p.line) return; const rooms = {}; for (const [name, state] of p.rooms) rooms[name] = lasting(state);
    const c = { id, key: p.key, at: Date.now(), rooms };
    if (JSON.stringify(c).length > 5000) for (const name in rooms) rooms[name] = {}; // a connection can hold only so much
    try { p.line.serializeAttachment(c); } catch {}
  }
  enter(id, p, room) { // he learns who is there, and they learn of him
    const here = []; for (const [k, o] of this.players) if (k !== id && o.rooms.has(room)) here.push([k, o.rooms.get(room)]);
    if (!p.rooms.has(room)) { if (p.rooms.size > MOST_ROOMS) return; p.rooms.set(room, {}); this.remember(id, p); this.tell(room, id, ["all", room, id, {}]); }
    this.send(p, JSON.stringify(["here", room, here]));
  }
  exit(id, p, room) { if (p.rooms.delete(room)) { this.remember(id, p); this.tell(room, id, ["left", room, id]); } }
  drop(id, p, code = 1000) {
    if (this.players.get(id) !== p) return; this.players.delete(id);
    for (const room of p.rooms.keys()) this.tell(room, id, ["left", room, id]);
    const l = p.line; p.line = null; p.gone = 0; if (l) { this.owners.delete(l); this.done(l, code); }
  }
  tell(room, from, m) { const s = JSON.stringify(m); for (const [k, o] of this.players) if (k !== from && o.rooms.has(room)) this.send(o, s); }
  send(p, s) { if (p.line) try { p.line.send(s); } catch {} }
  sweep() { // players whose line is still open but who have gone quiet
    const now = this.swept = Date.now();
    for (const [id, p] of [...this.players]) if (p.gone ? now - p.gone > AWAY : now - Math.max(p.heard, this.lastPing(p.line)) > SILENT) this.drop(id, p);
  }
  lastPing(w) { try { const t = this.ctx.getWebSocketAutoResponseTimestamp(w); return t ? t.getTime() : 0; } catch { return 0; } }
  card(w) { try { return w.deserializeAttachment() || {}; } catch { return {}; } }
  done(w, code) { try { w.serializeAttachment({ ...this.card(w), rooms: undefined, done: true }); } catch {} if (code) try { w.close(code, "done"); } catch {} }

  // ---- The waiting line. Everything it knows is kept with each connection ----
  lineUp(id, size, address) {
    const lines = this.ctx.getWebSockets().filter(w => !this.card(w).done);
    if (lines.length >= MOST_WAITING) return new Response("The line is full.", { status: 503 });
    for (const w of lines) if (this.card(w).id === id) this.done(w, 4000); // he is back after a drop
    if (!viaDiscord(address)) { // one address outside Discord cannot fill the line: his newest places count, the oldest go
      const his = lines.map(w => ({ w, ...this.card(w) })).filter(c => c.from === address && c.id !== id && !c.done).sort((a, b) => a.at - b.at);
      while (his.length >= SAME_PLACE) this.done(his.shift().w, 4003);
    }
    const [theirs, ours] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(ours);
    ours.serializeAttachment({ id, size, at: Date.now(), from: viaDiscord(address) ? "" : address.slice(0, 64), words: 0, bot: false, done: false });
    this.pair();
    return new Response(null, { status: 101, webSocket: theirs });
  }
  pair() {
    const now = Date.now(), line = [];
    for (const w of this.ctx.getWebSockets()) {
      const c = this.card(w); if (c.done || !c.id || !c.size) continue;
      if (now - Math.max(c.at, this.lastPing(w)) > FRESH) { this.done(w, 4002); continue; } // gone without a word
      line.push({ w, ...c });
    }
    line.sort((a, b) => a.at - b.at); // whoever waited longest goes first
    while (line.length) {
      const size = line[0].size, n = line.length >= size ? size : size === 3 && line.length === 2 && line.some(x => x.bot) ? 2 : 0; // two may start a free for all with the computer
      if (!n) break;
      const lobby = "m-" + crypto.randomUUID();
      for (const x of line.splice(0, n)) { this.done(x.w); try { x.w.send(JSON.stringify(["match", lobby, n])); } catch {} }
    }
    for (const x of line) try { x.w.send(JSON.stringify(["wait", line.length])); } catch {}
  }
  waiting(w, data) { // a waiting player has one thing to say: that the computer may fill in
    const c = this.card(w); if (c.done) return;
    const words = (c.words || 0) + 1, bot = data === '["bot"]';
    if (words > MOST_WORDS || !bot && words > 3) { this.done(w, 4001); return; }
    w.serializeAttachment({ ...c, words, bot: c.bot || bot }); if (bot && !c.bot) this.pair();
  }
}
