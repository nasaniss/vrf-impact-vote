<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount, nextTick } from "vue";
import QRCode from "qrcode";

const Q = {
  reach: { label: "Охват", q: "Сколько людей это увидят?" },
  strength: { label: "Сила", q: "Насколько это толкает пройти проверку?" },
  conf: { label: "Уверенность", q: "Насколько вы верите в эту идею? 0 — есть препятствие" },
};
const ROUNDS = ["reach", "strength", "conf"];
// наименьшая оценка: охват и сила 1–3, уверенность 0–3
const MIN = { reach: 1, strength: 1, conf: 0 };
const minOf = (k) => MIN[k] ?? 1;
const zerosOf = (k) => new Array(4 - minOf(k)).fill(0);

/* ---------- настройки подключения ---------- */
const load = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
// Сервер вшит в приложение. Комната и её секрет создаются сами при первом запуске и хранятся только здесь.
const SERVER = "https://vrf-impact-vote.vrf-team.workers.dev";
function randHex(n) { const a = new Uint8Array(n); crypto.getRandomValues(a); return [...a].map((b) => b.toString(16).padStart(2, "0")).join(""); }
function ensure(k, make) { let v = load(k, ""); if (!v) { v = make(); save(k, v); } return v; }
const serverUrl = ref(load("vrf_server", "") || SERVER);
const roomId = ensure("vrf_room", () => randHex(5));
const hostKey = ref(ensure("vrf_secret", () => randHex(16)));

