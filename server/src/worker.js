// Импакт идей ВРФ — сервер голосования на Cloudflare Workers.
// Одна «комната» (Durable Object) держит веб-сокеты ведущего и участников,
// пересылает вопросы участникам и собирает ответы.
import { DurableObject } from "cloudflare:workers";
import VOTE_HTML from "./vote.html";

const ROUNDS = ["reach", "strength", "conf"];
// Наименьшая оценка раунда: охват и сила 1–3, уверенность 0–3 (0 — «есть препятствие», с пояснением).
const MIN = { reach: 1, strength: 1, conf: 0 };
const minOf = (round) => MIN[round] ?? 1;
const zeros = (round) => new Array(4 - minOf(round)).fill(0);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("Ожидается веб-сокет", { status: 426 });
      const roomId = url.searchParams.get("room") || "";
      if (!validRoom(roomId)) return new Response("Неверная комната", { status: 400 });
      const room = env.ROOM.get(env.ROOM.idFromName(roomId));
      return room.fetch(request);
    }
    if (/^\/r\/[a-z0-9]{6,32}\/?$/.test(url.pathname)) {
      return new Response(VOTE_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    if (url.pathname === "/") {
      return new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Оценка идей</title><body style="font-family:system-ui;padding:32px;max-width:480px;margin:auto;line-height:1.5"><h2>Оценка идей</h2><p>Откройте ссылку или отсканируйте QR-код, который показывает ведущий встречи.</p>', { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (url.pathname === "/health") return new Response("ok");
    return new Response("Не найдено", { status: 404 });
  },
};

const blank = () => ({ ideas: [], current: null, votes: {}, formula: "sum", showToAll: false, meetingN: null, rev: 0 });
const newId = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);
const cleanTitle = (t) => String(t || "").replace(/\s+/g, " ").trim().slice(0, 300);
const cleanName = (t) => String(t || "").replace(/\s+/g, " ").trim().slice(0, 60);
const validRoom = (v) => typeof v === "string" && /^[a-z0-9]{6,32}$/.test(v);
const validVid = (v) => typeof v === "string" && /^[a-z0-9]{8,32}$/.test(v);

function dist(answers, round) {
  const lo = minOf(round), d = zeros(round);
  for (const a of answers) if (a.score >= lo && a.score <= 3) d[a.score - lo]++;
  return d;
}
function calc(r, round) {
  const lo = minOf(round);
  const base = r.dist || zeros(round);
  const adj = r.adj || zeros(round);
  const d = base.map((x, i) => Math.max(0, x + (adj[i] || 0)));
  const count = d.reduce((a, b) => a + b, 0);
  const sum = d.reduce((a, x, i) => a + x * (i + lo), 0);
  const n = r.n != null ? r.n : count;
  return { d, count, sum, n, avg: n > 0 ? sum / n : null, blocked: lo === 0 && d[0] > 0 };
}
const cleanNote = (t) => String(t || "").replace(/\s+/g, " ").trim().slice(0, 300);

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.st = blank();
    ctx.blockConcurrencyWhile(async () => {
      this.st = (await ctx.storage.get("state")) || blank();
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    const role = url.searchParams.get("role") === "host" ? "host" : "voter";
    if (role === "host") {
      // Комнату «занимает» первое приложение ведущего: его секрет запоминается, чужой не пустим.
      const key = url.searchParams.get("key") || "";
      if (!/^[a-f0-9]{32,64}$/.test(key)) return new Response("Неверный ключ", { status: 403 });
      const owner = await this.ctx.storage.get("ownerKey");
      if (!owner) await this.ctx.storage.put("ownerKey", key);
      else if (owner !== key) return new Response("Комната занята другим ведущим", { status: 403 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [role]);
    server.serializeAttachment({ role, vid: null, name: "" });
    if (role === "host") server.send(JSON.stringify(this.hostSnapshot()));
    return new Response(null, { status: 101, webSocket: client });
  }

  /* ---------- сообщения ---------- */
  async webSocketMessage(ws, raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const att = ws.deserializeAttachment() || {};
    try {
      if (att.role === "host") {
        if (m.t === "askRename") {
          for (const v of this.ctx.getWebSockets("voter")) {
            const va = v.deserializeAttachment() || {};
            if (va.vid === m.vid) { try { v.send(JSON.stringify({ t: "askRename" })); } catch {} }
          }
          return;
        }
        if (m.t === "act") {
          this.hostAction(m.action, m);
          await this.save();
          this.broadcast();
        }
        return;
      }
      // участник
      if (m.t === "hello") {
        if (!validVid(m.vid)) return;
        const name = cleanName(m.name);
        ws.serializeAttachment({ role: "voter", vid: m.vid, name });
        // имя могло поменяться — обновим его в ответах текущего раунда
        if (this.st.votes[m.vid] && name) { this.st.votes[m.vid].name = name; await this.save(); }
        ws.send(JSON.stringify(this.voterView(m.vid)));
        this.sendHosts();
      } else if (m.t === "vote") {
        if (!att.vid) return;
        const score = Number(m.score);
        const c = this.st.current;
        if (!c || c.status !== "open" || c.roundId !== m.roundId) {
          ws.send(JSON.stringify({ ...this.voterView(att.vid), notice: "Раунд уже закрыт" }));
          return;
        }
        if (!Number.isInteger(score) || score < minOf(c.round) || score > 3) return;
        const note = score === 0 ? cleanNote(m.note) : "";
        if (score === 0 && !note) {
          ws.send(JSON.stringify({ ...this.voterView(att.vid), notice: "Напишите коротко, какое препятствие" }));
          return;
        }
        this.st.votes[att.vid] = { name: att.name || "Без имени", score, at: Date.now(), ...(note ? { note } : {}) };
        await this.save();
        ws.send(JSON.stringify(this.voterView(att.vid)));
        this.sendHosts();
      }
    } catch (e) {
      ws.send(JSON.stringify({ t: "error", message: String(e && e.message || e) }));
    }
  }
  webSocketClose(ws) { this.sendHosts(ws); }
  webSocketError(ws) { this.sendHosts(ws); }

  /* ---------- рассылка ---------- */
  async save() { this.st.rev = (this.st.rev || 0) + 1; await this.ctx.storage.put("state", this.st); }

  people(except) {
    const seen = new Map();
    for (const ws of this.ctx.getWebSockets("voter")) {
      if (ws === except) continue;
      const a = ws.deserializeAttachment() || {};
      if (a.vid) seen.set(a.vid, a.name || "Без имени");
    }
    return [...seen].map(([vid, name]) => ({ vid, name }));
  }
  hostSnapshot(except) {
    const c = this.st.current;
    const live = c && c.status === "open"
      ? { roundId: c.roundId, answers: Object.entries(this.st.votes).map(([vid, v]) => ({ vid, name: v.name, score: v.score, note: v.note || "" })) }
      : null;
    const { votes, ...st } = this.st;
    return { t: "host", st, live, people: this.people(except) };
  }
  voterView(vid) {
    const st = this.st, c = st.current;
    const idea = c && c.round ? st.ideas.find((i) => i.id === c.ideaId) : null;
    if (!idea) return { t: "q", cur: null, meeting: st.title || null };
    const res = { t: "q", meeting: st.title || null, cur: { roundId: c.roundId, round: c.round, status: c.status, title: idea.title }, my: null, avg: null };
    if (c.status === "open") { res.my = st.votes[vid] ? st.votes[vid].score : null; res.myNote = st.votes[vid] && st.votes[vid].note || ""; }
    else if (st.showToAll && idea.r && idea.r[c.round]) { const k = calc(idea.r[c.round], c.round); res.avg = k.avg; res.blocked = k.blocked; }
    return res;
  }
  sendHosts(except) {
    const msg = JSON.stringify(this.hostSnapshot(except));
    for (const ws of this.ctx.getWebSockets("host")) { try { ws.send(msg); } catch {} }
  }
  broadcast() {
    this.sendHosts();
    for (const ws of this.ctx.getWebSockets("voter")) {
      const a = ws.deserializeAttachment() || {};
      if (!a.vid) continue;
      try { ws.send(JSON.stringify(this.voterView(a.vid))); } catch {}
    }
  }

  /* ---------- действия ведущего ---------- */
  findIdea(id) { return this.st.ideas.find((i) => i.id === id); }

  freeze() {
    const st = this.st, c = st.current;
    if (!c || c.status !== "open") return;
    const idea = this.findIdea(c.ideaId);
    if (idea && idea.r && idea.r[c.round] && idea.r[c.round].roundId === c.roundId) {
      const r = idea.r[c.round];
      r.answers = Object.values(st.votes).map((v) => ({ name: v.name, score: v.score, ...(v.note ? { note: v.note } : {}) }));
      r.dist = dist(r.answers, c.round);
      r.status = "closed";
      // уверенность всегда делим на тех, кто ответил: пустая ячейка = «не голосовал»
      if (r.n == null && st.meetingN != null && c.round !== "conf") r.n = st.meetingN;
    }
    st.votes = {};
    c.status = "closed";
  }
  startRound(idea, key) {
    this.freeze();
    idea.r = idea.r || {};
    const roundId = newId();
    idea.r[key] = { roundId, dist: zeros(key), adj: zeros(key), n: null, answers: [], status: "open" };
    this.st.current = { ideaId: idea.id, round: key, roundId, status: "open" };
    this.st.votes = {};
  }

  hostAction(action, a) {
    const st = this.st;
    let idea;
    switch (action) {
      case "addAndStart": {
        const t = cleanTitle(a.title); if (!t) return;
        idea = { id: newId(), title: t, r: {} };
        st.ideas.push(idea);
        this.startRound(idea, "reach");
        return;
      }
      case "add": {
        const t = cleanTitle(a.title); if (!t) return;
        st.ideas.push({ id: newId(), title: t, r: {} });
        return;
      }
      case "reorder": {
        if (!Array.isArray(a.ids)) return;
        const byId = new Map(st.ideas.map((i) => [i.id, i]));
        const next = a.ids.map((id) => byId.get(id)).filter(Boolean);
        for (const i of st.ideas) if (!next.includes(i)) next.push(i);
        st.ideas = next;
        return;
      }
      case "addMany":
        for (const t of (a.lines || []).map(cleanTitle).filter(Boolean).slice(0, 100)) st.ideas.push({ id: newId(), title: t, r: {} });
        return;
      case "start":
        idea = this.findIdea(a.ideaId);
        if (idea && ROUNDS.includes(a.round)) this.startRound(idea, a.round);
        return;
      case "close":
        this.freeze();
        return;
      case "select":
        if (!this.findIdea(a.ideaId)) return;
        this.freeze();
        st.current = { ideaId: a.ideaId, round: null, roundId: null, status: "idle" };
        return;
      case "rename":
        idea = this.findIdea(a.ideaId);
        if (idea && cleanTitle(a.title)) idea.title = cleanTitle(a.title);
        return;
      case "remove":
        if (st.current && st.current.ideaId === a.ideaId) { st.current = null; st.votes = {}; }
        st.ideas = st.ideas.filter((i) => i.id !== a.ideaId);
        return;
      case "adjust":
        idea = this.findIdea(a.ideaId);
        if (idea && idea.r && idea.r[a.round] && Number.isInteger(a.i) && a.i >= 0 && a.i < zeros(a.round).length && (a.delta === 1 || a.delta === -1)) {
          const r = idea.r[a.round];
          r.adj = r.adj || zeros(a.round);
          r.adj[a.i] = (r.adj[a.i] || 0) + a.delta;
        }
        return;
      case "setN":
        idea = this.findIdea(a.ideaId);
        if (idea && idea.r && idea.r[a.round]) idea.r[a.round].n = a.n > 0 ? Math.min(999, Math.floor(a.n)) : null;
        return;
      case "setMeetingN":
        st.meetingN = a.n > 0 ? Math.min(999, Math.floor(a.n)) : null;
        return;
      case "setFormula":
        st.formula = a.formula === "product" ? "product" : "sum";
        return;
      case "setTitle":
        st.title = cleanTitle(a.title).slice(0, 120) || null;
        return;
      case "setShowAll":
        st.showToAll = !!a.value;
        return;
      case "resetAll":
        this.st = { ...blank(), title: st.title || null, rev: st.rev };
        return;
      default:
        throw new Error("Неизвестное действие");
    }
  }
}