const origin = computed(() => { try { return new URL(serverUrl.value).origin; } catch { return ""; } });
const voteUrl = computed(() => origin.value + "/r/" + roomId);
const voteUrlShort = computed(() => voteUrl.value.replace(/^https?:\/\//, ""));

/* ---------- соединение ---------- */
const status = ref("off");          // off | connecting | on | denied
const st = ref(null), live = ref(null), people = ref([]);
let ws = null, retry = 0, timer = null, closedByUs = false;

function connect() {
  clearTimeout(timer);
  if (!origin.value || !hostKey.value) { status.value = "off"; return; }
  status.value = "connecting";
  const url = origin.value.replace(/^http/, "ws") + "/ws?role=host&room=" + roomId + "&key=" + hostKey.value;
  let sock;
  try { sock = new WebSocket(url); } catch { status.value = "denied"; return; }
  ws = sock; closedByUs = false;
  let opened = false;
  sock.onopen = () => { opened = true; retry = 0; status.value = "on"; };
  sock.onmessage = (e) => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.t === "host") { st.value = m.st; live.value = m.live; people.value = m.people || []; }
  };
  sock.onclose = () => {
    if (ws !== sock || closedByUs) return;
    status.value = !opened && retry >= 1 ? "denied" : "connecting";
    timer = setTimeout(connect, Math.min(8000, 600 * 2 ** retry++));
  };
}
function send(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function act(action, args = {}) { send({ t: "act", action, ...args }); }
onBeforeUnmount(() => { closedByUs = true; try { ws && ws.close(); } catch {} clearTimeout(timer); });

/* ---------- QR ---------- */
const qr = ref(""), qrBig = ref(""), fullQr = ref(false);
watch(voteUrl, async (u) => {
  if (!origin.value) { qr.value = qrBig.value = ""; return; }
  const opts = { margin: 1, errorCorrectionLevel: "M", color: { dark: "#0d1714", light: "#ffffff" } };
  qr.value = await QRCode.toDataURL(u, { ...opts, width: 440 });
  qrBig.value = await QRCode.toDataURL(u, { ...opts, width: 1000 });
}, { immediate: true });

/* ---------- расчёты ---------- */
const fmt = (n) => n == null || !isFinite(n) ? "—" : (Math.round(n * 10) / 10).toLocaleString("ru-RU", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const fmt2 = (n) => n == null || !isFinite(n) ? "—" : (Math.round(n * 100) / 100).toLocaleString("ru-RU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtK = (key, n) => key === "conf" ? fmt2(n) : fmt(n);
const BLOCKED = "⛔ Есть препятствие";
function distOf(answers, key) { const lo = minOf(key), d = zerosOf(key); for (const a of answers || []) if (a.score >= lo && a.score <= 3) d[a.score - lo]++; return d; }
function roundInfo(idea, key) {
  const r = idea && idea.r && idea.r[key];
  if (!r) return null;
  const lo = minOf(key);
  const isLive = !!(live.value && live.value.roundId === r.roundId);
  const answers = isLive ? live.value.answers : (r.answers || []);
  const base = isLive ? distOf(answers, key) : (r.dist || zerosOf(key));
  const adj = r.adj || zerosOf(key);
  const d = base.map((x, i) => Math.max(0, x + (adj[i] || 0)));
  const count = d.reduce((a, b) => a + b, 0);
  const sum = d.reduce((a, x, i) => a + x * (i + lo), 0);
  // уверенность всегда делим на тех, кто ответил: пустая ячейка = «не голосовал»
  const fixed = r.n != null ? r.n : (isLive && key !== "conf" && st.value?.meetingN != null ? st.value.meetingN : null);
  const n = fixed != null ? fixed : count;
  const vals = d.map((_, i) => i + lo);
  const blocked = lo === 0 && d[0] > 0;
  const obstacles = answers.filter((a) => a.score === 0).map((a) => ({ name: a.name, note: a.note || "" }));
  return { r, live: isLive, answers, d, vals, count, sum, n, manualN: r.n != null, fixedN: fixed != null, avg: n > 0 ? sum / n : null, blocked, obstacles, adjusted: adj.some(Boolean) };
}
const formula = computed(() => st.value?.formula || "sum");
const impact = (a, b) => a == null || b == null ? null : formula.value === "product" ? a * b : a + b;

const ideas = computed(() => st.value?.ideas || []);
const cur = computed(() => st.value?.current || null);
const curIdea = computed(() => cur.value && ideas.value.find((i) => i.id === cur.value.ideaId) || null);
const curIndex = computed(() => curIdea.value ? ideas.value.indexOf(curIdea.value) : -1);
const openRound = computed(() => cur.value && cur.value.status === "open" ? cur.value.round : null);
const curImpact = computed(() => curIdea.value ? impact(roundInfo(curIdea.value, "reach")?.avg ?? null, roundInfo(curIdea.value, "strength")?.avg ?? null) : null);

const curRounds = computed(() => ROUNDS.map((key) => ({ key, ri: curIdea.value ? roundInfo(curIdea.value, key) : null })));
const allRows = computed(() => ideas.value.map((idea, i) => {
  const a = roundInfo(idea, "reach"), b = roundInfo(idea, "strength"), c = roundInfo(idea, "conf");
  const ar = a ? a.avg : null, as = b ? b.avg : null, ac = c ? c.avg : null;
  return { i, idea, ar, as, ac, imp: impact(ar, as), blocked: !!(c && c.blocked), obstacles: c ? c.obstacles : [],
    nr: a ? a.n : null, ns: b ? b.n : null, nc: c ? c.n : null };
}).filter((r) => r.ar != null || r.as != null || r.ac != null));
// Рейтинг: идеи без нулей в уверенности — по выбранному показателю от большего к меньшему; идеи с нулями — отдельным списком.
const sortBy = ref(load("vrf_sort", "conf"));
watch(sortBy, (v) => save("vrf_sort", v));
const byKey = (k) => (x, y) => (y[k] ?? -1) - (x[k] ?? -1) || (y[k === "ac" ? "imp" : "ac"] ?? -1) - (x[k === "ac" ? "imp" : "ac"] ?? -1) || x.i - y.i;
const rows = computed(() => allRows.value.filter((r) => !r.blocked).sort(byKey(sortBy.value === "conf" ? "ac" : "imp")));
const blockedRows = computed(() => allRows.value.filter((r) => r.blocked).sort(byKey("imp")));
const maxImpact = computed(() => formula.value === "product" ? 9 : 6);
const answeredIds = computed(() => new Set((live.value?.answers || []).map((a) => a.vid)));

/* ---------- очередь ---------- */
function roundState(idea, key) {
  const ri = roundInfo(idea, key);
  if (!ri) return { kind: "wait", text: "ждёт" };
  if (ri.live) return { kind: "live", text: "идёт" };
  if (ri.blocked) return { kind: "bad", text: "⛔" };
  return { kind: "done", text: fmtK(key, ri.avg) };
}
// следующий вопрос: сначала оставшийся раунд текущей идеи, потом по порядку очереди
const nextQ = computed(() => {
  const list = ideas.value;
  if (curIdea.value) for (const k of ROUNDS) if (!curIdea.value.r?.[k]) return { idea: curIdea.value, key: k };
  for (const idea of list) for (const k of ROUNDS) if (!idea.r?.[k]) return { idea, key: k };
  return null;
});
function goNext() {
  cancelAuto();
  if (nextQ.value) act("start", { ideaId: nextQ.value.idea.id, round: nextQ.value.key });
  else if (openRound.value) act("close");
}
function startIdea(idea) {
  cancelAuto();
  const k = ROUNDS.find((x) => !idea.r?.[x]);
  if (k) act("start", { ideaId: idea.id, round: k });
  else act("select", { ideaId: idea.id });
}
const newTitle = ref("");
function addToQueue() {
  const t = newTitle.value.trim();
  if (!t) return;
  act("add", { title: t });
  newTitle.value = "";
}
// перетаскивание
const dragId = ref(null), overId = ref(null);
function onDragStart(e, id) { dragId.value = id; e.dataTransfer.effectAllowed = "move"; try { e.dataTransfer.setData("text/plain", id); } catch {} }
function onDragOver(e, id) { if (!dragId.value) return; e.preventDefault(); overId.value = id; }
function onDrop(e, id) {
  e.preventDefault();
  const from = dragId.value; dragId.value = overId.value = null;
  if (!from || from === id) return;
  const ids = ideas.value.map((i) => i.id).filter((x) => x !== from);
  const at = id === "__end" ? ids.length : ids.indexOf(id);
  ids.splice(at < 0 ? ids.length : at, 0, from);
  act("reorder", { ids });
}
function onDragEnd() { dragId.value = overId.value = null; }
function move(idea, dir) {
  const ids = ideas.value.map((i) => i.id); const i = ids.indexOf(idea.id), j = i + dir;
  if (j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]]; act("reorder", { ids });
}
const showSettings = ref(false);
const confirmDelete = ref(null);
function askDelete(id) {
  if (confirmDelete.value === id) { act("remove", { ideaId: id }); confirmDelete.value = null; return; }
  confirmDelete.value = id; setTimeout(() => { if (confirmDelete.value === id) confirmDelete.value = null; }, 3000);
}
function rename(idea, e) { const v = e.target.value.trim(); if (v && v !== idea.title) act("rename", { ideaId: idea.id, title: v }); else e.target.value = idea.title; }

/* ---------- автопереход ---------- */
const auto = ref(load("vrf_auto", "0") === "1");
watch(auto, (v) => save("vrf_auto", v ? "1" : "0"));
const countdown = ref(0); let cdTimer = null;
function cancelAuto() { clearInterval(cdTimer); cdTimer = null; countdown.value = 0; }
const allAnswered = computed(() => !!openRound.value && people.value.length > 0 && people.value.every((p) => answeredIds.value.has(p.vid)));
watch([allAnswered, auto], ([all, on]) => {
  if (all && on && !cdTimer) {
    countdown.value = 5;
    cdTimer = setInterval(() => { countdown.value--; if (countdown.value <= 0) goNext(); }, 1000);
  } else if (!all || !on) cancelAuto();
});

/* ---------- участники ---------- */
const asked = ref({});
function askRename(p) { send({ t: "askRename", vid: p.vid }); asked.value = { ...asked.value, [p.vid]: true }; setTimeout(() => { const a = { ...asked.value }; delete a[p.vid]; asked.value = a; }, 6000); }

/* ---------- как считать среднее ---------- */
const divMode = computed(() => st.value?.meetingN != null ? "fixed" : "answered");
const fixedDraft = ref("");
function setDivMode(mode) {
  if (mode === "answered") act("setMeetingN", { n: null });
  else { const v = parseInt(fixedDraft.value, 10) || people.value.length || 1; fixedDraft.value = String(v); act("setMeetingN", { n: v }); }
}
function setFixed(e) { const v = parseInt(e.target.value, 10); if (v > 0) act("setMeetingN", { n: v }); }
watch(() => st.value?.meetingN, (v) => { if (v != null) fixedDraft.value = String(v); }, { immediate: true });
function setN(idea, key, e) { const v = parseInt(e.target.value, 10); act("setN", { ideaId: idea.id, round: key, n: v > 0 ? v : null }); }

/* ---------- мастер ---------- */
const wiz = ref({ open: false, step: "ideas" });
const wizFresh = ref(true), wizItems = ref([]), wizDraft = ref("");
function wizAdd() { const t = wizDraft.value.replace(/\s+/g, " ").trim(); if (t) wizItems.value.push(t); wizDraft.value = ""; }
function wizPaste(e) { const txt = e.clipboardData?.getData("text") || ""; if (!txt.includes("\n")) return; e.preventDefault(); txt.split("\n").map((x) => x.replace(/^\s*[-•\d.)]+\s*/, "").trim()).filter(Boolean).forEach((t) => wizItems.value.push(t)); }
function openWizard() {
  wizItems.value = []; wizDraft.value = "";
  wizFresh.value = !ideas.value.length;
  wiz.value = { open: true, step: "ideas" };
}
function wizIdeasNext() {
  if (wizDraft.value.trim()) wizAdd();
  const lines = [...wizItems.value];
  if (wizFresh.value) act("resetAll");
  if (lines.length) act("addMany", { lines });
  wiz.value.step = "invite";
}
function wizFinish() { wiz.value.open = false; save("vrf_seen", "1"); }
const canCloseWizard = computed(() => true);

onMounted(connect);

/* ---------- копирование ссылки ---------- */
const linkCopied = ref(false);
async function writeClipboard(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    const t = document.createElement("textarea"); t.value = text; t.style.position = "fixed"; t.style.opacity = "0";
    document.body.appendChild(t); t.select(); let ok = false; try { ok = document.execCommand("copy"); } catch {} t.remove(); return ok;
  }
}
async function copyLink() { if (await writeClipboard(voteUrl.value)) { linkCopied.value = true; setTimeout(() => (linkCopied.value = false), 2000); } }

/* ---------- копирование для Boardmix ---------- */
const copied = ref(""), tsvText = ref(""), showTsv = ref(false), tsvBox = ref(null);
async function copyTsv() {
  const clean = (t) => String(t).replace(/[\t\n]/g, " ");
  const lines = ["Идея\tОхват (ср.)\tСила (ср.)\tИмпакт\tУверенность (ср.)\tПрепятствия\tГолосов (охват / сила / уверенность)"].concat(
    [...rows.value, ...blockedRows.value].map((r) =>
      [clean(r.idea.title), fmt(r.ar), fmt(r.as), fmt(r.imp), r.blocked ? BLOCKED : fmt2(r.ac),
        clean(r.obstacles.map((o) => o.name + ": " + (o.note || "без пояснения")).join("; ")),
        `${r.nr ?? "—"} / ${r.ns ?? "—"} / ${r.nc ?? "—"}`].join("\t")));
  const text = lines.join("\n");
  try { await navigator.clipboard.writeText(text); copied.value = "Скопировано"; }
  catch {
    tsvText.value = text; showTsv.value = true; await nextTick();
    tsvBox.value?.focus(); tsvBox.value?.select();
    try { document.execCommand("copy"); copied.value = "Скопировано"; } catch { copied.value = "Нажмите ⌘C"; }
  }
  setTimeout(() => (copied.value = ""), 2500);
}

function onKey(e) { if (e.key === "Escape") { if (showSettings.value) showSettings.value = false; else if (fullQr.value) fullQr.value = false; else if (wiz.value.open && canCloseWizard.value) wiz.value.open = false; } }
onMounted(() => window.addEventListener("keydown", onKey));
onBeforeUnmount(() => window.removeEventListener("keydown", onKey));
const DEFAULT_TITLE = "Оцениваем идеи: охват, сила, уверенность";
const meetingTitle = computed(() => st.value?.title || DEFAULT_TITLE);
function fit(el) { if (!el) return; el.style.height = "auto"; el.style.height = el.scrollHeight + "px"; }
function setTitle(e) { const v = e.target.value.replace(/\s+/g, " ").trim(); if (v !== (st.value?.title || "")) act("setTitle", { title: v === DEFAULT_TITLE ? "" : v }); if (!v) e.target.value = DEFAULT_TITLE; }
const statusText = { on: "на связи", connecting: "подключаемся…", off: "нет связи", denied: "нет связи с сервером" };
function reconnect() { closedByUs = true; try { ws && ws.close(); } catch {} retry = 0; connect(); }
</script>

<template>
  <div class="shell">
    <!-- ===== левая панель ===== -->
    <aside class="side">
      <div class="drag" data-tauri-drag-region></div>
      <div class="block">
        <div class="eyebrow inv">Ссылка для участников</div>
        <button class="qr" :disabled="!qr" title="Показать QR на весь экран" @click="fullQr = true">
          <img v-if="qr" :src="qr" alt="QR-код ссылки для участников">
        </button>
        <div class="urlrow">
          <span class="url">{{ voteUrlShort }}</span>
          <button class="copy" :class="{ ok: linkCopied }" :title="'Скопировать ссылку: ' + voteUrl" @click="copyLink">{{ linkCopied ? "✓ Скопировано" : "Скопировать" }}</button>
        </div>
        <button class="sbtn" :disabled="!qr" @click="fullQr = true">Показать QR на весь экран</button>
      </div>

      <div class="block grow">
        <div class="eyebrow inv">Участники · {{ people.length }}</div>
        <div v-if="!people.length" class="inv-muted small">Пока никого. Покажите QR-код или пришлите ссылку в чат Zoom.</div>
        <ul class="people">
          <li v-for="p in people" :key="p.vid">
            <span class="pname">{{ p.name }}</span>
            <span class="pright">
              <span v-if="openRound" class="pst" :class="{ ok: answeredIds.has(p.vid) }">{{ answeredIds.has(p.vid) ? "ответил(а)" : "думает…" }}</span>
              <button class="ask" :class="{ done: asked[p.vid] }" :title="'Попросить ' + p.name + ' сменить имя'" @click="askRename(p)">{{ asked[p.vid] ? "попросили" : "✎" }}</button>
            </span>
          </li>
        </ul>
        <p v-if="people.length" class="inv-muted small">✎ — попросить человека поменять имя: у него на телефоне откроется поле имени.</p>
      </div>

      <div class="side-actions">
        <button class="sbtn" @click="openWizard()">+ Новый опрос…</button>
        <button class="sbtn" @click="showSettings = true">⚙ Настройки</button>
      </div>
    </aside>

    <!-- ===== правая часть ===== -->
    <div class="content">
      <header class="topbar" data-tauri-drag-region>
        <span class="toptitle" data-tauri-drag-region :title="meetingTitle">{{ meetingTitle }}</span>
        <button class="conn" :class="status" :title="status === 'on' ? 'Связь с сервером есть' : 'Нажмите, чтобы переподключиться'" @click="reconnect"><span class="cdot"></span>{{ statusText[status] }}</button>
      </header>

      <div class="work">
        <!-- очередь -->
        <section class="queue">
          <div class="qhead"><h2>Очередь</h2><span class="note">{{ ideas.length }} {{ ideas.length === 1 ? "идея" : "идей" }}</span></div>
          <form class="qadd" @submit.prevent="addToQueue">
            <input id="qadd" v-model="newTitle" placeholder="Добавить идею в очередь" autocomplete="off" :disabled="status !== 'on'">
            <button class="btn small" type="submit" :disabled="status !== 'on' || !newTitle.trim()">+</button>
          </form>
          <ol class="qlist" @dragover.prevent>
            <li v-for="(idea, i) in ideas" :key="idea.id" class="qitem"
                :class="{ cur: curIdea && curIdea.id === idea.id, dragging: dragId === idea.id, over: overId === idea.id && dragId !== idea.id }"
                draggable="true" @dragstart="onDragStart($event, idea.id)" @dragover="onDragOver($event, idea.id)" @drop="onDrop($event, idea.id)" @dragend="onDragEnd">
              <span class="grip" title="Перетащите, чтобы поменять порядок">⋮⋮</span>
              <div class="qbody">
                <input class="qtitle" :id="'t-' + idea.id" :value="idea.title" :aria-label="'Название идеи ' + (i + 1)" @change="rename(idea, $event)" @keydown.enter="$event.target.blur()" draggable="false" @dragstart.prevent>
                <div class="qchips">
                  <span v-for="k in ROUNDS" :key="k" class="chip" :class="roundState(idea, k).kind">{{ Q[k].label }} · {{ roundState(idea, k).text }}</span>
                </div>
              </div>
              <div class="qacts">
                <button class="ghost" title="Начать эту идею сейчас" @click="startIdea(idea)">▶</button>
                <span class="updown"><button class="ghost tiny" title="Выше" :disabled="i === 0" @click="move(idea, -1)">↑</button><button class="ghost tiny" title="Ниже" :disabled="i === ideas.length - 1" @click="move(idea, 1)">↓</button></span>
                <button class="ghost" :class="{ warn: confirmDelete === idea.id }" title="Удалить" @click="askDelete(idea.id)">{{ confirmDelete === idea.id ? "удалить?" : "×" }}</button>
              </div>
            </li>
            <li v-if="ideas.length" class="qend" :class="{ over: overId === '__end' }" @dragover="onDragOver($event, '__end')" @drop="onDrop($event, '__end')">{{ dragId ? "в конец очереди" : "" }}</li>
          </ol>
          <p v-if="!ideas.length" class="note qempty">Очередь пуста. Добавляйте идеи по ходу встречи — по одной, Enter.</p>
        </section>

        <!-- сцена -->
        <main class="stage">
          <div class="nextbar">
            <button class="btn primary next" :disabled="status !== 'on' || (!nextQ && !openRound)" @click="goNext">
              <template v-if="countdown">Следующий через {{ countdown }}…</template>
              <template v-else-if="nextQ">{{ openRound ? "Закрыть и следующий вопрос →" : "Отправить следующий вопрос →" }}</template>
              <template v-else-if="openRound">Закрыть раунд</template>
              <template v-else>Вопросов в очереди нет</template>
            </button>
            <div class="nextinfo">
              <span v-if="nextQ" class="note">Следующий: <b>{{ Q[nextQ.key].label }}</b> · {{ nextQ.idea.title }}</span>
              <label class="note chk"><input type="checkbox" v-model="auto"> автоматически, когда ответили все<button v-if="countdown" class="ghost tiny" @click="cancelAuto">отменить</button></label>
            </div>
          </div>

          <template v-if="curIdea">
            <div class="current">
              <div class="eyebrow">Идея {{ curIndex + 1 }} из {{ ideas.length }}</div>
              <h1 class="title">{{ curIdea.title }}</h1>
            </div>

            <div class="rounds">
              <div v-for="{ key, ri } in curRounds" :key="key" class="round" :class="{ on: ri?.live, bad: ri?.blocked }">
                <div class="rhead">
                  <h3>{{ Q[key].label }}</h3>
                  <span v-if="ri?.live" class="pill live">идёт · {{ ri.count }} из {{ people.length }}</span>
                  <span v-else-if="ri" class="note">закрыт</span>
                  <span v-else class="note">ещё не задан</span>
                </div>
                <template v-if="!ri">
                  <p class="note">{{ Q[key].q }}</p>
                  <div class="grow"></div>
                  <div class="row"><button class="btn small" @click="act('start', { ideaId: curIdea.id, round: key })">Задать сейчас</button></div>
                </template>
                <template v-else>
                  <div v-if="ri.blocked" class="big avg blockedtxt">{{ BLOCKED }}</div>
                  <div v-else class="big avg">{{ fmtK(key, ri.avg) }}</div>
                  <div class="facts">
                    <span v-if="ri.blocked">средний балл не показываем — обсудите препятствие отдельно</span>
                    <span>сумма <b>{{ ri.sum }}</b></span>
                    <span>оценок <b>{{ ri.count }}</b></span>
                    <label>делим на <input class="ninput" type="number" min="1" :id="'n-' + key" :placeholder="String(ri.n)" :value="ri.manualN ? ri.n : ''" @change="setN(curIdea, key, $event)"></label>
                  </div>
                  <div class="bars">
                    <div v-for="(v, i) in ri.vals" :key="i" class="barrow">
                      <b>{{ v }}</b>
                      <div class="track"><div class="fill" :class="'s' + v" :style="{ width: (ri.count ? 100 * ri.d[i] / Math.max(...ri.d, 1) : 0) + '%' }"></div></div>
                      <span class="cnt">{{ ri.d[i] }}</span>
                      <span class="adj">
                        <button class="ghost" :aria-label="'Убрать оценку ' + v" :disabled="!ri.d[i]" @click="act('adjust', { ideaId: curIdea.id, round: key, i, delta: -1 })">−</button>
                        <button class="ghost" :aria-label="'Добавить оценку ' + v" @click="act('adjust', { ideaId: curIdea.id, round: key, i, delta: 1 })">+</button>
                      </span>
                    </div>
                  </div>
                  <ul v-if="ri.obstacles.length" class="obst">
                    <li v-for="(o, j) in ri.obstacles" :key="j"><b>{{ o.name }}:</b> {{ o.note || "без пояснения" }}</li>
                  </ul>
                  <div class="answers">
                    <span v-for="a in ri.answers" :key="(a.vid || '') + a.name" class="ans" :class="{ zero: a.score === 0 }">{{ a.name }} <b>{{ a.score }}</b></span>
                    <template v-if="ri.live">
                      <span v-for="p in people.filter(p => !answeredIds.has(p.vid))" :key="'w' + p.vid" class="ans pending">{{ p.name }}</span>
                    </template>
                    <span v-if="ri.adjusted" class="note">есть ручные правки ±</span>
                  </div>
                  <div class="grow"></div>
                  <div class="row">
                    <button v-if="ri.live" class="btn small" @click="act('close')">Закрыть раунд</button>
                    <button class="btn small" @click="act('start', { ideaId: curIdea.id, round: key })">Переголосовать</button>
                  </div>
                </template>
              </div>
            </div>

            <div class="impact">
              <span class="eyebrow">Импакт</span>
              <span class="big">{{ fmt(curImpact) }}</span>
              <span class="note">{{ curImpact == null ? "появится после охвата и силы · " : "" }}{{ formula === "product" ? "охват × сила, от 1 до 9" : "охват + сила, от 2 до 6" }}</span>
              <span class="grow"></span>
              <label class="note chk"><input type="checkbox" :checked="!!st?.showToAll" @change="act('setShowAll', { value: $event.target.checked })"> показывать участникам средний балл</label>
            </div>
          </template>

          <div v-else class="empty">
            <div class="big">Готово к старту</div>
            <p class="note">{{ ideas.length ? "Нажмите «Отправить следующий вопрос» — первая идея из очереди уйдёт участникам." : "Добавьте идею в очередь слева и отправьте вопрос — или нажмите «+ Новый опрос…» слева внизу." }}</p>
          </div>

          <section class="results">
            <div class="rhead wrap">
              <h3>Итог по идеям</h3>
              <div class="row">
                <span class="note">Импакт =</span>
                <div class="toggle" role="group" aria-label="Формула импакта">
                  <button :aria-pressed="formula !== 'product'" @click="act('setFormula', { formula: 'sum' })">охват + сила</button>
                  <button :aria-pressed="formula === 'product'" @click="act('setFormula', { formula: 'product' })">охват × сила</button>
                </div>
                <button class="btn small" :disabled="!rows.length && !blockedRows.length" @click="copyTsv">{{ copied || "Копировать для Boardmix" }}</button>
              </div>
            </div>
            <div class="row">
              <span class="note">Сортировать по</span>
              <div class="toggle" role="group" aria-label="Сортировка итога">
                <button :aria-pressed="sortBy === 'conf'" @click="sortBy = 'conf'">уверенности</button>
                <button :aria-pressed="sortBy !== 'conf'" @click="sortBy = 'impact'">импакту</button>
              </div>
            </div>
            <div v-if="rows.length || blockedRows.length" class="tablewrap">
              <table>
                <thead><tr><th>Идея</th><th class="n">Охват</th><th class="n">Сила</th><th>Импакт</th><th class="n">Уверенность</th><th class="n">Голосов</th></tr></thead>
                <tbody>
                  <tr v-for="r in rows" :key="r.idea.id" :class="{ cur: curIdea && curIdea.id === r.idea.id }">
                    <td>{{ r.idea.title }}</td>
                    <td class="n">{{ fmt(r.ar) }}</td>
                    <td class="n">{{ fmt(r.as) }}</td>
                    <td><b>{{ fmt(r.imp) }}</b><span v-if="r.imp != null" class="ibar" :style="{ width: Math.round(80 * r.imp / maxImpact) + 'px' }"></span></td>
                    <td class="n"><b>{{ fmt2(r.ac) }}</b></td>
                    <td class="n">{{ r.nr ?? "—" }} / {{ r.ns ?? "—" }} / {{ r.nc ?? "—" }}</td>
                  </tr>
                </tbody>
                <tbody v-if="blockedRows.length">
                  <tr class="sect"><td colspan="6">⛔ Есть препятствие — обсуждаем отдельно: что за препятствие и можно ли его обойти</td></tr>
                  <tr v-for="r in blockedRows" :key="r.idea.id" class="bad">
                    <td>{{ r.idea.title }}<div class="obst-line"><span v-for="(o, j) in r.obstacles" :key="j"><b>{{ o.name }}:</b> {{ o.note || "без пояснения" }}</span></div></td>
                    <td class="n">{{ fmt(r.ar) }}</td>
                    <td class="n">{{ fmt(r.as) }}</td>
                    <td><b>{{ fmt(r.imp) }}</b></td>
                    <td class="n"><b>{{ BLOCKED }}</b></td>
                    <td class="n">{{ r.nr ?? "—" }} / {{ r.ns ?? "—" }} / {{ r.nc ?? "—" }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p v-else class="note">Здесь появятся оценённые идеи: без препятствий — по убыванию, с препятствием (хотя бы один 0 в уверенности) — отдельным списком.</p>
            <textarea v-if="showTsv" ref="tsvBox" class="tsv" readonly :value="tsvText" aria-label="Таблица для копирования"></textarea>
          </section>
        </main>
      </div>
    </div>

    <!-- ===== настройки ===== -->
    <div v-if="showSettings" class="overlay" @click.self="showSettings = false">
      <div class="wizard">
        <div class="wtop"><h2 class="wh">Настройки</h2><button class="ghost" title="Закрыть (Esc)" @click="showSettings = false">×</button></div>
        <div class="field">
          <span class="eyebrow">Как считать средний балл</span>
          <label class="opt" :class="{ sel: divMode === 'answered' }">
            <input type="radio" name="div" :checked="divMode === 'answered'" @change="setDivMode('answered')">
            <span><b>Делить на тех, кто ответил</b>
              <small>Сумма оценок ÷ сколько человек нажали оценку в этом раунде. Подходит почти всегда.</small></span>
          </label>
          <label class="opt" :class="{ sel: divMode === 'fixed' }">
            <input type="radio" name="div" :checked="divMode === 'fixed'" @change="setDivMode('fixed')">
            <span><b>Делить на всех участников встречи</b>
              <small>Сумма оценок ÷ число, которое вы укажете. Нужно, если кто-то промолчал, но его голос должен снижать среднее.</small>
              <span v-if="divMode === 'fixed'" class="numrow">Сколько человек на встрече:
                <input id="fixedN" class="ninput big" type="number" min="1" v-model="fixedDraft" @change="setFixed">
                <button class="btn small" @click="fixedDraft = String(people.length || 1); setFixed({ target: { value: fixedDraft } })">взять из «Участники» ({{ people.length }})</button>
              </span></span>
          </label>
          <p class="note">В каждом раунде делитель можно поправить вручную — поле «делим на» в карточке раунда.</p>
        </div>
        <div class="wfoot"><span></span><button class="btn primary" @click="showSettings = false">Готово</button></div>
      </div>
    </div>

    <!-- ===== мастер ===== -->
    <div v-if="wiz.open" class="overlay">
      <div class="drag" data-tauri-drag-region></div>
      <div class="wizard">
        <div class="wtop">
          <ol class="steps">
            <li :class="{ on: wiz.step === 'ideas', done: wiz.step === 'invite' }">1 · Название и идеи</li>
            <li :class="{ on: wiz.step === 'invite' }">2 · Участники</li>
          </ol>
          <button v-if="canCloseWizard" class="ghost" title="Закрыть (Esc)" @click="wiz.open = false">×</button>
        </div>

        <template v-if="wiz.step === 'ideas'">
          <h2 class="wh">Новый опрос</h2>
          <label class="field"><span class="eyebrow">Название встречи — его видят участники на телефонах и на экране с QR</span>
            <input id="wizTitle" :value="meetingTitle" @change="setTitle" @keydown.enter="$event.target.blur()"></label>
          <div v-if="ideas.length" class="choice">
            <label class="radio light"><input type="radio" :value="false" v-model="wizFresh"><span><b>Продолжить текущий опрос</b><small>в очереди {{ ideas.length }} идей, оценки сохранятся</small></span></label>
            <label class="radio light"><input type="radio" :value="true" v-model="wizFresh"><span><b>Начать с чистого листа</b><small>очередь и оценки удалятся — сначала скопируйте итог, если он нужен</small></span></label>
          </div>
          <div class="field">
            <span class="eyebrow">Идеи для оценки — необязательно, можно добавлять по ходу</span>
            <p class="note">По каждой идее участники ответят на три вопроса: <b>охват</b>, <b>сила</b> и <b>уверенность</b>. Идеи встанут в очередь в этом порядке.</p>
            <ol v-if="wizItems.length" class="wlist">
              <li v-for="(t, i) in wizItems" :key="i"><span class="idx">{{ i + 1 }}</span><span class="wt">{{ t }}</span><span class="chip">охват · сила · уверенность</span><button class="ghost" title="Убрать" @click="wizItems.splice(i, 1)">×</button></li>
            </ol>
            <form class="qadd" @submit.prevent="wizAdd">
              <input id="wizIdea" v-model="wizDraft" placeholder="Идея, например: бейдж «Документы проверены» в выдаче" autocomplete="off" @paste="wizPaste">
              <button class="btn" type="submit" :disabled="!wizDraft.trim()">Добавить</button>
            </form>
          </div>
          <p v-if="status !== 'on'" class="note warn">Нет связи с сервером — проверьте интернет. Приложение переподключится само.</p>
          <div class="wfoot"><span></span><button class="btn primary" :disabled="status !== 'on'" @click="wizIdeasNext">Дальше →</button></div>
        </template>

        <template v-else>
          <h2 class="wh">Пригласите участников</h2>
          <div class="invite">
            <img v-if="qrBig" :src="qrBig" alt="QR-код ссылки для участников">
            <div class="invite-r">
              <div class="wtitle">{{ meetingTitle }}</div>
              <p class="note">Включите демонстрацию экрана в Zoom — участники наведут камеру на QR. Или пришлите ссылку в чат:</p>
              <div class="linkrow"><div class="link">{{ voteUrl }}</div><button class="btn small" :class="{ primary: linkCopied }" @click="copyLink">{{ linkCopied ? "✓ Скопировано" : "Скопировать" }}</button></div>
              <div class="eyebrow">Подключились · {{ people.length }}</div>
              <div class="joined"><span v-for="p in people" :key="p.vid" class="ans">{{ p.name }}</span><span v-if="!people.length" class="note">ждём первых…</span></div>
            </div>
          </div>
          <div class="wfoot"><button class="btn" @click="wiz.step = 'ideas'">← Назад</button><button class="btn primary" @click="wizFinish">Начать встречу</button></div>
        </template>
      </div>
    </div>

    <!-- ===== QR на весь экран ===== -->
    <div v-if="fullQr" class="full" @click.self="fullQr = false">
      <div class="drag" data-tauri-drag-region></div>
      <div class="full-in">
        <img :src="qrBig" alt="QR-код ссылки для участников">
        <div class="full-text">
          <div class="eyebrow inv">Наведите камеру телефона</div>
          <textarea class="full-title" rows="1" :value="meetingTitle" aria-label="Название встречи — можно исправить" title="Нажмите, чтобы исправить название" @input="fit($event.target)" @vue:mounted="({ el }) => fit(el)" @change="setTitle" @keydown.enter.prevent="$event.target.blur()"></textarea>
          <div class="urlrow"><span class="url big-url">{{ voteUrlShort }}</span><button class="copy" :class="{ ok: linkCopied }" @click="copyLink">{{ linkCopied ? "✓ Скопировано" : "Скопировать" }}</button></div>
          <div class="inv-muted">Подключились: {{ people.length }} · ссылку можно скопировать в чат Zoom</div>
          <button class="sbtn" @click="fullQr = false">Закрыть · Esc</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.shell{display:grid;grid-template-columns:260px minmax(0,1fr);height:100%}
.drag{position:absolute;top:0;left:0;right:0;height:38px}
.side{position:relative;background:var(--ink);color:var(--ink-fg);padding:44px 18px 18px;display:flex;flex-direction:column;gap:20px;overflow-y:auto}
.inv{color:var(--ink-muted)}
.inv-muted{color:var(--ink-muted)}
.small{font-size:.78rem;margin:0}
.block{display:flex;flex-direction:column;gap:9px}
.grow{flex:1}
.qr{background:#fff;border:none;border-radius:12px;padding:8px;width:100%;aspect-ratio:1;display:block}
.qr img{width:100%;height:100%;display:block;image-rendering:pixelated}
.url{font-size:.8rem;word-break:break-all;color:#c4d3cc;min-width:0}
.urlrow{display:flex;align-items:center;justify-content:space-between;gap:8px}
.copy{flex:none;border:1px solid var(--ink-line);background:transparent;color:var(--ink-fg);border-radius:8px;padding:4px 9px;font-size:.75rem;font-weight:600}
.copy:hover{border-color:var(--ink-ok)}
.copy.ok{border-color:var(--ink-ok);color:var(--ink-ok)}
.linkrow{display:flex;gap:8px;align-items:center}
.linkrow .link{flex:1;min-width:0}
.sbtn{border:1px solid var(--ink-line);background:transparent;color:var(--ink-fg);border-radius:10px;padding:8px 10px;font-weight:600;font-size:.82rem}
.sbtn:hover:not(:disabled){border-color:var(--ink-ok)}
.sbtn.wide{width:100%;padding:10px}
.people{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px;font-size:.88rem}
.people li{display:flex;justify-content:space-between;align-items:center;gap:8px}
.pname{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pright{display:flex;align-items:center;gap:6px}
.pst{font-size:.72rem;color:var(--ink-muted);white-space:nowrap}
.pst.ok{color:var(--ink-ok)}
.ask{border:1px solid var(--ink-line);background:transparent;color:var(--ink-muted);border-radius:6px;padding:0 6px;font-size:.75rem;line-height:1.6}
.ask:hover{color:var(--ink-fg);border-color:var(--ink-ok)}
.ask.done{color:var(--ink-ok)}
.radio{display:grid;grid-template-columns:auto 1fr;gap:8px;align-items:start;font-size:.84rem;cursor:pointer}
.radio input[type=radio]{margin-top:3px;accent-color:var(--ink-ok)}
.radio small{display:block;color:var(--ink-muted);font-size:.74rem}
.radio.light small{color:var(--muted)}
.radio.light input[type=radio]{accent-color:var(--accent)}
.ninput{width:4.6em;padding:3px 6px;text-align:center;font-variant-numeric:tabular-nums;border-radius:6px}
.ninput.dark{background:transparent;color:var(--ink-fg);border-color:var(--ink-line);width:3.6em}

.content{display:flex;flex-direction:column;min-width:0;min-height:0}
.topbar{height:38px;flex:none;display:flex;align-items:center;justify-content:space-between;padding:0 14px 0 18px;border-bottom:1px solid var(--line)}
.toptitle{font-size:.78rem;font-weight:600;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;margin-right:12px}
.conn{display:inline-flex;align-items:center;gap:7px;border:1px solid var(--line);background:var(--paper);border-radius:999px;padding:3px 11px;font-size:.76rem;color:var(--muted)}
.conn:hover{border-color:var(--accent)}
.cdot{width:8px;height:8px;border-radius:50%;background:#e08a3c}
.conn.on .cdot{background:var(--accent)}
.conn.denied{color:var(--warn)}

.work{flex:1;display:grid;grid-template-columns:330px minmax(0,1fr);min-height:0}
.queue{border-right:1px solid var(--line);display:flex;flex-direction:column;gap:10px;padding:16px 14px;min-height:0;overflow-y:auto;background:var(--bg)}
.qhead{display:flex;justify-content:space-between;align-items:baseline}
.qhead h2{font-family:var(--display);font-size:1rem;font-weight:500}
.qadd{display:flex;gap:6px}
.qadd input{flex:1;padding:9px 11px}
.qlist{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}
.qitem{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:6px;align-items:center;background:var(--paper);border:1px solid var(--line);border-radius:10px;padding:7px 6px 7px 4px;cursor:grab}
.qitem.cur{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent) inset}
.qitem.dragging{opacity:.4}
.qitem.over{box-shadow:0 -3px 0 0 var(--accent)}
.grip{color:var(--muted);font-size:.8rem;letter-spacing:-2px;padding:0 4px;cursor:grab;user-select:none}
.qbody{display:flex;flex-direction:column;gap:4px;min-width:0}
.qtitle{border:1px solid transparent;background:transparent;padding:2px 4px;font-weight:600;font-size:.86rem;border-radius:6px;width:100%}
.qtitle:hover{border-color:var(--line)}
.qchips{display:flex;gap:4px;flex-wrap:wrap;padding-left:4px}
.chip{font-size:.7rem;padding:1px 7px;border-radius:999px;border:1px solid var(--line);color:var(--muted);font-variant-numeric:tabular-nums}
.chip.live{background:var(--accent);border-color:var(--accent);color:var(--accent-fg)}
.chip.done{background:var(--accent-soft);border-color:transparent;color:var(--fg)}
.qacts{display:flex;align-items:center}
.updown{display:flex;flex-direction:column}
.tiny{font-size:.7rem;padding:0 5px;line-height:1.2}
.qend{min-height:18px;border-radius:8px;font-size:.75rem;color:var(--muted);text-align:center}
.qend.over{box-shadow:0 -3px 0 0 var(--accent)}
.qempty{padding:10px 2px}

.stage{padding:18px 24px 40px;display:flex;flex-direction:column;gap:18px;overflow-y:auto;min-width:0}
.nextbar{display:flex;gap:14px;align-items:center;flex-wrap:wrap}
.next{padding:12px 18px;font-size:.95rem}
.nextinfo{display:flex;flex-direction:column;gap:4px;min-width:0}
.nextinfo .note{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:520px}
.chk{display:flex;align-items:center;gap:6px}
.current{display:flex;flex-direction:column;gap:4px}
.title{font-family:var(--display);font-size:1.35rem;font-weight:700;line-height:1.25}
.rounds{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:14px}
.round.bad{border-color:var(--bad);box-shadow:0 0 0 1px var(--bad) inset}
.avg.blockedtxt{font-size:1.25rem;color:var(--bad);line-height:1.2}
.obst{list-style:none;margin:0;padding:8px 10px;border-radius:8px;background:var(--bad-soft);display:flex;flex-direction:column;gap:4px;font-size:.8rem}
.ans.zero{background:var(--bad-soft)}
.chip.bad{background:var(--bad-soft);border-color:transparent;color:var(--bad)}
tr.bad td{background:var(--bad-soft)}
tr.sect td{font-size:.76rem;font-weight:600;color:var(--bad);border-bottom:none;padding-top:16px}
.obst-line{display:flex;flex-direction:column;gap:2px;font-size:.76rem;color:var(--muted);margin-top:3px}
.round{border:1px solid var(--line);border-radius:12px;padding:14px;display:flex;flex-direction:column;gap:11px;min-width:0}
.round.on{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent) inset}
.rhead{display:flex;justify-content:space-between;align-items:center;gap:10px}
.rhead.wrap{flex-wrap:wrap}
.rhead h3{font-size:1rem}
.avg{font-size:2.5rem}
.facts{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center;font-size:.84rem;color:var(--muted);font-variant-numeric:tabular-nums}
.facts b{color:var(--fg)}
.bars{display:flex;flex-direction:column;gap:6px}
.barrow{display:grid;grid-template-columns:1.2em 1fr 1.8em auto;gap:8px;align-items:center;font-size:.84rem;font-variant-numeric:tabular-nums}
.barrow b{font-family:var(--display)}
.track{height:10px;border-radius:5px;background:var(--bg);overflow:hidden}
.fill{height:100%;border-radius:5px;transition:width .25s}
.fill.s0{background:var(--bad)}.fill.s1{background:var(--s1)}.fill.s2{background:var(--s2)}.fill.s3{background:var(--s3)}
.cnt{text-align:right}
.adj{display:flex}
.adj .ghost{padding:0 7px;font-size:1rem}
.answers{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.ans{font-size:.8rem;padding:3px 9px;border-radius:8px;background:var(--bg);display:inline-flex;gap:6px}
.ans b{font-family:var(--display);font-size:.76rem}
.ans.pending{color:var(--muted);border:1px dashed var(--line);background:transparent}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.impact{display:flex;align-items:center;gap:14px;padding:12px 16px;border-radius:12px;background:var(--accent-soft);flex-wrap:wrap}
.impact .big{font-size:1.8rem}
.empty{border:1px dashed var(--line);border-radius:12px;padding:32px 20px;text-align:center;display:flex;flex-direction:column;gap:10px;align-items:center}
.empty .big{font-size:1.3rem}
.results{display:flex;flex-direction:column;gap:10px}
.toggle{display:inline-flex;border:1px solid var(--line);border-radius:8px;overflow:hidden}
.toggle button{border:none;background:var(--paper);padding:6px 10px;font-size:.8rem}
.toggle button[aria-pressed="true"]{background:var(--accent);color:var(--accent-fg)}
.tablewrap{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums;font-size:.86rem;min-width:540px}
th,td{padding:7px 10px;border-bottom:1px solid var(--line);text-align:left}
th{font-size:.7rem;text-transform:uppercase;letter-spacing:.07em;color:var(--muted);font-weight:600}
td.n,th.n{text-align:right;white-space:nowrap}
tr.cur td{background:var(--accent-soft)}
.ibar{display:inline-block;height:8px;border-radius:4px;background:var(--accent);margin-left:8px;vertical-align:middle}
.tsv{width:100%;min-height:90px;font-family:ui-monospace,monospace;font-size:.78rem}

.overlay{position:fixed;inset:0;background:color-mix(in srgb, var(--ink) 82%, transparent);display:flex;align-items:center;justify-content:center;padding:40px;z-index:20}
.wizard{position:relative;background:var(--paper);border-radius:16px;width:min(720px,100%);max-height:100%;overflow-y:auto;padding:22px 26px;display:flex;flex-direction:column;gap:14px;box-shadow:0 30px 80px -30px rgba(0,0,0,.6)}
.wtop{display:flex;justify-content:space-between;align-items:center}
.steps{list-style:none;margin:0;padding:0;display:flex;gap:6px;flex-wrap:wrap}
.steps li{font-size:.76rem;font-weight:600;padding:4px 10px;border-radius:999px;border:1px solid var(--line);color:var(--muted)}
.steps li.on{background:var(--accent);border-color:var(--accent);color:var(--accent-fg)}
.steps li.done{background:var(--accent-soft);border-color:transparent;color:var(--fg)}
.wh{font-family:var(--display);font-size:1.3rem;font-weight:700}
.field{display:flex;flex-direction:column;gap:6px}
.field textarea{font:inherit;color:var(--fg);background:var(--paper);border:1px solid var(--line);border-radius:10px;padding:10px 12px;resize:vertical}
.choice{display:flex;flex-direction:column;gap:10px;border:1px solid var(--line);border-radius:12px;padding:12px}
.wfoot{display:flex;justify-content:space-between;gap:10px;margin-top:4px}
.invite{display:grid;grid-template-columns:240px minmax(0,1fr);gap:20px;align-items:start}
.invite img{width:100%;border-radius:12px;border:1px solid var(--line)}
.invite-r{display:flex;flex-direction:column;gap:10px;min-width:0}
.link{font-weight:600;word-break:break-all;padding:8px 10px;border-radius:8px;background:var(--bg);user-select:all}
.joined{display:flex;flex-wrap:wrap;gap:6px}

.full{position:fixed;inset:0;background:var(--ink);color:var(--ink-fg);display:flex;align-items:center;justify-content:center;padding:40px;z-index:30}
.full-in{display:flex;gap:48px;align-items:center;flex-wrap:wrap;justify-content:center}
.full-in img{width:min(62vh,52vw);height:auto;border-radius:16px;background:#fff;padding:14px}
.full-text{display:flex;flex-direction:column;gap:14px;width:min(460px,90vw)}
.full-title{font-family:var(--display);font-size:2rem;font-weight:700;line-height:1.2;color:var(--ink-fg);background:transparent;border:1px dashed transparent;border-radius:10px;padding:4px 8px;margin-left:-8px;width:100%;resize:none;overflow:hidden;white-space:pre-wrap;word-break:break-word}
.full-title:hover,.full-title:focus{border-color:var(--ink-line);outline:none}
.wtitle{font-family:var(--display);font-weight:700;font-size:1.1rem}
.big-url{font-size:1.3rem}
@media (max-width:1100px){.work{grid-template-columns:290px minmax(0,1fr)}}
.side-actions{display:grid;grid-template-columns:1fr;gap:8px}
.opt{display:grid;grid-template-columns:auto 1fr;gap:10px;align-items:start;border:1px solid var(--line);border-radius:12px;padding:12px 14px;cursor:pointer}
.opt.sel{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent) inset}
.opt input[type=radio]{margin-top:3px;accent-color:var(--accent)}
.opt small{display:block;color:var(--muted);font-size:.8rem;margin-top:2px}
.numrow{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px;font-size:.86rem}
.ninput.big{width:5em;font-size:1.05rem;padding:6px 8px}
.wlist{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}
.wlist li{display:grid;grid-template-columns:1.6em minmax(0,1fr) auto auto;gap:8px;align-items:center;border:1px solid var(--line);border-radius:10px;padding:6px 8px}
.wlist .idx{color:var(--muted);font-variant-numeric:tabular-nums;text-align:right}
.wlist .wt{font-weight:600;overflow-wrap:anywhere}
</style>
