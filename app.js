// © 2026 Simondesol (Desdel). Todos los derechos reservados. Ver LICENSE.
import { BASE_FOODS, synonymsOf } from './foods-base.js';
import { QUIZ, QUIZ_CATS } from './quiz.js';
import { GUIDES, GUIDE_ZONES } from './ejercicios.js';
import { PROGRAMS, LEVELS, LOOSE_ROUTINES } from './programas.js';
import { ANIMS, mountAnim } from './animaciones.js';

// ---------- Datos ----------
// Cada usuario tiene una copia en el teléfono (para usar la app sin internet en el gym)
// que se sincroniza con su cuenta en la nube. El entrenamiento en curso solo vive en el teléfono.
const LEGACY_KEY = 'sdesdel-v1';                 // datos de antes de que existieran las cuentas
const userKey = id => `sdesdel-u-${id}`;
const $app = document.getElementById('app');
const $tabs = document.getElementById('tabs');

const emptyWater = () => ({ goalMl: null, days: {} });   // days: { 'AAAA-MM-DD': [{ at, ml }] }
// Nutrición: alimentos (valores por 100 g), dietas con comidas y el registro de comidas marcadas por día
const emptyNutrition = () => ({ foods: [], diets: [], activeDietId: null, log: {} });
const emptyDb = () => ({ routines: [], workouts: [], draft: null, notes: {}, bodyweight: [], body: {}, sleep: [], skinfolds: [], measures: [], programs: [], plan: null, planLog: [], water: emptyWater(), nutrition: emptyNutrition() });
const emptySynced = () => ({ main: null, w: {}, wAt: 0 });   // wAt: hasta cuándo tenemos los entrenamientos de la nube
let db = emptyDb();
let user = null;                 // { uid, email, username }
let synced = emptySynced();      // último estado confirmado por la nube (para saber qué falta subir)
let cloud = null;                // módulo de conexión (cloud.js)
let status = 'booting';          // booting | signed-out | ready | load-error | fatal
let pendingUsername = null;      // nombre elegido al registrarse (Firebase lo avisa un poco después)
let pendingBody = null;          // estatura y sexo elegidos al registrarse (se guardan al entrar)
let authUser = null;             // último usuario informado por Firebase
let firstOpen = true;            // la app recién se abrió (para volver al entrenamiento en curso)

let lastUnit = 'kg';
// Unidades de peso; "placas" es para máquinas con los números borrados (se anota cuántas placas)
const UNITS = ['kg', 'lb', 'placas'];
const unitShort = u => (u === 'placas' ? 'pl.' : u);
// Nombre con la flecha › pegada a su última palabra (si no cabe, baja junto con la palabra)
const nameChev = name => { const t = esc(name), k = t.lastIndexOf(' ');
  return `${k < 0 ? '' : t.slice(0, k + 1)}<span class="nw">${k < 0 ? t : t.slice(k + 1)}&nbsp;<span class="chev">›</span></span>`; };
const unitKind = u => (u === 'placas' ? 'placas' : 'peso');
const openHistory = new Set();   // ejercicios con el historial desplegado
const HIST_FIRST = 5;
const histShown = new Map();   // cuántos entrenos del historial se ven por ejercicio (al entrenar)
let editingNote = null;          // ejercicio cuya nota se está editando
let editBuf = null;              // copia de un entrenamiento guardado que se está editando
let justFinished = null;         // entrenamiento recién guardado (para mostrar el resumen)
let saveAsOpen = null, saveAsDone = null;   // "Guardar como rutina" de un entreno libre: abierto / descartado

function persistLocal() {
  if (user && !viewing) localStorage.setItem(userKey(user.uid), JSON.stringify({ db, synced }));
}
function save() {
  autoUnilateral();   // ejercicio unilateral recién agregado: parte con la opción activada
  if (viewing) { scheduleCoachEdits(); return; }   // viendo a un atleta: sus rutinas cambiadas se le envían
  recordPlan();
  syncDraftRoutine();
  persistLocal(); scheduleSync(); scheduleProfile(); scheduleCoachSummary(); scheduleRemind();
}

// Datos guardados en el teléfono antes de tener cuenta (se suben al iniciar sesión)
function readLegacy() {
  try {
    const d = JSON.parse(localStorage.getItem(LEGACY_KEY));
    if (d && Array.isArray(d.routines) && Array.isArray(d.workouts) && (d.routines.length || d.workouts.length)) {
      d.notes = d.notes || {};
      return d;
    }
  } catch (e) { /* datos corruptos o vacíos */ }
  return null;
}

// ---------- Utilidades ----------
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = s => {
  const t = String(s ?? '').trim().replace(',', '.');
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};
const fmtNum = n => (n == null ? '–' : String(n).replace('.', ','));
const toField = n => (n == null ? '' : String(n).replace('.', ','));
const fmtDate = iso => new Date(iso).toLocaleDateString('es', { weekday: 'short', day: 'numeric', month: 'short' });
const fmtLongDate = iso => new Date(iso).toLocaleDateString('es', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const setsCount = w => w.exercises.reduce((a, ex) => a + ex.sets.length, 0);
const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

// Descanso: se guarda en segundos y se muestra como m:ss
const fmtRest = sec => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
function parseRest(text) {
  const t = text.trim().replace(',', '.');
  if (t === '') return 0;
  const m = t.match(/^(\d+):(\d{1,2})$/);
  if (m) return +m[1] * 60 + +m[2];
  const n = Number(t);                       // sin ":" se toma como minutos (ej. "5" o "1.5")
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 60) : null;
}

// Reloj desde que empezaste: "42:15" o "1:05:20"
function elapsedClock(startIso) {
  const sec = Math.max(0, Math.floor((Date.now() - new Date(startIso).getTime()) / 1000));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), ss = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

function fmtDuration(sec) {
  if (sec < 60) return 'menos de 1 min';
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  return h ? (m ? `${h} h ${m} min` : `${h} h`) : `${m} min`;
}

// ---------- Comparación de series ----------
// Una serie es mejor si su récord estimado (1RM, Epley + RIR) es mayor, igual que en Progreso:
// 110 × 1 no es mejor que 100 × 20. Con peso corporal se suma tu peso de ese día (bw).
// Las libras se pasan a kg para poder comparar ejercicios que cambiaron de unidad.
const toKg = (w, unit) => (w == null ? 0 : unit === 'lb' ? w * 0.45359237 : w);
// Ejercicio por lado (búlgara, remo a una mano…): r = izquierda, r2 = derecha. Cuenta el lado más débil
// Técnicas unilaterales: en tus rutinas parten con "Unilateral" activado (side: false = lo apagaste tú y se respeta)
const UNI_GUIDES = new Set(['remo-mancuerna', 'curl-concentrado', 'sentadilla-bulgara', 'sentadilla-bulgara-multipower', 'sentadilla-bulgara-barra',
  'split-squat', 'split-squat-barra', 'step-up', 'patada-gluteo', 'patada-gluteo-maquina', 'flexion-lateral']);
const isUniGuide = g => !!g && (UNI_GUIDES.has(g.id) || /unilateral/i.test(g.name));
function autoUnilateral() {
  let changed = false;
  const fix = e => { if (e.side === undefined && isUniGuide(guideFor(e.name, e.guide))) { e.side = true; changed = true; } };
  for (const r of db.routines) for (const e of r.exercises) { fix(e); (e.alts || []).forEach(fix); }
  return changed;
}
// Serie por lado: r2 existe (null = ese lado no se hizo). Cuenta el lado más débil de los que hiciste
const isSideSet = s => s.r2 !== undefined;
const repsMin = s => { if (!isSideSet(s)) return s.r;
  const v = [s.r, s.r2].filter(x => x != null && x !== '').map(Number); return v.length ? Math.min(...v) : null; };
const repsText = s => `${fmtNum(s.r)}${isSideSet(s) ? ` / ${fmtNum(s.r2)}` : ''}`;
const setStrength = x => est1rm((x.bw || 0) + toKg(x.w || 0, x.unit), repsMin(x) || 1, x.rir);
// Con peso corporal, cada serie cuenta con lo que pesabas ese día (más peso tuyo con el mismo lastre = moviste más)
function cmpPlain(a, b) {
  const sb = setStrength(b), diff = setStrength(a) - sb;
  return Math.abs(diff) < Math.max(0.05, sb * 0.005) ? 0 : diff > 0 ? 1 : -1;
}
// Un lado de una serie como serie normal ('l' izquierda = r, 'd' derecha = r2); sin lados, los dos son la misma
const hasN = v => v != null && v !== '';
function sidePart(x, k) {
  if (x.side) return x.side[k] || null;   // mejor marca por lado (de bestSets)
  const r = !isSideSet(x) ? x.r : k === 'l' ? x.r : x.r2;
  return hasN(r) ? { w: x.w, r, rir: x.rir, unit: x.unit, bw: x.bw } : null;
}
function cmpSet(a, b) {
  if (isSideSet(a) || a.side || b.side) {
    let up = false, eq = false, any = false;
    for (const k of ['l', 'd']) {
      const x = sidePart(a, k), y = sidePart(b, k);
      if (!x || !y) continue;
      any = true;
      const c = cmpPlain(x, y);
      if (c > 0) up = true; else if (c === 0) eq = true;
    }
    if (any) return up ? 1 : eq ? 0 : -1;
  }
  return cmpPlain(a.side ? a.side.l || a.side.d : a, b.side ? b.side.l || b.side.d : b);
}
// "25 lb × 7 / 8" (o "Izq 25 lb × 7 · Der 20 lb × 10" si el mejor de cada lado fue con distinto peso)
function bestText(b, unit = b.unit) {
  const u = unit ? ` ${unit}` : '';   // unit '' = sin unidad (ya está en el título)
  if (!b.side) return `${fmtNum(b.w)}${u} × ${repsText(b)}`;
  const { l, d } = b.side, one = x => `${fmtNum(x.w)}${u} × ${fmtNum(x.r)}`;
  if (l && d && l.w === d.w) return `${fmtNum(l.w)}${u} × ${fmtNum(l.r)} / ${fmtNum(d.r)}`;
  return [l && `Izq ${one(l)}`, d && `Der ${one(d)}`].filter(Boolean).join(' · ');
}
// Tu peso de ese día, solo en ejercicios con peso corporal
const bwFor = (ex, dateIso) => (ex.unit !== 'placas' && isBwEx(ex) ? bwOn(dateIso) || 0 : 0);

// ---------- Gimnasios ----------
// db.body.gyms = [{ id, name }] (sin lista: uno solo, "Gimnasio actual" con id 'g0'); db.body.gym = donde entrenas ahora.
// Cada entreno guarda su gym (sin gym = 'g0'). Máquinas y poleas se comparan solo con el mismo gimnasio (pesan distinto);
// barra, mancuernas y peso corporal con todos. db.body.gymEx[exerciseId] = true/false fuerza "por gimnasio" o "compartido".
const GYM0 = 'g0';
const gymsList = () => (db.body.gyms && db.body.gyms.length ? db.body.gyms : [{ id: GYM0, name: 'Gimnasio actual' }]);
const multiGym = () => gymsList().length > 1;
const curGym = () => { const g = db.body.gym, l = gymsList(); return l.some(x => x.id === g) ? g : l[0].id; };
const gymName = id => (gymsList().find(x => x.id === id) || {}).name || 'Otro gimnasio';
const gymOf = w => w.gym || GYM0;
const draftGym = d => d.gym || (d.editOf ? GYM0 : curGym());
const ensureGyms = () => { if (!db.body.gyms || !db.body.gyms.length) db.body.gyms = [{ id: GYM0, name: 'Gimnasio actual' }]; return db.body.gyms; };
const MACHINE_RE = /maquina|polea|cable|smith|multipower|prensa|hack|jalon|pec ?deck|peck|contractora|abductor|aductor|extension de (cuadriceps|piernas)|curl femoral|curl de piernas?|chest press|crossover|cruce de|remo en t\b|t-?bar|landmine|pendulo|belt squat|v-?squat|asistid|katana|cuerda|barra t\b|remo sentado|hammer(?! curl)|pallof|soleo|(talones|pantorrillas?|gemelos) sentado/;
const MACHINE_GUIDES = new Set(['face-pull', 'face-pull-rodillas', 'pallof', 'pantorrillas-sentado', 'triceps-cuerda', 'remo-barra-t', 'remo-barra-t-apoyado']);
const gymExCache = new Map();
function gymSplitEx(exerciseId, ex) {
  const o = (db.body.gymEx || {})[exerciseId];
  if (o != null) return o;
  if (!ex) return false;
  const key = `${exerciseId}|${ex.name}|${ex.guide}|${ex.unit}`;
  if (!gymExCache.has(key)) {
    const g = ex.guide && ex.guide !== 'none' ? GUIDE_BY_ID.get(ex.guide) : guideFor(ex.name, ex.guide);
    gymExCache.set(key, ex.unit === 'placas' || (g && MACHINE_GUIDES.has(g.id)) || MACHINE_RE.test(normText(`${ex.name || ''} ${g ? `${g.id} ${g.name}` : ''}`)));
  }
  return gymExCache.get(key);
}
// ¿Este entreno no cuenta para comparar? (otro gimnasio y el ejercicio es de máquina o polea)
const gymSkip = (w, ex, gym, exerciseId) => !!gym && gymOf(w) !== gym && gymSplitEx(exerciseId, ex);

// ---------- Otra máquina del mismo ejercicio ----------
// db.body.machines[exerciseId] = [{ id, name, gym }]: máquinas iguales (2 pec decks, 2 poleas) que pesan distinto.
// Cada entreno guarda ex.machine (sin machine = la principal) y cada máquina se compara solo con sus entrenos.
const machinesOf = (exerciseId, gym) => ((db.body.machines || {})[exerciseId] || []).filter(m => (m.gym || GYM0) === gym);
const machineName = (exerciseId, id) => (((db.body.machines || {})[exerciseId] || []).find(m => m.id === id) || {}).name || 'Otra máquina';
const machineSkip = (ex, machine) => machine != null && (ex.machine || '') !== machine;

// Mejor serie de cada posición (serie 1, serie 2...) en los entrenamientos anteriores a `before`
// unit: solo compara con sesiones de la misma clase (placas con placas; kg y lb entre sí)
// rid: solo los entrenos de esa rutina (en cada rutina rindes distinto según el orden y el cansancio); null = todos
function bestSets(exerciseId, before = db.workouts.length, unit = null, rid = null, gym = null, machine = '') {
  const best = [];
  for (let k = 0; k < before; k++) {
    if (rid && db.workouts[k].routineId !== rid) continue;
    if (db.workouts[k].deload || db.workouts[k].comeback) continue;   // descarga o vuelta de una pausa: no es tu marca
    const ex = db.workouts[k].exercises.find(e => e.exerciseId === exerciseId);
    if (!ex || (unit && unitKind(ex.unit) !== unitKind(unit))) continue;
    if (gymSkip(db.workouts[k], ex, gym, exerciseId) || machineSkip(ex, machine)) continue;   // máquina de otro gimnasio u otra máquina
    const bw = bwFor(ex, db.workouts[k].date);   // con peso corporal, cada serie con lo que pesabas ese día
    ex.sets.forEach((s, j) => {
      const c = { w: s.w, r: s.r, ...(isSideSet(s) ? { r2: s.r2 } : {}), rir: s.rir, unit: ex.unit, bw };
      if (isSideSet(c) || (best[j] && best[j].side)) {
        const cur = best[j] ? { l: sidePart(best[j], 'l'), d: sidePart(best[j], 'd') } : { l: null, d: null };
        for (const k of ['l', 'd']) { const p = sidePart(c, k); if (p && (!cur[k] || cmpPlain(p, cur[k]) > 0)) cur[k] = p; }
        const any = cur.l || cur.d;
        best[j] = { side: cur, w: any.w, r: (cur.l || any).r, r2: (cur.d || any).r, unit: ex.unit, bw: any.bw };
      } else if (!best[j] || cmpSet(c, best[j]) > 0) best[j] = c;
    });
  }
  return best;
}

// Mejor bajada de cada serie (best[j][k]: bajada k de la serie j), igual que bestSets. El rest pause va aparte (best[j]['rp' + k])
const dKey = (x, k) => (x.rp ? `rp${k}` : k);
function bestDrops(exerciseId, before = db.workouts.length, unit = null, rid = null, gym = null, machine = '') {
  const best = [];
  for (let n = 0; n < before; n++) {
    const w = db.workouts[n];
    if ((rid && w.routineId !== rid) || w.deload || w.comeback) continue;
    const ex = w.exercises.find(e => e.exerciseId === exerciseId);
    if (!ex || (unit && unitKind(ex.unit) !== unitKind(unit))) continue;
    if (gymSkip(w, ex, gym, exerciseId) || machineSkip(ex, machine)) continue;
    const bw = bwFor(ex, w.date);
    ex.sets.forEach((s, j) => (s.drops || []).forEach((x, k) => {
      const c = { w: x.w, r: x.r, ...(isSideSet(x) ? { r2: x.r2 } : {}), unit: ex.unit, bw }, key = dKey(x, k);
      best[j] ||= [];
      if (!best[j][key] || cmpSet(c, best[j][key]) > 0) best[j][key] = c;
    }));
  }
  return best;
}
const dropCmp = (x, ex, best) => liveCmp(x, { ...ex, rir: false }, best);

// Compara lo que se está escribiendo con la mejor marca (null si no hay nada que comparar)
function liveSet(s, ex) {
  // Los íconos de progreso recién cuando escribes el peso (o lastre), las repeticiones y, si lo usas, el RIR
  const has = v => v !== '' && v != null;
  if (!(has(s.r) || (ex.side && has(s.r2))) || !has(s.w)) return null;
  if (ex.rir && !has(s.rir)) return null;   // con RIR: también tiene que estar anotado
  const raw = s;
  s = { ...s, ...bwEff(s, lastreEx(ex)) };
  const w = num(s.w), r = ex.side && !has(raw.r) ? null : num(s.r), r2 = ex.side && has(raw.r2) ? num(s.r2) : null;
  if (w == null && r == null && r2 == null) return null;
  return { w, r, ...(ex.side ? { r2 } : {}), rir: num(s.rir), unit: ex.unit, bw: bwFor(ex, new Date().toISOString()) };
}
function liveCmp(s, ex, best) {
  const c = best && liveSet(s, ex);
  return c ? cmpSet(c, best) : null;
}
// Tarjeta "¿por qué?": al tocar el ícono de subiste / igualaste / bajaste se explica con el 1RM estimado de las dos series
let markWhy = null;   // ícono tocado: 'i-j' (serie) o 'i-j-k' (bajada del dropset)
function whyPop(key, c, best, ex) {
  if (markWhy !== key || !c || !best) return '';
  const k = cmpSet(c, best);
  const u = unitShort(ex.unit), bwKg = c.bw || best.bw || 0;
  const inU = kg => (ex.unit === 'lb' ? kg / 0.45359237 : kg);   // setStrength está en kg
  const show = kg => fmtNum(round1(inU(kg)));
  const desc = x => `${bwKg ? '+' : ''}${fmtNum(x.w)} ${u} × ${repsText(x)}${x.rir != null ? ` (RIR ${fmtNum(x.rir)})` : ''}`;
  const diff = (a, b) => { const d = a - b, pct = b ? (d / b) * 100 : 0, sign = d > 0 ? '+' : d < 0 ? '−' : '';
    return `${sign}${fmtNum(round1(Math.abs(inU(d))))} ${u} (${sign}${fmtNum(round1(Math.abs(pct)))}%)`; };
  const title = k > 0 ? 'Superaste tu mejor marca' : k < 0 ? 'Bajo tu mejor marca' : 'Igualaste tu mejor marca';
  const side = isSideSet(c) || !!best.side;
  const body = side
    ? ['l', 'd'].map(s => { const x = sidePart(c, s), y = sidePart(best, s);
        if (!x || !y) return '';
        const a = setStrength(x), b = setStrength(y), kk = cmpPlain(x, y), name = s === 'l' ? 'Izq' : 'Der';
        return `<div class="why-side ${kk > 0 ? 'up' : kk < 0 ? 'down' : 'eq'}"><strong>${name}</strong>
          <div class="why-row"><span>Hoy</span><span>${desc(x)}</span><b>1RM ≈ ${show(a)} ${u}</b></div>
          <div class="why-row"><span>Mejor</span><span>${desc(y)}</span><b>1RM ≈ ${show(b)} ${u}</b></div>
          <div class="why-diff">${diff(a, b)}</div></div>`; }).join('')
    : (() => { const a = setStrength(c), b = setStrength(best);
        return `<div class="why-row"><span>Hoy</span><span>${desc(c)}</span><b>1RM ≈ ${show(a)} ${u}</b></div>
      <div class="why-row"><span>Mejor</span><span>${desc(best)}</span><b>1RM ≈ ${show(b)} ${u}</b></div>
      <div class="why-diff">${diff(a, b)}${k === 0 ? ' · menos de 0,5% de diferencia cuenta como igual' : ''}</div>`; })();
  return `<div class="set-pop-wrap">
    <div class="set-pop-back" data-action="mark-why-close"></div>
    <div class="set-pop why-pop ${k > 0 ? 'up' : k < 0 ? 'down' : 'eq'}" role="dialog" aria-label="${title}">
      <strong>${title}</strong>
      ${body}
      <p class="muted small" style="margin:0">Se compara la fuerza estimada (1RM): así se pueden comparar series con distinto peso y repeticiones.${(c.rir != null || best.rir != null) ? ' El RIR suma las repeticiones que te quedaban.' : ''}${bwKg ? ' Incluye tu peso corporal.' : ''}${side ? ' En unilateral cada lado se compara con su mejor marca: si uno sube, subiste.' : ''}</p>
    </div>
  </div>`;
}

// Gráfico chico: sube (superaste), plano (igualaste), baja (bajo tu récord)
const TREND_ICON = {
  up: '<svg class="trend-ic" viewBox="0 0 24 24" aria-label="Superaste" role="img"><path d="M4 4v16h16"/><path d="M7.5 15.5l3.5-4 3 2.5 5-6.5"/><path d="M15.5 7.5H19V11"/></svg>',
  eq: '<svg class="trend-ic" viewBox="0 0 24 24" aria-label="Igualaste" role="img"><path d="M4 4v16h16"/><path d="M7.5 12.5h11"/><path d="M15.5 9.5l3 3-3 3"/></svg>',
  down: '<svg class="trend-ic" viewBox="0 0 24 24" aria-label="Bajo tu récord" role="img"><path d="M4 4v16h16"/><path d="M7.5 8l3.5 4 3-2.5 5 6.5"/><path d="M19 12.5V16h-3.5"/></svg>',
};
const markKind = c => (c > 0 ? 'up' : c < 0 ? 'down' : 'eq');
const markSpan = c => (c == null ? '' : `<span class="mark ${markKind(c)}">${TREND_ICON[markKind(c)]}</span>`);

function header(title, { back = false, home = false, sub = '', right = '', href = '', avatar = '' } = {}) {
  const titles = `${avatar}<div class="titles-text"><h1>${esc(title)}</h1>${sub ? `<div class="sub">${esc(sub)}</div>` : ''}</div>`;
  return `<header class="bar">
    ${back ? '<button class="icon" data-action="back" aria-label="Volver">‹</button>' : ''}
    ${home ? '<a class="icon home" href="#/" aria-label="Volver al inicio">‹</a>' : ''}
    ${href ? `<a class="titles" href="${href}">${titles}</a>` : `<div class="titles">${titles}</div>`}
    ${right}
  </header>`;
}

// ---------- Menú principal ----------
const GEAR = `<a class="icon gear" href="#/cuenta" aria-label="Cuenta y configuración">
  <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path fill="currentColor" d="M19.4 13a7.6 7.6 0 0 0 0-2l2-1.6a.5.5 0 0 0 .1-.6l-1.9-3.3a.5.5 0 0 0-.6-.2l-2.4 1a7.3 7.3 0 0 0-1.7-1l-.4-2.6a.5.5 0 0 0-.5-.4h-3.8a.5.5 0 0 0-.5.4l-.4 2.6a7.3 7.3 0 0 0-1.7 1l-2.4-1a.5.5 0 0 0-.6.2L2.5 8.8a.5.5 0 0 0 .1.6l2 1.6a7.6 7.6 0 0 0 0 2l-2 1.6a.5.5 0 0 0-.1.6l1.9 3.3c.1.2.4.3.6.2l2.4-1c.5.4 1.1.7 1.7 1l.4 2.6c0 .2.3.4.5.4h3.8c.2 0 .5-.2.5-.4l.4-2.6c.6-.3 1.2-.6 1.7-1l2.4 1c.2.1.5 0 .6-.2l1.9-3.3a.5.5 0 0 0-.1-.6ZM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7Z"/></svg>
</a>`;

const msgBtn = () => { const n = chats.filter(isUnread).length;
  return `<a class="icon msg-btn" href="#/social" aria-label="Mensajes${n ? ` (${n} sin leer)` : ''}">
  <svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" stroke-linecap="round"><path d="M3 5.5h18l-9.1 15.3-1.4-9.3z"/><path d="M10.5 11.5 21 5.5"/></svg>
  ${n ? `<span class="msg-count">${n > 9 ? '9+' : n}</span>` : ''}</a>`; };

const bar = (value, goal) => `<div class="meter" role="progressbar" aria-valuemin="0" aria-valuemax="${goal}" aria-valuenow="${value}">
  <span style="width:${Math.min(100, goal ? (value / goal) * 100 : 0)}%"></span></div>`;

// "hoy", "ayer", "hace 3 días"
function agoText(iso) {
  const days = Math.round((Date.parse(bwIso(todayKey())) - Date.parse(bwIso(dayKeyOf(iso)))) / 86400000);
  return days <= 0 ? 'hoy' : days === 1 ? 'ayer' : `hace ${days} días`;
}
function entrenoCard() {
  const d = db.draft, t = todayKey(), plan = plannedRoutine(t);
  let body;
  if (d) body = `<a class="muted" href="#/entrenar">Entrenamiento en curso: ${esc(d.routineName)} ›</a>`;
  else if (plan === undefined) {
    // Sin programa activo: se sugiere la rutina que hace más tiempo no haces
    const lastDone = id => { for (let k = db.workouts.length - 1; k >= 0; k--) if (db.workouts[k].routineId === id) return db.workouts[k].date; return ''; };
    const next = db.routines.filter(r => r.exercises.length && routineHere(r)).map(r => ({ r, at: lastDone(r.id) })).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))[0];
    body = next
      ? `<div class="hub-value">Sugerida: <strong>${esc(next.r.name)}</strong>${next.at ? ` <span class="small">· última vez ${esc(agoText(next.at))}</span>` : ''}</div>
        <div class="hub-btns"><button class="btn primary" data-action="start" data-id="${next.r.id}">Empezar</button><a class="btn center" href="#/rutinas">Otra rutina</a></div>`
      : '<button class="btn primary block" data-action="start-free">Entrenar sin rutina</button>';
  }
  else if (plan === null) body = `<span class="muted">Hoy: descanso</span>
      ${viewing ? '' : '<div class="hub-btns"><a class="btn center" href="#/rutinas">Entrenar igual</a></div>'}`;
  else if (trainedOn(t, plan.id)) body = `<span class="muted">Hoy ya entrenaste <strong>${esc(plan.name)}</strong></span>`;
  else body = `<div class="hub-value">Hoy te toca: <strong>${esc(plan.name)}</strong></div>
      <button class="btn primary" data-action="start" data-id="${plan.id}" ${plan.exercises.length ? '' : 'disabled'}>Empezar</button>`;
  return `<div class="card hub">
      <a class="hub-top" href="#/rutinas"><span class="hub-icon">🏋️</span><strong>Entreno</strong></a>
      ${body}
    </div>`;
}


// ---------- Resumen semanal (Inicio) ----------
// Lunes a domingo: entrenos (y lo que tocaba según Mi plan), peso, sueño, agua, dieta y récords
let weekOffset = 0;   // 0 = esta semana, 1 = la pasada
const WEEK_LETTERS = ['L', 'M', 'M', 'J', 'V', 'S', 'D'];
function weekSummary(offset) {
  const mon = mondayOf(new Date());
  mon.setDate(mon.getDate() - 7 * offset);
  const keys = Array.from({ length: 7 }, (_, k) => { const d = new Date(mon); d.setDate(d.getDate() + k); return dayKeyOf(d); });
  const today = todayKey(), past = keys.filter(k => k <= today);
  const prevKeys = keys.map(k => { const d = new Date(bwIso(k)); d.setDate(d.getDate() - 7); return dayKeyOf(d); });
  const inWeek = (list, ks) => list.filter(e => e.date >= ks[0] && e.date <= ks[6]);

  // Entrenos: cada día, entrenado / tocaba y no fue / descanso o futuro
  const days = keys.map(k => {
    const plan = plannedRoutine(k), trained = trainedOn(k);
    return { k, trained, planned: !!plan, future: k >= today };   // hoy todavía no cuenta como perdido
  });
  const done = db.workouts.filter(w => dayKeyOf(w.date) >= keys[0] && dayKeyOf(w.date) <= keys[6]);
  const planned = keys.some(k => planOn(k)) ? days.filter(d => d.planned).length : null;

  const avg = list => (list.length ? list.reduce((a, v) => a + v, 0) / list.length : null);
  const kg = avg(inWeek(db.bodyweight, keys).map(e => e.kg)), kgPrev = avg(inWeek(db.bodyweight, prevKeys).map(e => e.kg));
  const sleep = avg(inWeek(db.sleep, keys).map(e => e.h));
  const goal = waterGoal().ml;
  const water = past.filter(k => waterDay(k).reduce((a, e) => a + e.ml, 0) >= goal).length;
  // Dieta cumplida: marcaste todas las comidas de la dieta de ese día
  const dietOk = past.filter(k => {
    const log = N().log[k], diet = log && dietById(log.dietId);
    return diet && diet.meals.length && diet.meals.every(m => (log.done || []).includes(m.id));
  }).length;
  const prs = [];
  for (const w of done) for (const pr of newPRs(w)) if (!prs.includes(pr.name)) prs.push(pr.name);
  return { keys, days, done: done.length, planned, kg, kgPrev, sleep, water, dietOk, past: past.length, prs };
}

function weekCard() {
  if (!db.workouts.length) return '';
  const s = weekSummary(weekOffset);
  const stat = (label, value, sub = '') => `<div class="wk-stat"><span class="muted small">${label}</span><strong>${value}</strong>${sub ? `<span class="muted small">${sub}</span>` : ''}</div>`;
  // Solo lo que usas: peso y sueño si alguna vez los anotaste; agua y dieta si las anotaste en las últimas 2 semanas
  const recent = Array.from({ length: 14 }, (_, k) => { const d = new Date(); d.setDate(d.getDate() - k); return dayKeyOf(d); });
  const usesWater = recent.some(k => waterDay(k).length);
  const usesDiet = N().diets.length && recent.some(k => { const log = N().log[k]; return log && (log.done || []).length; });
  const stats = [
    ...(db.bodyweight.length ? [stat('Peso promedio', s.kg != null ? fmtKg(s.kg) : '—', s.kg != null && s.kgPrev != null ? (Math.abs(s.kg - s.kgPrev) < 0.05 ? 'igual que la anterior' : `${signed(s.kg - s.kgPrev)} kg vs la anterior`) : '')] : []),
    ...(db.sleep.length ? [stat('Sueño promedio', s.sleep != null ? fmtH(s.sleep) : '—')] : []),
    ...(usesWater ? [stat('Meta de agua', `${s.water} de ${s.past} días`)] : []),
    ...(usesDiet ? [stat('Dieta completa', `${s.dietOk} de ${s.past} días`)] : []),
  ];
  return `<section class="card hub week-card">
      <div class="hub-top"><span class="hub-icon">📅</span><strong>Tu semana</strong>
        <div class="range wk-range" role="group" aria-label="Semana">${[[0, 'Esta'], [1, 'Pasada']].map(([w, label]) =>
          `<button class="${w === weekOffset ? 'on' : ''}" data-action="week-sum" data-w="${w}">${label}</button>`).join('')}</div></div>
      <div class="wk-train">
        <span><strong>${s.planned ? `${s.done} de ${s.planned}` : s.done}</strong> ${s.planned ? 'entrenos del plan' : s.done === 1 ? 'entreno' : 'entrenos'}</span>
        <div class="wk-days">${s.days.map((d, k) =>
          `<button type="button" class="wk-day ${d.trained ? 'done' : d.planned && !d.future ? 'missed' : d.planned ? 'planned' : ''}" data-action="week-day" data-k="${d.k}" aria-label="${fmtDMY(d.k)}">${WEEK_LETTERS[k]}</button>`).join('')}</div>
      </div>
      ${stats.length ? `<div class="wk-stats">${stats.join('')}</div>` : ''}
      ${s.prs.length ? `<span class="muted small">${s.prs.length === 1 ? 'Récord' : `${s.prs.length} récords`}: <strong class="wk-prs">${s.prs.map(esc).join(', ')}</strong></span>` : ''}
    </section>`;
}

// Inicio: agua, peso y sueño (mirando a un atleta solo se muestra su peso; el resto está en el resumen semanal)
function waterSleepCards(ml, goal, streak) {
  return `<div class="card hub">
      <a class="hub-top" href="#/agua"><span class="hub-icon">💧</span><strong>Agua</strong>${streak >= 2 ? `<span class="badge on" title="Días seguidos cumpliendo tu meta">🔥 ${streak}</span>` : ''}</a>
      <a class="hub-value" href="#/agua"><strong>${fmtL(ml)} / ${fmtL(goal)}</strong> L${ml >= goal ? ' · ¡Meta cumplida! 🎉' : ''}</a>
      ${bar(ml, goal)}
      <div class="ex-actions">
        ${waterQuick().map(q => `<button class="btn" data-action="water-add" data-ml="${q.ml}">+${q.ml} ml</button>`).join('')}
      </div>
    </div>

    <div class="hub-pair">${bodyweightCard()}${sleepCard()}</div>`;
}

function viewHub() {
  const d = db.draft;
  const ml = waterToday(), goal = waterGoal().ml, streak = waterStreak();
  const tourOffer = tourSeen() || tourOpen || viewing ? '' : `<section class="card tour-offer">
      <div class="grow"><strong>¿Conoces todo lo que tiene Desdel?</strong><span class="muted small">Un recorrido corto por la app.</span></div>
      <button class="btn primary" data-action="tour-open">Ver tutorial</button>
      <button class="icon small" data-action="tour-offer-no" aria-label="No mostrar">✕</button>
    </section>`;
  return `${viewing ? '' : header('Desdel', { sub: 'Entrena. Anota. Supera.', right: msgBtn() })}
    <div class="hub-wrap">
    ${tourOffer}
    ${viewing ? studentCheckinsCard() : socialCard()}

    ${entrenoCard()}
    ${deloadCard()}
    ${checkinCard()}

    ${viewing ? `<div class="hub-pair">${nutritionCard()}${bodyweightCard()}</div>` : `${nutritionCard()}
    ${waterSleepCards(ml, goal, streak)}`}

    ${weekCard()}
    ${viewing ? `<button class="btn ghost block danger-text" data-action="student-del" data-uid="${esc(viewing.uid)}" style="margin-top:16px">Quitar a ${esc(viewing.name)} de mis atletas</button>` : ''}
    </div>
`;
}

// ---------- Nutrición ----------
// Alimentos: valores por 100 g. Dietas: comidas con alimentos y gramos; los totales se calculan solos.
// Cada día se marcan ✓ las comidas de la dieta que te comiste; la meta del día es el total de la dieta.
const N = () => db.nutrition;
const ZERO = { kcal: 0, p: 0, c: 0, f: 0 };
const fmtKcal = n => Math.round(n).toLocaleString('es-CL');
const fmtG = n => fmtNum(round1(n));
const BASE_BY_ID = new Map(BASE_FOODS.map(f => [f.id, f]));
const foodById = id => N().foods.find(f => f.id === id) || BASE_BY_ID.get(id);
// Busca por palabras (sin importar tildes ni mayúsculas): tus alimentos primero, después la base
const searchCache = new Map();
function searchText(f) {
  const key = `${f.name}|${f.alias || ''}`;
  if (!searchCache.has(key)) searchCache.set(key, normText(`${f.name} ${f.alias || ''} ${synonymsOf(f.name)}`).split(/[^a-z0-9%]+/));
  return searchCache.get(key);
}
function searchFoods(query, limit = 8) {
  const words = normText(query.trim()).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  // Cada palabra buscada debe coincidir con el comienzo de alguna palabra del nombre ("pollo" no encuentra "repollo")
  // Cada palabra buscada (o su singular) debe coincidir con el comienzo de alguna palabra del nombre,
  // de sus otros nombres o de sus sinónimos ("tallarines" encuentra "Fideos", también en tus alimentos)
  const sing = w => (w.length > 4 ? w.replace(/(es|s)$/, '') : w);
  const match = f => {
    const parts = searchText(f);
    return words.every(w => parts.some(x => x.startsWith(w) || x.startsWith(sing(w))));
  };
  const mine = N().foods.filter(match).sort((a, b) => a.name.localeCompare(b.name, 'es'));
  const myNames = new Set(N().foods.map(f => normText(f.name)));
  const base = BASE_FOODS.filter(f => match(f) && !myNames.has(normText(f.name)));
  return [...mine, ...base].slice(0, limit);
}
const foodResultBtn = (f, action, extra = '') => `<button type="button" class="food-pick" data-action="${action}" data-id="${f.id}" ${extra}>
  <span class="grow">${esc(f.name)}${f.base ? '' : ' <span class="badge on">Mío</span>'}</span>
  <span class="muted small">${f.unitG ? portionHint(f) : isUnit(f) && f.uw ? `${portionHint(f)} · ${fmtKcal(f.kcal)} kcal` : `${fmtKcal(f.kcal)} kcal${isUnit(f) ? ' c/u' : ''} · P ${fmtG(f.p)}`}</span></button>`;
const dietById = id => N().diets.find(d => d.id === id);
const sumM = list => list.reduce((a, m) => ({ kcal: a.kcal + m.kcal, p: a.p + m.p, c: a.c + m.c, f: a.f + m.f }), { ...ZERO });
// Alimentos por unidad (1 huevo, 1 rebanada...) o por 100 g
const isUnit = f => !!f && f.per === 'unit';
const perText = f => (isUnit(f) ? 'por unidad' : 'por 100 g');
// "120 g Carne molida" o "2 × Huevo"
// Porciones de la base: se puede anotar en unidades (it.n) o en gramos (it.g)
const byPortion = (food, it) => it.n != null && !!food.unitG;
const itemGrams = (food, it) => (byPortion(food, it) ? it.n * food.unitG : it.g || 0);
const portionPlural = (label, n) => (n === 1 ? label : `${label}s`);
const itemText = (food, it) => {
  if (isUnit(food)) return `${fmtNum(it.g)} × ${esc(food.name)}`;
  if (byPortion(food, it)) {
    const approx = ` (≈${fmtNum(Math.round(itemGrams(food, it)))} g)`;
    return food.unitLabel === 'unidad'
      ? `${fmtNum(it.n)} × ${esc(food.name)}${approx}`
      : `${fmtNum(it.n)} ${portionPlural(food.unitLabel, it.n)} ${esc(food.name)}${approx}`;
  }
  return `${fmtNum(it.g)} g ${esc(food.name)}`;
};
const portionHint = f => (f.unitG ? `1 ${f.unitLabel} ≈ ${f.unitG} g` : isUnit(f) && f.uw ? `1 unidad ≈ ${fmtNum(f.uw)} g` : '');
function itemMacros(it) {
  const food = foodById(it.foodId);
  if (!food) return { ...ZERO };
  const k = isUnit(food) ? (it.g || 0) : itemGrams(food, it) / 100;   // it.g = gramos, o cantidad si es por unidad
  return { kcal: food.kcal * k, p: food.p * k, c: food.c * k, f: food.f * k };
}
const mealMacros = meal => sumM(meal.items.map(itemMacros));
const dietMacros = diet => sumM(diet.meals.map(mealMacros));
const macroLine = m => `P ${fmtG(m.p)} g · C ${fmtG(m.c)} g · G ${fmtG(m.f)} g`;
// Macros de un alimento en la dieta, en corto: "P 17 · C 86 · G 9"
const itemMacroText = m => `${fmtKcal(m.kcal)} kcal · P ${fmtNum(Math.round(m.p))} · C ${fmtNum(Math.round(m.c))} · G ${fmtNum(Math.round(m.f))}`;

// Hoy: qué dieta se usa y qué comidas están marcadas
// Dietas vinculadas a días: N().dietLinks = { rest: dietId, [id de rutina]: dietId } (cada día con una sola dieta).
// Cada día se usa la de la rutina que toca según Mi plan (o la que entrenaste hoy), o la de descanso.
function dietLinks() {
  const n = N();
  if (!n.dietLinks) {
    // Antes era "días de entreno / días de descanso": se pasa a cada rutina del plan
    const links = {}, pd = n.planDiets;
    if (pd) {
      if (pd.off) links.rest = pd.off;
      if (pd.on) for (const r of db.routines) links[r.id] = pd.on;
    }
    n.dietLinks = links;
    delete n.planDiets;
  }
  return n.dietLinks;
}
function planDietToday() {
  const links = dietLinks();
  if (!Object.keys(links).length) return null;
  const t = todayKey(), planned = plannedRoutine(t);
  const trained = db.workouts.filter(w => dayKeyOf(w.date) === t).pop();
  let key, label;
  if (trained && links[trained.routineId]) { key = trained.routineId; label = `día de ${trained.routineName}`; }
  else if (planned) { key = planned.id; label = `día de ${planned.name}`; }
  else if (planned === null && !trained) { key = 'rest'; label = 'día de descanso'; }
  else return null;
  return dietById(links[key]) ? { id: links[key], label } : null;
}

// En el editor de dieta: "Usar esta dieta los días de: [Descanso] [Pierna] [Brazo]…"
function dietLinksHtml(diet) {
  const links = dietLinks();
  const opts = [['rest', 'Descanso'], ...db.routines.map(r => [r.id, r.name || '(sin nombre)'])];
  const chips = opts.map(([k, name]) => {
    const other = links[k] && links[k] !== diet.id ? dietById(links[k]) : null;
    return `<button class="chip toggle ${links[k] === diet.id ? 'on' : ''}" data-action="diet-link" data-k="${k}">${esc(name)}${other ? `<small> · en ${esc(other.name)}</small>` : ''}</button>`;
  }).join('');
  return `<section class="card stack diet-links">
      <strong>Usar esta dieta los días de</strong>
      <div class="link-chips">${chips}</div>
      <span class="muted small">Cada día la app elige sola la dieta de la rutina que te toca en tu <a href="#/programas">split activo</a> (o la que entrenaste), o la de descanso.${db.plan ? '' : ' Para saber qué días son de descanso, elige un split.'}</span>
    </section>`;
}

function todayNutrition() {
  const log = N().log[todayKey()], auto = planDietToday();
  // Si hoy elegiste una dieta a mano, se respeta solo hoy; si no, la del plan
  const manual = !!(log && log.manual && dietById(log.dietId)) && !(auto && log.dietId === auto.id);
  const diet = (manual && dietById(log.dietId)) || (auto && dietById(auto.id)) || dietById(log && log.dietId) || dietById(N().activeDietId) || N().diets[0] || null;
  // Cada dieta recuerda sus comidas marcadas del día, aunque cambies de una a otra
  const done = !diet || !log ? [] : (log.byDiet && log.byDiet[diet.id]) || (log.dietId === diet.id ? log.done || [] : []);
  const eaten = sumM([
    ...(diet ? diet.meals.filter(m => done.includes(m.id)).map(mealMacros) : []),
    ...todayExtras().map(extraMacros),   // lo que comiste fuera de la dieta
  ]);
  return { diet, done, eaten, goal: diet ? dietMacros(diet) : { ...ZERO }, auto, manual };
}

// Guarda el registro de hoy (y borra los de hace más de 90 días para no acumular)
function setTodayLog(dietId, done) {
  const prev = N().log[todayKey()] || {};
  N().log[todayKey()] = { ...prev, dietId, done, byDiet: { ...(prev.byDiet || {}), [dietId]: done } };   // conserva los extras
  const limit = new Date(Date.now() - 90 * 86400000);
  const min = `${limit.getFullYear()}-${String(limit.getMonth() + 1).padStart(2, '0')}-${String(limit.getDate()).padStart(2, '0')}`;
  for (const k of Object.keys(N().log)) if (k < min) delete N().log[k];
}

// Cuerpo: Peso · % Grasa · Medidas · Fotos (como las pestañas de Nutrición)
const entrenoTabs = active => `<div class="range" role="tablist">${[['rutinas', 'Rutinas'], ['programas', 'Split'], ['historial', 'Historial'], ['progreso', 'Progreso']]
  .map(([k, label]) => `<a class="${k === active ? 'on' : ''}" href="#/${k}" role="tab">${label}</a>`).join('')}</div>`;
const bodyTabs = active => `<div class="range" role="tablist">${[['peso', 'Peso'], ['grasa', '% Grasa'], ['medidas', 'Medidas'], ['fotos', 'Fotos']]
  .map(([k, label]) => `<a class="${k === active ? 'on' : ''}" href="#/${k}" role="tab">${label}</a>`).join('')}</div>`;
const nutriTabs = active => `<div class="range" role="tablist">${[['', 'Hoy'], ['dietas', 'Mis dietas'], ['alimentos', 'Mis alimentos']]
  .map(([k, label]) => `<a class="${k === active ? 'on' : ''}" href="#/nutricion${k ? `/${k}` : ''}" role="tab">${label}</a>`).join('')}</div>`;

function viewNutrition(section) {
  if (section === 'alimentos') return viewFoods();
  if (section === 'dietas') return viewDiets();
  const { diet, done, eaten, goal, auto, manual } = todayNutrition();
  const head = `${header('Nutrición', {})}${nutriTabs('')}`;
  if (!diet) {
    const ct = calorieTarget();
    return `${head}
      <p class="muted" style="margin:4px 0 12px">Arma tu dieta en 3 pasos:</p>
      <div class="stack start-steps">
        <a class="card" href="#/objetivo"><span class="step-n">1</span><div class="grow"><strong>Calcula tus kcal objetivo</strong>
          <span class="muted small">${ct.target ? `Listo: ${fmtKcal(ct.target)} kcal al día` : 'Cuántas kcal debe tener tu dieta'}</span></div><span class="chev">›</span></a>
        <a class="card" href="#/nutricion/alimentos"><span class="step-n">2</span><div class="grow"><strong>Revisa tus alimentos</strong>
          <span class="muted small">Usa los ${BASE_FOODS.length} de la base de Desdel o crea los tuyos con su etiqueta</span></div><span class="chev">›</span></a>
        <a class="card" href="#/nutricion/dietas"><span class="step-n">3</span><div class="grow"><strong>Arma tu dieta</strong>
          <span class="muted small">Comidas con sus alimentos y cantidades</span></div><span class="chev">›</span></a>
      </div>`;
  }
  const chooser = N().diets.length > 1 ? `<div class="steps">${N().diets.map(d => `
      <button class="step ${d.id === diet.id ? 'on' : ''}" data-action="nutri-use" data-id="${d.id}">${esc(d.name)}</button>`).join('')}</div>` : '';
  const meals = diet.meals.map(meal => {
    const m = mealMacros(meal), ok = done.includes(meal.id);
    return `<section class="card meal ${ok ? 'eaten' : ''}">
      <button class="check ${ok ? 'on' : ''}" data-action="nutri-done" data-id="${meal.id}" aria-pressed="${ok}" aria-label="Marcar ${esc(meal.name)}">${ok ? '✓' : ''}</button>
      <div class="grow">
        <div class="meal-head"><strong>${esc(meal.name)}</strong><span>${fmtKcal(m.kcal)} kcal</span></div>
        <div class="muted small">${macroLine(m)}</div>
        <div class="muted small">${meal.items.map(it => { const fd = foodById(it.foodId); return fd ? itemText(fd, it) : '(alimento borrado)'; }).join(' · ') || 'Sin alimentos'}</div>
      </div>
    </section>`;
  }).join('');
  // "Hoy: Día ON · día de entreno" (según tu plan)
  const planNote = auto ? `<p class="muted small plan-diet-note">${manual
      ? `Hoy elegiste <strong>${esc(diet.name)}</strong> a mano · <button class="link" data-action="nutri-auto">volver a la del plan</button>`
      : `Hoy: <strong>${esc(diet.name)}</strong> · ${esc(auto.label)}`}</p>` : '';
  return `${head}${planNote}${chooser}
    <section class="card nutri-sum">
      <div class="water-big"><strong>${fmtKcal(eaten.kcal)}</strong> / ${fmtKcal(goal.kcal)} kcal</div>
      ${bar(eaten.kcal, goal.kcal)}
      <div class="macros">
        <span>Proteína<br><strong>${fmtG(eaten.p)}</strong> / ${fmtG(goal.p)} g</span>
        <span>Carbos<br><strong>${fmtG(eaten.c)}</strong> / ${fmtG(goal.c)} g</span>
        <span>Grasas<br><strong>${fmtG(eaten.f)}</strong> / ${fmtG(goal.f)} g</span>
      </div>
      ${targetLine(goal.kcal)}
    </section>
    <h2>${esc(diet.name)} · toca ✓ cuando comas</h2>
    ${meals || '<p class="empty">Esta dieta no tiene comidas.</p>'}
    ${extrasSection()}`;
}

let foodQuery = '';
function viewFoods() {
  const foods = N().foods.slice().sort((a, b) => a.name.localeCompare(b.name, 'es'));
  const list = foods.map(f => `
    <a class="card" href="#/alimento/${f.id}" data-search="${esc(normText(`${f.name} ${synonymsOf(f.name)}`))}">
      <div class="grow"><strong>${esc(f.name)}</strong>
        <span class="muted small">${fmtKcal(f.kcal)} kcal · P ${fmtG(f.p)} · C ${fmtG(f.c)} · G ${fmtG(f.f)} <span class="per">${perText(f)}${isUnit(f) && f.uw ? ` (≈ ${fmtNum(f.uw)} g)` : f.unitG ? ` · 1 unidad ≈ ${fmtNum(f.unitG)} g` : ''}</span></span>
      </div><span class="chev">›</span>
    </a>`).join('');
  return `${header('Nutrición', {})}${nutriTabs('alimentos')}
    <div class="rt-actions"><a class="btn center" href="#/alimento/nuevo">Nuevo alimento</a>
      <button class="btn scan-wide" data-action="scan">${BARCODE_ICON}Escanear código</button></div>
    <input class="search" type="search" data-bind="food-search" value="${esc(foodQuery)}" placeholder="🔍 Buscar en mis alimentos y en la base…" autocomplete="off" aria-label="Buscar alimento">
    <div class="food-list">${list || '<p class="empty">Todavía no agregas alimentos propios. Al armar tu dieta puedes usar los de la base de Desdel, o crear los tuyos con su etiqueta.</p>'}</div>
    <div class="base-results"></div>
    <p class="muted hint">Desdel incluye ${BASE_FOODS.length} alimentos comunes con valores aproximados por 100 g. Búscalos arriba; si quieres ajustar uno, tócalo y guárdalo como tuyo.</p>`;
}

function filterFoods() {
  const q = normText(foodQuery.trim());
  const words = q.split(/\s+/).filter(Boolean), sing = w => (w.length > 4 ? w.replace(/(es|s)$/, '') : w);
  $app.querySelectorAll('.food-list [data-search]').forEach(a => {
    const parts = a.dataset.search.split(/[^a-z0-9%]+/);
    a.hidden = words.length > 0 && !words.every(w => parts.some(x => x.startsWith(w) || x.startsWith(sing(w))));
  });
  const box = $app.querySelector('.base-results');
  if (!box) return;
  const base = q ? searchFoods(foodQuery, 30).filter(f => f.base) : [];
  box.innerHTML = base.length
    ? `<h2>De la base de Desdel (aprox.)</h2>${base.map(f => `<a class="card" href="#/alimento/nuevo/${encodeURIComponent(f.id)}">
        <div class="grow"><strong>${esc(f.name)}</strong>
          <span class="muted small">${fmtKcal(f.kcal)} kcal · P ${fmtG(f.p)} · C ${fmtG(f.c)} · G ${fmtG(f.f)} <span class="per">por 100 g</span></span></div>
        <span class="chev">›</span></a>`).join('')}`
    : '';
}

function viewFoodForm(id, fromId) {
  const food = id === 'nuevo' ? null : N().foods.find(f => f.id === id);
  if (id !== 'nuevo' && !food) { location.replace('#/nutricion/alimentos'); return ''; }
  const from = !food && fromId ? BASE_BY_ID.get(decodeURIComponent(fromId)) : null;   // copia desde la base
  const src = food || from;
  const asUnitView = !!(food && food.view === 'unit' && food.unitG);   // guardado por 100 g, pero lo escribiste por unidad
  const v = k => (!src ? '' : asUnitView && ['p', 'c', 'f', 'kcal'].includes(k) ? toField(round1((src[k] * src.unitG) / 100)) : toField(src[k]));
  const field = (name, label, unit) => `<label class="field"><span>${label}</span>
      <div class="add-row" style="margin-top:0"><input name="${name}" inputmode="decimal" value="${v(name)}" autocomplete="off"><span class="unit-label">${unit}</span></div></label>`;
  const unit = isUnit(src) || asUnitView;
  return `${header(food ? 'Editar alimento' : 'Nuevo alimento', { back: true })}
    <form class="stack card food-form" data-form="food" data-id="${food ? food.id : ''}" novalidate>
      ${from ? '<p class="muted small" style="margin:0">Copiado de la base de Desdel (valores aproximados). Ajústalo con tu etiqueta y guárdalo.</p>' : ''}
      <label class="field"><span>Nombre</span><input name="name" value="${src ? esc(src.name) : ''}" placeholder="Ej. Carne molida 10% grasa" autocomplete="off"></label>
      <div class="field"><span>Los valores son</span>
        <div class="per-choice">
          <label><input type="radio" name="per" value="100g" ${unit ? '' : 'checked'}> Por 100 g</label>
          <label><input type="radio" name="per" value="unit" ${unit ? 'checked' : ''}> Por unidad</label>
        </div>
      </div>
      <p class="muted small per-hint" style="margin:0">Escribe los macros de <strong class="when-100">100 g</strong><strong class="when-unit">1 unidad</strong> del alimento.</p>
      ${field('p', 'Proteínas', 'g')}
      ${field('c', 'Carbohidratos', 'g')}
      ${field('f', 'Grasas', 'g')}
      ${field('kcal', 'Calorías (si lo dejas vacío se calcula con los macros)', 'kcal')}
      ${(() => {   // sugiere el peso del mismo alimento en la base de Desdel
        const nm = src ? normText(src.name.trim()) : '';
        const b = nm && BASE_FOODS.find(x => x.unitG && (normText(x.name) === nm || nm.startsWith(`${normText(x.name)} `)));
        const w = src ? src.unitG || src.uw : null, show = !!(w || b);
        return `<div class="uw-wrap${show ? '' : ' uw-hide'}">
          <label class="field"><span>Cuánto pesa 1 unidad (opcional)</span>
          <div class="add-row" style="margin-top:0"><input name="uw" inputmode="decimal" value="${w ? toField(w) : ''}" placeholder="${b ? `Ej. ${b.unitG}` : 'Ej. 120'}" autocomplete="off"><span class="unit-label">g</span></div></label>
          <p class="muted small unit-calc when-100-block" style="margin:0">${foodUnitCalc(src ? { p: src.p, c: src.c, f: src.f, kcal: src.kcal, w } : {})}</p>
        </div>`;
      })()}
      <p class="form-msg" hidden></p>
      <button class="btn primary block">Guardar alimento</button>
    </form>
    ${food ? '<button class="btn ghost block danger-text" data-action="food-del" style="margin-top:16px">Eliminar alimento</button>' : ''}`;
}

// "1 unidad (120 g) = 107 kcal · P 1,3 · C 27,4 · G 0,4": los macros de 1 unidad con los de 100 g
function foodUnitCalc({ p, c, f, kcal, w }) {
  if (!(w > 0)) return 'Si le pones peso, también lo puedes anotar en unidades y la app calcula los macros de 1 unidad.';
  if ([p, c, f].some(x => x == null || x < 0)) return `Escribe los macros de 100 g para ver los de 1 unidad (${fmtNum(w)} g).`;
  const k = w / 100, cal = kcal != null ? kcal : p * 4 + c * 4 + f * 9;
  return `1 unidad (${fmtNum(w)} g) = <strong>${fmtKcal(cal * k)} kcal</strong> · P ${fmtNum(round1(p * k))} · C ${fmtNum(round1(c * k))} · G ${fmtNum(round1(f * k))}`;
}
function paintFoodUnitCalc(form) {
  const out = form.querySelector('.unit-calc');
  if (!out) return;
  const v = k => num(form.elements[k].value);
  out.innerHTML = foodUnitCalc({ p: v('p'), c: v('c'), f: v('f'), kcal: v('kcal'), w: v('uw') });
}

// Cambiar entre "Por 100 g" y "Por unidad" con el peso de 1 unidad escrito: los macros se convierten solos
function convertFoodPer(form, toUnit) {
  const w = num(form.elements.uw.value);
  if (!(w > 0)) return;
  const k = toUnit ? w / 100 : 100 / w;
  let any = false;
  for (const name of ['p', 'c', 'f', 'kcal']) {
    const v = num(form.elements[name].value);
    if (v == null) continue;
    form.elements[name].value = toField(round1(v * k));
    any = true;
  }
  if (any) showNote(toUnit ? `Macros convertidos a 1 unidad (${fmtNum(w)} g)` : 'Macros convertidos a 100 g');
}

// Macros de 1 unidad → por 100 g (con 2 decimales, para que al mostrarlos por unidad vuelvan iguales)
const r2 = n => Math.round(n * 100) / 100;
const unitToPer100 = (x, w) => ({ ...x, kcal: r2((x.kcal * 100) / w), p: r2((x.p * 100) / w), c: r2((x.c * 100) / w), f: r2((x.f * 100) / w) });
// Alimentos "Por unidad" a los que les pusiste peso (versión anterior): pasan a por 100 g con peso, sin cambiar lo anotado
function unitWeightFoods() {
  const n = db.nutrition;
  if (!n || !n.foods) return false;
  let changed = false;
  for (const food of n.foods) {
    if (!(isUnit(food) && food.uw > 0)) continue;
    const w = food.uw;
    Object.assign(food, unitToPer100(food, w), { unitG: w, unitLabel: 'unidad', view: 'unit' });
    delete food.per; delete food.uw;
    const items = [...(n.diets || []).flatMap(d => d.meals.flatMap(m => m.items)), ...Object.values(n.log || {}).flatMap(day => (day && day.extras) || [])];
    for (const it of items) if (it.foodId === food.id && it.n == null) { it.n = it.g || 0; delete it.g; }
    changed = true;
  }
  return changed;
}

function saveFood(f) {
  const name = f.elements.name.value.trim();
  const val = k => num(f.elements[k].value);
  const p = val('p'), c = val('c'), fat = val('f');
  if (!name) return formMsg(f, 'Escribe el nombre del alimento.');
  const unit = f.elements.per.value === 'unit';
  if ([p, c, fat].some(x => x == null || x < 0 || x > (unit ? 300 : 100))) {
    return formMsg(f, unit ? 'Escribe proteínas, carbohidratos y grasas en gramos de 1 unidad.' : 'Escribe proteínas, carbohidratos y grasas en gramos por 100 g (entre 0 y 100).');
  }
  let kcal = val('kcal');
  if (kcal == null) kcal = Math.round(p * 4 + c * 4 + fat * 9);       // 4 kcal por g de proteína y carbo, 9 por g de grasa
  if (kcal < 0 || kcal > (unit ? 3000 : 1000)) return formMsg(f, unit ? 'Revisa las calorías de 1 unidad.' : 'Las calorías por 100 g deben estar entre 0 y 1000.');
  let data = { name, kcal: round1(kcal), p: round1(p), c: round1(c), f: round1(fat) };
  let uw = null;
  if (f.elements.uw.value.trim()) {
    uw = val('uw');
    if (!(uw > 0 && uw <= 3000)) return formMsg(f, 'Revisa cuánto pesa 1 unidad (en gramos), o déjalo vacío.');
    uw = round1(uw);
  }
  // Con peso de 1 unidad se guarda por 100 g (aunque lo escribas por unidad): en la dieta se anota en unidades o en gramos
  const asUnit = unit && !uw;
  if (unit && uw) data = { ...unitToPer100(data, uw), view: 'unit' };
  if (asUnit) data.per = 'unit';
  if (uw) Object.assign(data, { unitG: uw, unitLabel: 'unidad' });
  const existing = f.dataset.id && N().foods.find(x => x.id === f.dataset.id);
  if (existing) {
    const changed = isUnit(existing) !== asUnit, oldU = existing.unitG;
    const unit = asUnit;   // desde aquí: cómo quedó guardado
    delete existing.per; delete existing.unitName; delete existing.uw; delete existing.unitG; delete existing.unitLabel; delete existing.view;
    Object.assign(existing, data);
    // Lo que tenías anotado en unidades sigue igual: si ahora es por unidad, son unidades; si le quitaste el peso, pasa a gramos
    const items = [...N().diets.flatMap(d => d.meals.flatMap(m => m.items)), ...Object.values(N().log || {}).flatMap(day => (day && day.extras) || [])];
    for (const it of items) {
      if (it.foodId !== existing.id) continue;
      // De "Por unidad" a "Por 100 g" con peso de 1 unidad: lo anotado sigue en unidades (mismas calorías)
      if (changed && !unit && it.n == null && existing.unitG) { it.n = it.g || 0; delete it.g; continue; }
      if (it.n == null) continue;
      if (unit) { it.g = it.n; delete it.n; }
      else if (!existing.unitG) { it.g = Math.round(it.n * (oldU || 0)); delete it.n; }
    }
    const used = N().diets.some(d => d.meals.some(m => m.items.some(it => it.foodId === existing.id)));
    if (changed && used && (unit || !existing.unitG)) notice(`Cambiaste "${name}" a ${unit ? 'por unidad' : 'por 100 g'}. Revisa las cantidades en tus dietas: ahora se cuentan en ${unit ? 'unidades' : 'gramos'}.`);
  } else {
    N().foods.push({ id: uid(), ...data });
  }
  save();
  goBack();
}

// Promedio diario según tu plan: cada día del ciclo con la dieta que le toca (ej. Día ON ×9 + Día OFF ×5, ÷ 14)
function planDietAverage() {
  const p = db.plan, links = dietLinks();
  if (!p || !Object.keys(links).length) return null;
  const count = new Map();
  let total = 0, missing = 0, sum = { ...ZERO };
  for (const wk of p.days.slice(0, p.weeks)) {
    for (const id of wk.r) {
      total++;
      const routineOk = id && db.routines.some(r => r.id === id);
      const diet = dietById(links[routineOk ? id : 'rest']);
      if (!diet) { missing++; continue; }
      count.set(diet, (count.get(diet) || 0) + 1);
      sum = sumM([sum, dietMacros(diet)]);
    }
  }
  const days = total - missing;
  if (!days) return null;
  return { avg: { kcal: sum.kcal / days, p: sum.p / days, c: sum.c / days, f: sum.f / days }, count, total, missing };
}

function averageCard() {
  const a = planDietAverage();
  if (!a) return '';
  const ct = calorieTarget(), diff = ct.target ? Math.round(a.avg.kcal - ct.target) : null;
  const parts = [...a.count].map(([d, n]) => `${esc(d.name)} ×${n}`).join(' + ');
  return `<section class="card stack avg-card">
      <span class="muted small">Promedio diario según tu plan</span>
      <div class="target-kcal"><strong>${fmtKcal(a.avg.kcal)} kcal</strong> al día</div>
      <span class="muted small">${macroLine(a.avg)}</span>
      <span class="muted small">${parts} en ${plural(a.total / 7, 'semana')} (${a.total} días)${a.missing ? ` · ${plural(a.missing, 'día')} sin dieta asignada (no se cuenta${a.missing === 1 ? '' : 'n'})` : ''}</span>
      ${diff != null ? `<span class="muted small">Kcal objetivo: ${fmtKcal(ct.target)} · ${Math.abs(diff) < 50 ? 'calza' : `${diff > 0 ? '+' : '−'}${fmtKcal(Math.abs(diff))} al día`}</span>` : ''}
    </section>`;
}

// Tarjeta "Tus kcal objetivo: 2.750 kcal" (lleva a la pantalla del cálculo)
function targetBanner() {
  const ct = calorieTarget();
  return `<a class="card target-banner" href="#/objetivo">
      <div class="grow">${ct.target
        ? `<span class="muted small">Tus kcal objetivo</span>
           <div class="target-kcal"><strong>${fmtKcal(ct.target)} kcal</strong> al día</div>
           <span class="muted small">${ct.pace === 0 ? 'Mantener' : `${paceLabel(ct.pace)} al mes`} · Proteína ${Math.round(ct.kg * 1.6)}–${Math.round(ct.kg * 2)} g</span>`
        : `<strong>Calcula tus kcal objetivo</strong>
           <span class="muted small">Para saber cuántas kcal debe tener tu dieta</span>`}</div>
      <span class="chev">›</span>
    </a>`;
}

// Lista de compras: lo de tus dietas por los días a la semana que usas cada una (sin extras)
const shopKey = () => `desdel-compras-${user ? user.uid : ''}`;
function shopState() {
  let st = null;
  try { st = JSON.parse(localStorage.getItem(shopKey()) || 'null'); } catch (e) { /* sin almacenamiento */ }
  if (!st || !st.days) {   // de partida: los días de tu split (si cada rutina tiene su dieta) o la dieta de hoy los 7 días
    const days = {}, a = planDietAverage();
    if (a) for (const [d, n] of a.count) days[d.id] = Math.min(7, Math.round((n / Math.max(1, db.plan.weeks)) * 10) / 10);
    else { const d = todayNutrition().diet || N().diets[0]; if (d) days[d.id] = 7; }
    st = { days, checked: (st && st.checked) || [] };
  }
  return st;
}
const shopSave = st => { try { localStorage.setItem(shopKey(), JSON.stringify(st)); } catch (e) { /* sin almacenamiento */ } };
// Cocido → crudo (aprox.): cuánto pesa cocido 1 g crudo
const RAW_FACTORS = [[/arroz/, 2.6], [/fideo|pasta|tallarin|espagueti/, 2.3], [/quinoa/, 2.7], [/cuscus/, 2.5], [/lenteja/, 2.5], [/garbanzo/, 2.2],
  [/poroto|frijol/, 2.4], [/arveja/, 2.3], [/mote|cebada/, 2.6], [/pollo|pavo|carne|vacuno|lomo|filete|cerdo|chuleta|molida|posta|trutro/, 0.75],
  [/salmon|merluza|reineta|pescado|atun|tilapia|corvina/, 0.8]];
const rawFactor = name => { const n = normText(name); if (!/cocid/.test(n)) return null; const r = RAW_FACTORS.find(([re]) => re.test(n)); return r ? r[1] : null; };
const fmtGrams = g => (g >= 1000 ? `${fmtNum(round1(g / 1000))} kg` : `${fmtNum(Math.round(g / 10) * 10 || Math.round(g))} g`);
function shopList(st) {
  const out = new Map();
  for (const d of N().diets) {
    const n = +st.days[d.id] || 0;
    if (!n) continue;
    for (const meal of d.meals) for (const it of meal.items) {
      const food = foodById(it.foodId);
      if (!food) continue;
      const row = out.get(food.id) || { food, g: 0, u: 0 };
      if (isUnit(food)) row.u += (it.g || 0) * n; else row.g += itemGrams(food, it) * n;
      out.set(food.id, row);
    }
  }
  return [...out.values()].filter(r => r.g > 0 || r.u > 0).sort((a, b) => a.food.name.localeCompare(b.food.name, 'es'));
}
function shopAmount(r) {
  if (r.u) return `${fmtNum(Math.ceil(r.u * 2) / 2)} ${Math.ceil(r.u * 2) / 2 === 1 ? 'unidad' : 'unidades'}`;
  const raw = rawFactor(r.food.name);
  return `${fmtGrams(r.g)}${r.food.unitG ? ` (≈ ${fmtNum(Math.ceil(r.g / r.food.unitG))} u)` : ''}${raw ? ` · ≈ ${fmtGrams(r.g / raw)} en crudo` : ''}`;
}
function viewShopping() {
  const st = shopState(), list = shopList(st), checked = new Set(st.checked);
  const dayRows = N().diets.map(d => { const n = +st.days[d.id] || 0;
    return `<div class="shop-day"><span class="grow">${esc(d.name)}</span>
      <button class="icon small" data-action="shop-days" data-id="${d.id}" data-d="-1" ${n <= 0 ? 'disabled' : ''} aria-label="Un día menos">−</button>
      <strong class="shop-n">${fmtNum(n)}</strong>
      <button class="icon small" data-action="shop-days" data-id="${d.id}" data-d="1" ${n >= 7 ? 'disabled' : ''} aria-label="Un día más">+</button></div>`; }).join('');
  const sorted = [...list.filter(r => !checked.has(r.food.id)), ...list.filter(r => checked.has(r.food.id))];
  const rows = sorted.map(r => { const on = checked.has(r.food.id);
    return `<button type="button" class="shop-item${on ? ' on' : ''}" data-action="shop-check" data-id="${r.food.id}" aria-pressed="${on}">
      <span class="shop-box" aria-hidden="true">${on ? '✓' : ''}</span><span class="grow"><strong>${esc(r.food.name)}</strong><span class="muted small">${shopAmount(r)}</span></span></button>`; }).join('');
  const total = N().diets.reduce((a, d) => a + (+st.days[d.id] || 0), 0);
  return `${header('Lista de compras', { back: true, sub: 'Para 1 semana con tus dietas' })}
    ${N().diets.length ? `<section class="card stack">
      <strong>¿Cuántos días a la semana usas cada dieta?</strong>
      ${dayRows}
      ${total > 7 ? `<span class="muted small">Suman ${fmtNum(total)} días: revisa que no pase de 7.</span>` : ''}
    </section>` : '<p class="empty">Todavía no tienes dietas.</p>'}
    ${list.length ? `<h2>Para comprar${checked.size ? ` · ${checked.size} de ${list.length} listos` : ''}</h2>
      <div class="shop-list">${rows}</div>
      <p class="muted small">Toca un alimento para marcarlo cuando lo eches al carro. Lo cocido (arroz, fideos, carnes…) muestra también cuánto es en crudo, aproximado. No incluye los extras.</p>
      <button class="btn primary block" data-action="shop-share">Compartir lista</button>
      ${checked.size ? '<button class="btn ghost block" data-action="shop-clear">Desmarcar todo</button>' : ''}`
      : N().diets.length ? '<p class="empty">Pon cuántos días usas tus dietas para ver qué comprar.</p>' : ''}`;
}

function viewDiets() {
  const active = todayNutrition().diet;
  const list = N().diets.map(d => {
    const m = dietMacros(d);
    return `<a class="card" href="#/dieta/${d.id}">
      <div class="grow"><strong>${esc(d.name)}${active && active.id === d.id ? ' <span class="badge on">Hoy</span>' : ''}</strong>
        <span class="muted small">${plural(d.meals.length, 'comida')} · ${fmtKcal(m.kcal)} kcal · ${macroLine(m)}</span></div>
      <span class="chev">›</span>
    </a>`;
  }).join('');
  return `${header('Nutrición', {})}${nutriTabs('dietas')}
    <div class="rt-actions"><button class="btn" data-action="diet-new">Crear dieta</button>
      ${N().diets.some(d => d.meals.some(m => m.items.length)) ? '<a class="btn center" href="#/compras">Lista de compras</a>' : ''}</div>
    ${targetBanner()}
    ${averageCard()}
    ${list || `<p class="empty">${N().foods.length ? 'Crea tu primera dieta.' : 'Todavía no tienes dietas. Toca "Crear dieta" para armar la primera.'}</p>`}
    ${importForm('Importar dieta con código', 'dieta')}`;
}

// Intercambio: cambiar un alimento de la dieta por otro con la misma cantidad de su macro principal
// (arroz → papas con los mismos carbohidratos; pollo → atún con la misma proteína)
let itemSwap = null;   // { m, i, q, foodId, by }
const SWAP_BY = { p: 'Proteína', c: 'Carbohidratos', f: 'Grasas', kcal: 'Calorías' };
const mainMacro = m => { const e = { p: m.p * 4, c: m.c * 4, f: m.f * 9 }; return Object.keys(e).reduce((a, b) => (e[b] > e[a] ? b : a)); };
const amountText = (food, it) => {
  const n = isUnit(food) ? it.g : byPortion(food, it) ? it.n : null;
  return n != null ? `${fmtNum(n)} ${n === 1 ? 'unidad' : 'unidades'}` : `${fmtNum(it.g || 0)} g`;
};
// El ítem nuevo con la cantidad que iguala `by` (null si el alimento nuevo no tiene de ese macro)
function swappedItem(it, food, by) {
  const target = itemMacros(it)[by], per = isUnit(food) ? food[by] : food[by] / 100;
  if (!(target > 0) || !(per > 0)) return null;
  const q = target / per, old = foodById(it.foodId), half = x => Math.max(0.5, Math.round(x * 2) / 2);
  if (isUnit(food)) return { foodId: food.id, g: half(q) };
  if (food.unitG && old && (byPortion(old, it) || isUnit(old))) return { foodId: food.id, n: half(q / food.unitG) };
  const step = q < 30 ? 1 : 5;
  return { foodId: food.id, g: Math.max(step, Math.round(q / step) * step) };
}
const swapResults = (q, skip) => {
  if (!q.trim()) return '<p class="muted small" style="margin:0">Escribe el alimento por el que lo quieres cambiar.</p>';
  const res = searchFoods(q).filter(f => f.id !== skip);
  return res.map(f => foodResultBtn(f, 'swap-pick')).join('') || '<p class="muted small" style="margin:0">No hay coincidencias.</p>';
};
function swapPanelHtml(it) {
  const old = foodById(it.foodId), sw = itemSwap;
  const food = sw.foodId && foodById(sw.foodId);
  let body = swapResults(sw.q || '', it.foodId);
  if (food) {
    const now = itemMacros(it), nu = swappedItem(it, food, sw.by);
    const line = m => `${fmtKcal(m.kcal)} kcal · P ${fmtNum(Math.round(m.p))} · C ${fmtNum(Math.round(m.c))} · G ${fmtNum(Math.round(m.f))}`;
    body = `<div class="swap-by" role="group" aria-label="Igualar">${['p', 'c', 'f', 'kcal'].map(k => `<button type="button" class="chip toggle ${sw.by === k ? 'on' : ''}" data-action="swap-by" data-k="${k}">${k === 'c' ? 'Carbos' : SWAP_BY[k]}</button>`).join('')}</div>
      ${nu ? `<div class="swap-res">
          <div><span class="muted small">Ahora</span><strong>${esc(old.name)} · ${amountText(old, it)}</strong><span class="muted small">${line(now)}</span></div>
          <div><span class="muted small">Queda</span><strong>${esc(food.name)} · ${amountText(food, nu)}</strong><span class="muted small">${line(itemMacros(nu))}</span></div>
        </div>`
        : `<p class="muted small" style="margin:0">${esc(food.name)} no tiene ${SWAP_BY[sw.by].toLowerCase()}. Elige otro macro para igualar.</p>`}
      <button type="button" class="link small" data-action="swap-again" style="justify-self:start">Elegir otro alimento</button>`;
  }
  return `<div class="swap-panel">
      <span class="muted small">Cambiar <strong>${esc(old ? old.name : 'alimento')}</strong> por otro con la misma cantidad de ${food ? SWAP_BY[sw.by].toLowerCase() : 'su macro principal'}</span>
      ${food ? '' : `<input data-bind="iswap-q" value="${esc(sw.q || '')}" placeholder="🔍 ¿Por cuál alimento?" autocomplete="off" aria-label="Buscar alimento para el cambio">`}
      <div class="swap-body">${body}</div>
      <div class="swap-btns"><button type="button" class="btn" data-action="swap-cancel">Cancelar</button>${food && swappedItem(it, food, sw.by) ? '<button type="button" class="btn primary" data-action="swap-ok">Cambiar</button>' : ''}</div>
    </div>`;
}

function viewDietEditor(id) {
  const diet = dietById(id);
  if (!diet) { location.replace('#/nutricion/dietas'); return ''; }
  const total = dietMacros(diet);
  const meals = diet.meals.map((meal, mi) => {
    const m = mealMacros(meal);
    const items = meal.items.map((it, ii) => {
      const food = foodById(it.foodId), im = itemMacros(it);
      const open = itemSwap && itemSwap.m === mi && itemSwap.i === ii;
      return `<div class="item-row${open ? ' swapping' : ''}">
        <span class="grow">${food ? `<button type="button" class="item-name" data-action="item-swap" data-m="${mi}" data-i="${ii}" aria-label="Cambiar ${esc(food.name)} por otro alimento">${esc(food.name)} <span class="swap-ic" aria-hidden="true">⇄</span></button>` : '(alimento borrado)'}
          <span class="item-macros muted" data-item-macros="${mi}-${ii}">${itemMacroText(im)}</span></span>
        <input class="grams" inputmode="decimal" data-bind="item-g" data-m="${mi}" data-i="${ii}" value="${toField(food && byPortion(food, it) ? it.n : it.g)}" aria-label="${food && (isUnit(food) || byPortion(food, it)) ? 'Cantidad' : 'Gramos'}">
        ${food && food.unitG
          ? `<button type="button" class="chip mode-chip" data-action="item-mode" data-m="${mi}" data-i="${ii}" title="${portionHint(food)}" aria-label="Cambiar entre gramos y unidades">${byPortion(food, it) ? 'u' : 'g'}</button>`
          : `<span class="unit-label">${isUnit(food) ? 'u' : 'g'}</span>`}
        <button class="icon small danger" data-action="item-del" data-m="${mi}" data-i="${ii}" aria-label="Quitar">${TRASH_ICON}</button>
      </div>${open ? swapPanelHtml(it) : ''}`;
    }).join('');
    return `<section class="card meal-edit">
      <div class="meal-title">
        <input class="grow" data-bind="meal-name" data-m="${mi}" value="${esc(meal.name)}" aria-label="Nombre de la comida">
        ${diet.meals.length > 1 ? `<button class="icon small" data-action="meal-move" data-m="${mi}" data-d="-1" aria-label="Subir comida" title="Subir"${mi === 0 ? ' disabled' : ''}>↑</button>
        <button class="icon small" data-action="meal-move" data-m="${mi}" data-d="1" aria-label="Bajar comida" title="Bajar"${mi === diet.meals.length - 1 ? ' disabled' : ''}>↓</button>` : ''}
        <button class="icon small" data-action="meal-dup" data-m="${mi}" aria-label="Duplicar comida" title="Duplicar comida">⧉</button>
        <button class="icon small danger" data-action="meal-del" data-m="${mi}" aria-label="Eliminar comida">${TRASH_ICON}</button>
      </div>
      ${items || '<p class="muted small" style="margin:6px 0">Agrega alimentos a esta comida.</p>'}
      <form class="add-item" data-form="add-item" data-m="${mi}" novalidate>
        <div class="add-row" style="margin-top:0">
          <button type="button" class="icon scan-btn" data-action="scan" aria-label="Escanear código de barras">${BARCODE_ICON}</button>
          <input name="q" data-bind="food-q" data-m="${mi}" placeholder="🔍 Buscar alimento…" autocomplete="off" aria-label="Buscar alimento">
          <input name="g" inputmode="decimal" placeholder="g" class="grams" aria-label="Gramos">
          <button type="button" class="chip mode-chip" data-action="add-mode" hidden aria-label="Cambiar entre gramos y unidades">u</button>
          <button class="btn">+</button>
        </div>
        <div class="food-results" data-results="${mi}"></div>
      </form>
      <div class="meal-total" data-meal-total="${mi}"><strong>${fmtKcal(m.kcal)} kcal</strong> · ${macroLine(m)}</div>
    </section>`;
  }).join('');
  return `${header('Editar dieta', { back: true })}
    <label class="field"><span>Nombre de la dieta</span><input data-bind="diet-name" value="${esc(diet.name)}" autocomplete="off"></label>
    ${dietLinksHtml(diet)}
    <section class="card nutri-sum" style="margin-top:12px">
      <div class="muted small">Total de la dieta</div>
      <div data-diet-total><strong class="big">${fmtKcal(total.kcal)} kcal</strong><div class="muted small">${macroLine(total)}</div></div>
      <div data-diet-target>${dietTargetHtml(total.kcal)}</div>
    </section>
    ${meals}
    <button class="btn block" data-action="meal-add">+ Agregar comida ${diet.meals.length + 1}</button>
    <p class="muted hint">¿Falta un alimento? <a href="#/alimento/nuevo">Créalo aquí</a> y vuelve. Para cambiar uno por otro equivalente, toca su nombre (⇄).</p>
    <button class="btn primary block" data-action="diet-done" style="margin-top:20px">Terminar dieta</button>
    <button class="btn block" data-action="share-diet">Compartir dieta</button>
    <button class="btn block" data-action="diet-dup">Duplicar dieta</button>
    <button class="btn ghost block danger-text" data-action="diet-del">Eliminar dieta</button>`;
}


// Ajusta el formulario de agregar según el modo (gramos o unidades) del alimento elegido
function setAddMode(form, food) {
  const units = isUnit(food) || (food.unitG && form.dataset.mode === 'u');
  const chip = form.querySelector('[data-action="add-mode"]');
  chip.textContent = form.dataset.mode === 'u' ? 'u' : 'g';
  chip.title = portionHint(food);
  form.elements.g.placeholder = units ? 'cant.' : 'g';
  form.elements.g.setAttribute('aria-label', units ? 'Cantidad' : 'Gramos');
}

// Actualiza los totales mientras cambias gramos (sin redibujar, para no cerrar el teclado)
// Barra "2.180 / 2.750 kcal del objetivo · faltan 570" en el editor de dietas
function dietTargetHtml(kcal) {
  const ct = calorieTarget();
  if (!ct.target) return '<a class="target-line" href="#/objetivo">Calcula tus kcal objetivo para saber cuántas debe tener esta dieta ›</a>';
  const diff = Math.round(ct.target - kcal);
  const status = Math.abs(diff) < 50 ? 'calza con tu objetivo' : diff > 0 ? `faltan ${fmtKcal(diff)}` : `te pasas por ${fmtKcal(-diff)}`;
  return `<div class="diet-target">
      <div class="goal-top"><span class="muted small"><strong>${fmtKcal(kcal)}</strong> / ${fmtKcal(ct.target)} kcal del objetivo</span>
        <span class="muted small">${status}</span></div>
      ${bar(kcal, ct.target)}
      <a class="muted small" href="#/objetivo">Ver cómo se calcula ›</a>
    </div>`;
}

function paintDietTotals(diet) {
  diet.meals.forEach((meal, mi) => {
    meal.items.forEach((it, ii) => {
      const mac = $app.querySelector(`[data-item-macros="${mi}-${ii}"]`);
      if (mac) mac.textContent = itemMacroText(itemMacros(it));
    });
    const m = mealMacros(meal), el = $app.querySelector(`[data-meal-total="${mi}"]`);
    if (el) el.innerHTML = `<strong>${fmtKcal(m.kcal)} kcal</strong> · ${macroLine(m)}`;
  });
  const t = dietMacros(diet), el = $app.querySelector('[data-diet-total]');
  if (el) el.innerHTML = `<strong class="big">${fmtKcal(t.kcal)} kcal</strong><div class="muted small">${macroLine(t)}</div>`;
  const tg = $app.querySelector('[data-diet-target]');
  if (tg) tg.innerHTML = dietTargetHtml(t.kcal);
}


function nutritionCard() {
  // Mirando a un atleta: solo el acceso (si cumplió la dieta se ve en su semana)
  if (viewing) return `<a class="card hub" href="#/nutricion"><div class="hub-top"><span class="hub-icon">🍽️</span><strong>Nutrición</strong><span class="chev">›</span></div></a>`;
  const t = todayNutrition();
  return `<a class="card hub" href="#/nutricion">
    <div class="hub-top"><span class="hub-icon">🍽️</span><strong>Nutrición</strong></div>
    ${t.diet
      ? `<div class="hub-value"><strong>${fmtKcal(t.eaten.kcal)} / ${fmtKcal(t.goal.kcal)}</strong> kcal</div>${bar(t.eaten.kcal, t.goal.kcal)}`
      : '<span class="muted">Crea tus alimentos y tu dieta</span>'}
  </a>`;
}

// ---------- Kcal objetivo (referencia) ----------
// Metabolismo basal: Katch-McArdle si tienes % de grasa (usa tu masa magra); si no, Mifflin-St Jeor (peso, estatura, edad, sexo).
// Gasto del día = basal × actividad. Objetivo = gasto ± 7.700 kcal por kg al ritmo que elijas.
const ACTIVITY = [
  ['sed', 'Sedentario', 'Poco o nada de ejercicio', 1.2],
  ['lig', 'Ligero', 'Ejercicio 1 a 3 días por semana', 1.375],
  ['mod', 'Moderado', 'Ejercicio 3 a 5 días por semana', 1.55],
  ['alt', 'Alto', 'Ejercicio 6 a 7 días por semana', 1.725],
  ['muy', 'Muy alto', 'Entrenas fuerte a diario o tu trabajo es físico', 1.9],
];
// Ritmo en kg al mes (1 kg al mes ≈ 7.700 ÷ 30,4 ≈ 253 kcal al día)
const KCAL_PER_KG = 7700, DAYS_PER_MONTH = 30.4;   // 1 kg al mes ≈ 7.700 ÷ 30,4 ≈ 253 kcal al día
const paceLabel = v => (v === 0 ? 'Mantener' : `${v < 0 ? 'Bajar' : 'Subir'} ${fmtNum(Math.abs(v))} kg`);
// Ritmo en kg al mes (negativo = bajar). Antes era por semana: se pasa a kg al mes
const paceMonth = b => b.paceMonth ?? (b.pace != null ? round1((b.pace * DAYS_PER_MONTH) / 7) : 0);
// Cuánto (sin signo): el del ritmo actual, o el último que escribiste si ahora estás en Mantener
const paceAmount = b => Math.abs(paceMonth(b)) || b.paceAmt || 0.5;
const round10 = n => Math.round(n / 10) * 10;
const fmt1 = n => fmtNum(round1(n));
const activityOf = b => ACTIVITY.find(x => x[0] === b.activity) || ACTIVITY[2];

function calorieTarget() {
  const b = db.body, last = db.bodyweight[db.bodyweight.length - 1];
  const bf = currentBf();
  const age = b.birthYear ? new Date().getFullYear() - b.birthYear : null;
  if (!last || (bf == null && (!b.heightCm || !b.sex || !age))) {
    const missing = [];
    if (!last) missing.push(['tu peso', '#/peso']);
    if (bf == null) {
      if (!b.heightCm) missing.push(['tu estatura', '#/cuenta/datos']);
      if (!b.sex) missing.push(['tu sexo', '#/cuenta/datos']);
      if (!age) missing.push(['tu año de nacimiento', '#/cuenta/datos']);
    }
    return { missing };
  }
  // steps: líneas del desglose [nombre, fórmula usada, cuenta, resultado]
  const kg = last.kg, steps = [];
  let bmr;
  if (bf != null) {
    const lean = kg * (1 - bf / 100);
    bmr = 370 + 21.6 * lean;
    steps.push(['Metabolismo basal', '(Fórmula Katch-McArdle)', `370 + 21,6 × ${fmt1(lean)} kg de masa magra`, `${fmtKcal(bmr)} kcal`]);
  } else {
    bmr = 10 * kg + 6.25 * b.heightCm - 5 * age + (b.sex === 'h' ? 5 : -161);
    steps.push(['Metabolismo basal', '(Fórmula Mifflin-St Jeor)',
      `10 × ${fmt1(kg)} kg + 6,25 × ${b.heightCm} cm − 5 × ${age} años ${b.sex === 'h' ? '+ 5' : '− 161'}`, `${fmtKcal(bmr)} kcal`]);
  }
  const act = activityOf(b), tdee = bmr * act[3];
  steps.push([`Actividad (${act[1]})`, '', `${fmtKcal(bmr)} × ${fmtNum(act[3])}`, `${fmtKcal(tdee)} kcal`]);
  const pm = paceMonth(b), adj = (pm * KCAL_PER_KG) / DAYS_PER_MONTH;
  if (pm) steps.push(['Ritmo', '', `${pm > 0 ? '+' : '−'}${fmtNum(Math.abs(pm))} kg al mes × 7.700 ÷ 30,4`, `${adj > 0 ? '+' : '−'}${fmtKcal(Math.abs(adj))} kcal`]);
  const target = round10(tdee + adj);
  return { bmr: round10(bmr), tdee: round10(tdee), target, pace: pm, kg, katch: bf != null, low: target < bmr, steps };
}

// "Objetivo calculado: 2.250 kcal · tu dieta +150"
function targetLine(dietKcal) {
  const ct = calorieTarget();
  if (!ct.target) return '<a class="target-line" href="#/objetivo">Calcula tus kcal objetivo ›</a>';
  const diff = Math.round(dietKcal - ct.target);
  const cmp = Math.abs(diff) < 50 ? 'Tu dieta calza con tu objetivo calculado'
    : `Tu dieta tiene ${fmtKcal(Math.abs(diff))} kcal ${diff > 0 ? 'más' : 'menos'} que tu objetivo calculado`;
  return `<a class="target-line" href="#/objetivo">${cmp} ›</a>`;
}

function viewTarget() {
  const ct = calorieTarget(), b = db.body, pm = paceMonth(b), act = activityOf(b);
  const dir = pm < 0 ? 'Bajar' : pm > 0 ? 'Subir' : 'Mantener';
  const result = ct.missing
    ? `<p class="muted card">Para calcularlo falta ${ct.missing.map(([t, href]) => `<a href="${href}">${t}</a>`).join(', ').replace(/, ([^,]*)$/, ' y $1')}.
        <br><span class="small">Si anotas tu % de grasa en <a href="#/grasa">Cuerpo → % Grasa</a>, basta con tu peso.</span></p>`
    : `<section class="card stack target-card">
        <div class="water-big"><strong>${fmtKcal(ct.target)}</strong> kcal al día</div>
        <span class="muted">${ct.pace === 0 ? 'Para mantener tu peso' : `Para ${paceLabel(ct.pace).toLowerCase()} al mes`}</span>
        ${ct.low ? '<p class="goal-hint" style="color:var(--danger)">Ojo: queda bajo tu metabolismo basal. Mejor elige un ritmo más lento.</p>' : ''}
        <div class="prog-row"><span class="muted">Proteína sugerida</span><span>${Math.round(ct.kg * 1.6)}–${Math.round(ct.kg * 2)} g al día</span></div>
      </section>
      <h2>Cómo se calcula</h2>
      <section class="card breakdown">
        ${ct.steps.map(([name, sub, formula, value]) => `<div class="bd-row">
          <div><strong>${name}</strong>${sub ? `<div class="muted small">${sub}</div>` : ''}${formula ? `<div class="muted small">${formula}</div>` : ''}</div>
          <span class="bd-val">${value}</span>
        </div>`).join('')}
        <div class="bd-row bd-total"><strong>Objetivo</strong><span class="bd-val">${fmtKcal(ct.target)} kcal</span></div>
      </section>`;

  return `${header('Kcal objetivo', { back: true, sub: 'Referencia para armar tu dieta' })}
    ${result}
    <h2>¿Qué quieres?</h2>
    <section class="card stack">
      <div class="pace-sentence">
        <button class="btn pace-dir" data-action="pace-dir" aria-label="Cambiar entre Bajar, Mantener y Subir">${dir}</button>
        ${pm ? `<input data-bind="pace-amt" inputmode="decimal" value="${toField(Math.abs(pm))}" autocomplete="off" aria-label="Cuántos kg al mes">
        <span>kg al mes</span>` : ''}
      </div>
      <span class="muted small">Toca la palabra para cambiar entre Bajar, Mantener y Subir.</span>
    </section>
    <h2>Nivel de actividad</h2>
    <div class="stack">${ACTIVITY.map(([k, name, desc]) => `<button class="card choice ${k === act[0] ? 'on' : ''}" data-action="set-activity" data-v="${k}">
      <strong>${name}</strong><span class="muted small">${desc}</span></button>`).join('')}</div>
    <p class="muted hint">Cada kg equivale a unas 7.700 kcal. Es una estimación: ajústala según cómo cambie tu peso.</p>`;
}

// Bajar → Mantener → Subir → Bajar (el cuánto se recuerda al pasar por Mantener)
function nextPaceDir() {
  const b = db.body, pm = paceMonth(b), amt = paceAmount(b);
  b.paceAmt = amt;
  b.paceMonth = pm < 0 ? 0 : pm === 0 ? amt : -amt;
  delete b.pace;
}
// Escribir cuánto: se guarda si es válido (hasta 6 kg al mes para bajar y 4 para subir)
function setPaceAmount(el) {
  const v = num(el.value), b = db.body, pm = paceMonth(b);
  if (v == null || v <= 0 || v > (pm < 0 ? 6 : 4)) return;
  b.paceAmt = round1(v);
  b.paceMonth = pm < 0 ? -round1(v) : round1(v);
  delete b.pace;
}

// ---------- Extras fuera de la dieta ----------
// Se guardan en el registro del día: { id, foodId, g | n } (alimento) o { id, name, kcal, p, c, f } (a mano)
let extraMode = null;   // null | 'food' | 'manual'
const todayExtras = () => (N().log[todayKey()] || {}).extras || [];
function extraMacros(x) {
  return x.foodId ? itemMacros(x) : { kcal: x.kcal || 0, p: x.p || 0, c: x.c || 0, f: x.f || 0 };
}
function extraText(x) {
  if (!x.foodId) return esc(x.name);
  const fd = foodById(x.foodId);
  return fd ? itemText(fd, x) : '(alimento borrado)';
}
function addExtra(item) {
  const day = (N().log[todayKey()] ||= { dietId: null, done: [] });
  (day.extras ||= []).push({ id: uid(), ...item });
  extraMode = null;
  save();
  render();
}

function extrasSection() {
  const list = todayExtras().map(x => {
    const m = extraMacros(x);
    return `<div class="prog-row">
      <span class="grow">${extraText(x)}</span>
      <span class="bw-right">${fmtKcal(m.kcal)} kcal
        <button class="icon small danger" data-action="extra-del" data-id="${x.id}" aria-label="Quitar extra">${TRASH_ICON}</button></span>
    </div>`;
  }).join('');
  const form = extraMode === 'food'
    ? `<form class="add-item" data-form="extra-food" novalidate>
        <div class="add-row" style="margin-top:0">
          <button type="button" class="icon scan-btn" data-action="scan" aria-label="Escanear código de barras">${BARCODE_ICON}</button>
          <input name="q" data-bind="food-q" placeholder="🔍 Buscar alimento…" autocomplete="off" aria-label="Buscar alimento">
          <input name="g" inputmode="decimal" placeholder="g" class="grams" aria-label="Gramos">
          <button type="button" class="chip mode-chip" data-action="add-mode" hidden aria-label="Cambiar entre gramos y unidades">u</button>
          <button class="btn">+</button>
        </div>
        <div class="food-results"></div>
      </form>`
    : extraMode === 'manual'
      ? `<form class="stack" data-form="extra-manual" novalidate>
          <input name="name" placeholder="¿Qué comiste? (ej. Completo)" autocomplete="off" aria-label="Qué comiste">
          <div class="extra-macros">
            <label class="field"><span>Calorías</span><input name="kcal" inputmode="numeric" placeholder="kcal" autocomplete="off"></label>
            <label class="field"><span>Prot.</span><input name="p" inputmode="decimal" placeholder="g" autocomplete="off"></label>
            <label class="field"><span>Carbos</span><input name="c" inputmode="decimal" placeholder="g" autocomplete="off"></label>
            <label class="field"><span>Grasas</span><input name="f" inputmode="decimal" placeholder="g" autocomplete="off"></label>
          </div>
          <p class="muted small" style="margin:0">Solo el nombre y las calorías son obligatorios.</p>
          <p class="form-msg" hidden></p>
          <button class="btn primary block">Agregar</button>
        </form>`
      : '';
  return `<h2>Extras de hoy</h2>
    <section class="card stack">
      ${list || '<p class="muted small" style="margin:0">Lo que comas fuera de tu dieta se suma al día.</p>'}
      <div class="ex-actions extra-modes">
        <button class="btn ph-open" data-action="photo-open">${CAM_ICON}Foto del plato</button>
        <button class="btn ${extraMode === 'food' ? 'primary' : ''}" data-action="extra-mode" data-v="food">Buscar alimento</button>
        <button class="btn ${extraMode === 'manual' ? 'primary' : ''}" data-action="extra-mode" data-v="manual">Anotar a mano</button>
      </div>
      ${form}
    </section>`;
}

// ---------- Foto del plato (Gemini, en el servidor: Servidor/functions/foto.js) ----------
// Sacas o eliges una foto; el servidor dice qué alimentos hay y cuántos gramos, eligiendo de tus alimentos y de la
// base (así se usan los valores de Desdel; si no hay uno parecido, trae su estimación por 100 g). Lo revisas y se
// suma a tus extras de hoy. Máximo 10 fotos por persona al día (lo cuenta el servidor).
const CAM_ICON = '<svg class="cam-ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8.5h3l1.6-2.5h6.8L17 8.5h3a1 1 0 0 1 1 1V18a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9.5a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.5" r="3.6"/></svg>';
const $photo = document.createElement('div');
$photo.hidden = true;
document.body.appendChild($photo);
let photoCtx = null, photoPushed = false;   // { url, state: 'busy' | 'done' | 'error', msg, rows, plato, left }
// Alimentos que puede elegir Gemini: los tuyos y los de la base, por 100 g (los "por unidad" no sirven con gramos)
function photoFoods() {
  const mine = N().foods.filter(f => !isUnit(f)), myNames = new Set(mine.map(f => normText(f.name)));
  return [...mine, ...BASE_FOODS.filter(f => !isUnit(f) && !myNames.has(normText(f.name)))];
}
// La foto achicada (lado mayor 1024 px, JPEG): sube rápido y alcanza para reconocer el plato
function shrinkPhoto(file, max = 1024) {
  return new Promise((ok, fail) => {
    const url = URL.createObjectURL(file), img = new Image();
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight)), c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      ok(c.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = () => { URL.revokeObjectURL(url); fail(new Error('foto')); };
    img.src = url;
  });
}
// Abre la cámara o la galería (en el teléfono se elige)
function pickPhoto() {
  let inp = document.getElementById('photo-input');
  if (!inp) {
    inp = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*', id: 'photo-input', hidden: true });
    inp.addEventListener('change', () => { const file = inp.files && inp.files[0]; inp.value = ''; if (file) startPhoto(file); });
    document.body.appendChild(inp);
  }
  inp.click();
}
const photoRowM = r => (r.foodId ? itemMacros({ foodId: r.foodId, g: r.g })
  : { kcal: r.per.kcal * r.g / 100, p: r.per.p * r.g / 100, c: r.per.c * r.g / 100, f: r.per.f * r.g / 100 });
async function startPhoto(file) {
  if (!navigator.onLine) return notice('Necesitas internet para analizar la foto.');
  let url;
  try { url = await shrinkPhoto(file); } catch (e) { return notice('No se pudo abrir esa foto. Prueba con otra.'); }
  analyzePhoto(url);
}
// Cámara dentro de Desdel (como el escáner de código de barras): en algunos Android el selector de archivos
// solo ofrece la galería. Abajo queda "Elegir de la galería"
function stopPhotoCam(ctx) {
  if (ctx && ctx.stream) { ctx.stream.getTracks().forEach(t => t.stop()); ctx.stream = null; }
}
async function openPhotoCam() {
  stopPhotoCam(photoCtx);
  const ctx = photoCtx = { state: 'cam', camMsg: 'Abriendo la cámara…' };
  openPhoto();
  const noCam = t => { if (photoCtx === ctx) { ctx.camMsg = t; ctx.noCam = true; drawPhoto(); } };
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return noCam('Aquí no se puede usar la cámara. Elige una foto de la galería.');
  try {
    ctx.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1440 } }, audio: false });
  } catch (e) { return noCam('No se pudo abrir la cámara (revisa el permiso). Puedes elegir una foto de la galería.'); }
  if (photoCtx !== ctx) return stopPhotoCam(ctx);
  ctx.camMsg = 'Que se vea el plato completo, desde arriba o un poco inclinado.';
  drawPhoto();
}
function shootPhoto() {
  const ctx = photoCtx, video = $photo.querySelector('video');
  if (!ctx || !video || !video.videoWidth) return;
  const k = Math.min(1, 1024 / Math.max(video.videoWidth, video.videoHeight)), c = document.createElement('canvas');
  c.width = Math.round(video.videoWidth * k); c.height = Math.round(video.videoHeight * k);
  c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
  if (navigator.vibrate) navigator.vibrate(40);
  stopPhotoCam(ctx);
  if (!navigator.onLine) { closePhoto(); return notice('Necesitas internet para analizar la foto.'); }
  analyzePhoto(c.toDataURL('image/jpeg', 0.82));
}
async function analyzePhoto(url) {
  stopPhotoCam(photoCtx);
  const ctx = photoCtx = { url, state: 'busy' }, foods = photoFoods();
  openPhoto();
  try {
    const res = await cloud.foodPhoto({ image: { mime: 'image/jpeg', data: url.split(',')[1] }, names: foods.map(f => f.name) });
    if (photoCtx !== ctx) return;
    const byName = new Map(foods.map(f => [normText(f.name), f]));
    Object.assign(ctx, { left: res.left, plato: res.plato || '' });
    if (!res.food) Object.assign(ctx, { state: 'error', msg: 'No encontré comida en la foto. Prueba con otra donde se vea bien el plato.' });
    else {
      ctx.state = 'done';
      ctx.rows = res.items.map(it => {
        const fd = it.base && byName.get(normText(it.base));
        return fd ? { foodId: fd.id, name: fd.name, seen: it.nombre, g: it.g } : { name: it.nombre, g: it.g, per: { kcal: it.kcal, p: it.p, c: it.c, f: it.f } };
      });
    }
  } catch (e) {
    if (photoCtx !== ctx) return;
    const code = String((e && e.code) || '').replace('functions/', ''), m = String((e && e.message) || '');
    ctx.state = 'error';
    ctx.stop = code === 'resource-exhausted' || m === 'cupo';   // no se puede sacar otra hoy
    ctx.msg = code === 'resource-exhausted' ? 'Ya usaste todas tus fotos de hoy. Mañana puedes sacar más.'
      : m === 'cupo' ? 'Se acabaron las fotos de hoy en Desdel (es gratis y tiene un límite diario). Prueba mañana o busca los alimentos.'
      : !navigator.onLine ? 'Se cortó el internet. Revisa tu conexión e intenta de nuevo.'
      : 'No se pudo analizar la foto. Intenta de nuevo en un rato.';
  }
  drawPhoto();
}
function photoHtml() {
  const c = photoCtx;
  const head = '<div class="guide-head"><h2>Foto del plato</h2><button class="icon small" data-photo="close" aria-label="Cerrar">✕</button></div>';
  if (c.state === 'cam') return `${head}${c.noCam ? '' : '<div class="ph-cam"><video playsinline muted autoplay></video></div>'}
    <p class="muted small ph-center">${esc(c.camMsg)}</p>
    ${c.noCam ? '' : `<button class="btn primary block ph-shoot" data-photo="shoot"${c.stream ? '' : ' disabled'}>${CAM_ICON}Sacar foto</button>`}
    <button class="btn ${c.noCam ? 'primary' : 'ghost'} block" data-photo="gallery">Elegir de la galería</button>`;
  if (c.state === 'busy') return `${head}<div class="ph-wrap"><img class="ph-img" src="${c.url}" alt="Tu foto"><div class="ph-scan"></div></div>
    <div class="ph-busy"><span class="ph-spin"></span>Mirando tu plato…</div>
    <p class="muted small ph-center">Reconociendo los alimentos y calculando las porciones. Puede tardar hasta 30 segundos.</p>`;
  if (c.state === 'error') return `${head}<img class="ph-img" src="${c.url}" alt="Tu foto"><p class="ph-msg">${esc(c.msg)}</p>
    ${c.stop ? '<button class="btn block" data-photo="close">Cerrar</button>' : '<button class="btn primary block" data-photo="again">Sacar otra foto</button>'}
    ${c.left != null ? `<p class="muted small ph-center">Te ${c.left === 1 ? 'queda' : 'quedan'} ${plural(c.left, 'foto')} hoy</p>` : ''}`;
  const rows = c.rows, tot = sumM(rows.map(photoRowM));
  return `${head}<div class="ph-mini"><img src="${c.url}" alt="Tu foto"><span class="small">${rows.length
      ? `Encontré <b>${plural(rows.length, 'alimento')}</b>. Revisa los gramos: puedes cambiarlos o quitar lo que no va.`
      : 'Quitaste todos los alimentos.'}</span></div>
    <div class="ph-tot"><div class="ph-kcal"><span data-ph="kcal">${fmtKcal(tot.kcal)}</span><small>kcal</small></div>
      <div class="ph-mac"><div><span>Proteínas</span><strong data-ph="p">${fmtG(tot.p)} g</strong></div><div><span>Carbohidratos</span><strong data-ph="c">${fmtG(tot.c)} g</strong></div><div><span>Grasas</span><strong data-ph="f">${fmtG(tot.f)} g</strong></div></div></div>
    <div class="ph-list">${rows.map((r, i) => `<div class="ph-row"><span><b>${esc(r.name)}</b><small class="muted" data-ph-k="${i}">${fmtKcal(photoRowM(r).kcal)} kcal</small></span>
      <input inputmode="decimal" data-photo-g="${i}" value="${toField(r.g)}" autocomplete="off" aria-label="Gramos de ${esc(r.name)}"><span class="unit-label">g</span>
      <button class="icon small danger" data-photo="del" data-i="${i}" aria-label="Quitar ${esc(r.name)}">${TRASH_ICON}</button></div>`).join('')}</div>
    <p class="ph-note">Es una estimación hecha con inteligencia artificial a partir de la foto. Lo que no se ve (aceite, mantequilla, azúcar) puede faltar.</p>
    ${rows.length ? '<button class="btn primary block" data-photo="add">Agregar a mis extras de hoy</button>' : ''}
    <div class="ph-foot"><button class="btn ghost" data-photo="again">Sacar otra foto</button><button class="link small" data-photo="report">Reportar un error</button></div>
    ${c.left != null ? `<p class="muted small ph-center">Te ${c.left === 1 ? 'queda' : 'quedan'} ${plural(c.left, 'foto')} hoy</p>` : ''}`;
}
function drawPhoto() {
  if (!photoCtx) return;
  $photo.innerHTML = `<div class="modal-wrap scan-wrap"><div class="modal-back" data-photo="close"></div>
    <section class="modal card scan-modal ph-modal" role="dialog" aria-modal="true" aria-label="Foto del plato">${photoHtml()}</section></div>`;
  const video = $photo.querySelector('video');
  if (video && photoCtx.stream) { video.srcObject = photoCtx.stream; video.play().catch(() => {}); }
}
function openPhoto() {
  $photo.hidden = false;
  if (!photoPushed) { history.pushState({ photo: 1 }, ''); photoPushed = true; }   // "atrás" la cierra
  drawPhoto();
}
function closePhoto() {
  stopPhotoCam(photoCtx);
  photoCtx = null;
  $photo.hidden = true; $photo.innerHTML = '';
  if (photoPushed) { photoPushed = false; history.back(); }
}
window.addEventListener('popstate', () => { if (photoPushed) { photoPushed = false; closePhoto(); } });
// Mientras escribes los gramos se actualizan las calorías (sin redibujar, para no cerrar el teclado)
function photoTotals() {
  const rows = photoCtx.rows, tot = sumM(rows.map(photoRowM)), set = (k, t) => { const el = $photo.querySelector(`[data-ph="${k}"]`); if (el) el.textContent = t; };
  set('kcal', fmtKcal(tot.kcal)); set('p', `${fmtG(tot.p)} g`); set('c', `${fmtG(tot.c)} g`); set('f', `${fmtG(tot.f)} g`);
  rows.forEach((r, i) => { const el = $photo.querySelector(`[data-ph-k="${i}"]`); if (el) el.textContent = `${fmtKcal(photoRowM(r).kcal)} kcal`; });
}
function addPhotoRows() {
  const rows = photoCtx.rows.filter(r => r.g > 0);
  if (!rows.length) return notice('Escribe los gramos de al menos un alimento.');
  const day = (N().log[todayKey()] ||= { dietId: null, done: [] });
  day.extras ||= [];
  for (const r of rows) {
    if (r.foodId) day.extras.push({ id: uid(), foodId: r.foodId, g: round1(r.g) });
    else { const m = photoRowM(r); day.extras.push({ id: uid(), name: `${r.name} · ${fmtNum(round1(r.g))} g`, kcal: Math.round(m.kcal), p: round1(m.p), c: round1(m.c), f: round1(m.f) }); }
  }
  closePhoto();
  save();
  render();
  showNote(`Se ${rows.length === 1 ? 'agregó' : 'agregaron'} ${plural(rows.length, 'alimento')} a tus extras de hoy`);
}
$photo.addEventListener('click', e => {
  const a = e.target.closest('[data-photo]');
  if (!a || !photoCtx) return;
  const k = a.dataset.photo;
  if (k === 'close') closePhoto();
  else if (k === 'again') openPhotoCam();
  else if (k === 'shoot') shootPhoto();
  else if (k === 'gallery') pickPhoto();
  else if (k === 'del') { photoCtx.rows.splice(Number(a.dataset.i), 1); drawPhoto(); }
  else if (k === 'add') addPhotoRows();
  else if (k === 'report') {
    const c = photoCtx;
    cloud.foodPhoto({ report: { plato: c.plato, rows: (c.rows || []).map(r => ({ name: r.name, seen: r.seen || '', g: r.g, desdel: !!r.foodId })) } }).catch(() => {});
    a.outerHTML = '<span class="muted small">Gracias, lo vamos a revisar</span>';
  }
});
$photo.addEventListener('input', e => {
  const i = e.target.dataset.photoG;
  if (i == null || !photoCtx || !photoCtx.rows) return;
  const r = photoCtx.rows[Number(i)];
  if (r) { r.g = Math.max(0, num(e.target.value) || 0); photoTotals(); }
});

// Lee el formulario de buscar alimento (dieta o extras): { foodId, g } o { foodId, n }, o null si falta algo
// Elegir un alimento en el buscador de una comida o de los extras (al tocarlo en la lista, o al escanearlo)
function pickFoodIn(form, id) {
  const food = foodById(id);
  if (!form || !food) return;
  form.dataset.food = id;
  form.elements.q.value = food.name;
  form.querySelector('.food-results').innerHTML = '';
  // Alimentos de la base con porción: por defecto se anotan en unidades (se puede cambiar a gramos)
  const chip = form.querySelector('[data-action="add-mode"]');
  chip.hidden = !food.unitG;
  form.dataset.mode = food.unitG ? 'u' : 'g';
  setAddMode(form, food);
  form.elements.g.focus();
}

// ---------- Escanear código de barras ----------
// Con la cámara (en Android el teléfono lo lee solo; en iPhone se carga un lector) o escribiendo el número.
// Busca primero en tus alimentos (por su código) y si no en Open Food Facts, una base abierta con valores por 100 g.
// Lo revisas, se guarda en tus alimentos con su código y queda elegido donde lo escaneaste.
const ZXING_URL = 'https://cdn.jsdelivr.net/npm/@zxing/library@0.21.3/umd/index.min.js';
const PLAY_ICON = '<svg class="play-ic" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M8 5.5v13l10.5-6.5z"/></svg>';
const TRASH_ICON = '<svg class="trash" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M5.5 7l1 12a2 2 0 0 0 2 2h7a2 2 0 0 0 2-2l1-12M9 7V4.5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1V7"/></svg>';
const VIDEO_ICON = '<svg class="video-ic" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4.5" width="18" height="13" rx="2.5"/><path class="fill" d="M10.2 8.4v5.2l4.4-2.6z"/><path d="M8.5 20.5h7"/></svg>';
const BARCODE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7V4h3M18 4h3v3M21 17v3h-3M6 20H3v-3M7 8v8M10 8v8M13 8v8M15.5 8v8M18 8v8"/></svg>';
const $scan = document.createElement('div');
$scan.hidden = true;
document.body.appendChild($scan);
let scanCtx = null, scanPushed = false;   // { target, stream, reader, timer }
const loadScript = src => new Promise((ok, fail) => {
  if (document.querySelector(`script[src="${src}"]`) && window.ZXing) return ok();
  const sc = document.createElement('script'); sc.src = src; sc.onload = ok; sc.onerror = fail; document.head.appendChild(sc);
});
const scanMsg = t => { const m = $scan.querySelector('.scan-msg'); if (m) m.textContent = t; };
function stopCamera(ctx) {
  if (!ctx) return;
  clearTimeout(ctx.timer);
  if (ctx.reader) try { ctx.reader.reset(); } catch (e) { /* ya estaba detenido */ }
  if (ctx.stream) ctx.stream.getTracks().forEach(t => t.stop());
  ctx.stream = null; ctx.reader = null;
}
function openScanner(target) {
  closeScanner();
  scanCtx = { target };
  $scan.innerHTML = `<div class="modal-wrap scan-wrap">
    <div class="modal-back" data-scan="close"></div>
    <section class="modal card scan-modal" role="dialog" aria-modal="true" aria-label="Escanear código de barras">
      <div class="guide-head"><h2>Escanear código</h2><button class="icon small" data-scan="close" aria-label="Cerrar">✕</button></div>
      <div class="scan-view"><video playsinline muted></video><div class="scan-frame"></div></div>
      <p class="muted small scan-msg" style="margin:0">Abriendo la cámara…</p>
      <form class="add-row scan-code" style="margin:0" novalidate>
        <input name="code" inputmode="numeric" placeholder="O escribe el número del código" autocomplete="off" aria-label="Número del código de barras">
        <button class="btn">Buscar</button>
      </form>
      <div class="scan-result"></div>
    </section></div>`;
  $scan.hidden = false;
  history.pushState({ scan: 1 }, ''); scanPushed = true;   // "atrás" cierra el escáner
  startCamera(scanCtx);
}
function closeScanner() {
  if (!scanCtx) return;
  stopCamera(scanCtx);
  scanCtx = null;
  $scan.hidden = true; $scan.innerHTML = '';
  if (scanPushed) { scanPushed = false; history.back(); }
}
window.addEventListener('popstate', () => { if (scanPushed) { scanPushed = false; closeScanner(); } });
async function startCamera(ctx) {
  const view = $scan.querySelector('.scan-view'), video = $scan.querySelector('video');
  const noCam = t => { scanMsg(t); if (view) view.hidden = true; };
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return noCam('Aquí no se puede usar la cámara. Escribe el número que está bajo las barras.');
  try { ctx.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false }); }
  catch (e) { return noCam('No se pudo abrir la cámara (revisa el permiso). Puedes escribir el número que está bajo las barras.'); }
  if (scanCtx !== ctx) return stopCamera(ctx);
  video.srcObject = ctx.stream;
  await video.play().catch(() => {});
  scanMsg('Apunta al código de barras del envase.');
  if ('BarcodeDetector' in window) {
    const bd = new BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e'] });
    const tick = async () => {
      if (scanCtx !== ctx || !ctx.stream) return;
      try { const r = await bd.detect(video); if (r[0] && r[0].rawValue) return scanFound(ctx, r[0].rawValue); } catch (e) { /* cuadro sin código */ }
      ctx.timer = setTimeout(tick, 250);
    };
    tick();
    return;
  }
  try { await loadScript(ZXING_URL); } catch (e) { return scanMsg('Sin internet no se puede leer el código con la cámara. Escribe el número.'); }
  if (scanCtx !== ctx || !window.ZXing) return;
  const Z = window.ZXing, hints = new Map();
  hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, [Z.BarcodeFormat.EAN_13, Z.BarcodeFormat.EAN_8, Z.BarcodeFormat.UPC_A, Z.BarcodeFormat.UPC_E]);
  ctx.reader = new Z.BrowserMultiFormatReader(hints);
  ctx.reader.decodeFromVideoElementContinuously(video, res => { if (res && scanCtx === ctx) scanFound(ctx, res.getText()); });
}
function scanFound(ctx, code) {
  stopCamera(ctx);
  if (navigator.vibrate) navigator.vibrate(60);
  lookupBarcode(code);
}
const offNum = (n, k) => { const v = Number(n[`${k}_100g`]); return Number.isFinite(v) ? round1(v) : null; };
async function lookupBarcode(raw) {
  const code = String(raw).replace(/\D/g, ''), ctx = scanCtx;
  if (!ctx) return;
  if (code.length < 8) { scanMsg('Ese número es muy corto: los códigos tienen 8 o 13 dígitos.'); return; }
  stopCamera(ctx);
  const view = $scan.querySelector('.scan-view'); if (view) view.hidden = true;
  const mine = N().foods.find(f => f.barcode === code);
  if (mine) return useScannedFood(mine);
  scanMsg(`Código ${code} · buscando…`);
  let prod = null, offline = false;
  try {
    const r = await fetch(`https://world.openfoodfacts.org/api/v2/product/${code}.json?fields=product_name,product_name_es,brands,nutriments`);
    const j = await r.json();
    if (j && j.status === 1 && j.product) {
      const n = j.product.nutriments || {};
      let kcal = offNum(n, 'energy-kcal');
      if (kcal == null && offNum(n, 'energy') != null) kcal = Math.round(offNum(n, 'energy') / 4.184);
      const brand = (j.product.brands || '').split(',')[0].trim();
      const name = (j.product.product_name_es || j.product.product_name || '').trim();
      prod = { name: [name, brand && !normText(name).includes(normText(brand)) ? brand : ''].filter(Boolean).join(' · '),
        kcal, p: offNum(n, 'proteins'), c: offNum(n, 'carbohydrates'), f: offNum(n, 'fat') };
    }
  } catch (e) { offline = true; }
  if (scanCtx !== ctx) return;
  scanMsg(prod ? `Código ${code} · encontrado en Open Food Facts` : offline ? `Código ${code} · sin internet para buscarlo` : `Código ${code} · no está en la base`);
  const v = k => (prod && prod[k] != null ? toField(prod[k]) : '');
  const field = (k, label, unit) => `<label class="field"><span>${label}</span>
      <div class="add-row" style="margin-top:0"><input name="${k}" inputmode="decimal" value="${v(k)}" autocomplete="off"><span class="unit-label">${unit}</span></div></label>`;
  $scan.querySelector('.scan-code').hidden = true;
  $scan.querySelector('.scan-result').innerHTML = `<form class="stack scan-food" data-code="${code}" novalidate>
      <p class="small" style="margin:0">${prod ? 'Revisa que coincida con la etiqueta (valores por 100 g). Los datos los sube la comunidad y a veces tienen errores.'
        : 'Cópialo de la etiqueta del envase, por 100 g. Queda guardado con su código: la próxima vez lo encuentras al escanear.'}</p>
      <label class="field"><span>Nombre</span><input name="name" value="${esc(prod ? prod.name : '')}" placeholder="Ej. Yoghurt protein frutilla" autocomplete="off"></label>
      ${field('p', 'Proteínas', 'g')}${field('c', 'Carbohidratos', 'g')}${field('f', 'Grasas', 'g')}
      ${field('kcal', 'Calorías (si lo dejas vacío se calcula con los macros)', 'kcal')}
      <p class="form-msg" hidden></p>
      <button class="btn primary block">Guardar${ctx.target ? ' y usar' : ''}</button>
      <button type="button" class="btn ghost block" data-scan="again">Escanear otro</button>
    </form>`;
}
function saveScanned(f) {
  const val = k => num(f.elements[k].value), name = f.elements.name.value.trim();
  const p = val('p'), c = val('c'), fat = val('f');
  if (!name) return formMsg(f, 'Escribe el nombre del alimento.');
  if ([p, c, fat].some(x => x == null || x < 0 || x > 100)) return formMsg(f, 'Escribe proteínas, carbohidratos y grasas por 100 g (entre 0 y 100).');
  let kcal = val('kcal');
  if (kcal == null) kcal = Math.round(p * 4 + c * 4 + fat * 9);
  if (kcal < 0 || kcal > 1000) return formMsg(f, 'Las calorías por 100 g deben estar entre 0 y 1000.');
  const food = { id: uid(), name, kcal: round1(kcal), p: round1(p), c: round1(c), f: round1(fat), barcode: f.dataset.code };
  N().foods.push(food);
  save();
  useScannedFood(food);
}
function useScannedFood(food) {
  const t = scanCtx && scanCtx.target;
  closeScanner();
  const form = t && $app.querySelector(t.m != null ? `[data-form="add-item"][data-m="${t.m}"]` : `[data-form="${t.form}"]`);
  if (form) { pickFoodIn(form, food.id); showNote(`${food.name}: escribe los gramos`); }
  else { render(); showNote(`Guardado en tus alimentos: ${food.name}`); }
}
$scan.addEventListener('click', e => {
  const a = e.target.closest('[data-scan]');
  if (!a) return;
  if (a.dataset.scan === 'close') closeScanner();
  else if (a.dataset.scan === 'again') openScanner(scanCtx && scanCtx.target);
});
$scan.addEventListener('submit', e => {
  e.preventDefault();
  if (e.target.matches('.scan-code')) lookupBarcode(e.target.elements.code.value);
  else if (e.target.matches('.scan-food')) saveScanned(e.target);
});

function readFoodForm(f) {
  const typed = normText(f.elements.q.value.trim());
  const exact = typed && [...N().foods, ...BASE_FOODS].find(x => normText(x.name) === typed);
  const foodId = f.dataset.food || (exact && exact.id), g = num(f.elements.g.value);
  if (!foodId) { notice('Busca el alimento y elígelo de la lista.'); f.elements.q.focus(); return null; }
  const food = foodById(foodId), portions = !!food.unitG && f.dataset.mode === 'u' && f.dataset.food === foodId;
  const count = isUnit(food) || portions;
  if (g == null || g <= 0 || g > (count ? 100 : 5000)) { notice(count ? 'Escribe la cantidad (ej. 2).' : 'Escribe los gramos (ej. 120).'); f.elements.g.focus(); return null; }
  return portions ? { foodId, n: round1(g) } : { foodId, g: round1(g) };
}

// ---------- Agua ----------
const fmtL = ml => fmtNum(Math.round(ml / 100) / 10);
const waterDay = (key = todayKey()) => db.water.days[key] || [];
const waterToday = () => waterDay().reduce((a, e) => a + e.ml, 0);

// Meta: la que escribas, o 35 ml por kg de tu último peso anotado (si no hay peso, 2,5 L)
function waterGoal() {
  if (db.water.goalMl) return { ml: db.water.goalMl, auto: false };
  const last = db.bodyweight[db.bodyweight.length - 1];
  return last ? { ml: Math.round((last.kg * 35) / 100) * 100, auto: true, kg: last.kg } : { ml: 2500, auto: true };
}

// Botones rápidos con los ml que elijas (ej. tu vaso de 200 ml y tu botella de 750 ml); hasta 4
const DEFAULT_QUICK = [{ name: 'Vaso', ml: 250 }, { name: 'Botella', ml: 500 }];
const waterQuick = () => (db.water.quick && db.water.quick.length ? db.water.quick : DEFAULT_QUICK);
function ensureQuick() {
  if (!db.water.quick || !db.water.quick.length) db.water.quick = DEFAULT_QUICK.map(q => ({ ...q }));
  return db.water.quick;
}
// Mientras escribes no se redibuja (para no cerrar el teclado); la cantidad solo se guarda si es válida
function setQuick(el) {
  const q = ensureQuick()[+el.dataset.k];
  if (!q) return;
  const ml = Math.round(num(el.value) || 0);
  if (ml >= 10 && ml <= 5000) q.ml = ml;
}
let waterEditing = null;   // registro de hoy que estás corrigiendo (posición en la lista)

// Racha: días seguidos cumpliendo la meta (si hoy todavía no la cumples, cuenta hasta ayer)
function waterStreak() {
  const goal = waterGoal().ml, d = new Date();
  const met = () => waterDay(dayKeyOf(d)).reduce((a, e) => a + e.ml, 0) >= goal;
  if (!met()) d.setDate(d.getDate() - 1);
  let n = 0;
  while (met() && n < 3650) { n++; d.setDate(d.getDate() - 1); }
  return n;
}

function addWater(ml) {
  const key = todayKey(), entry = { at: new Date().toISOString(), ml };
  (db.water.days[key] ||= []).push(entry);
  save(); render();
  showUndo(`+${ml} ml de agua`, () => {
    const list = db.water.days[key], k = list ? list.indexOf(entry) : -1;
    if (k >= 0) { list.splice(k, 1); if (!list.length) delete db.water.days[key]; save(); render(); }
  });
}

function viewWater() {
  const ml = waterToday(), g = waterGoal(), streak = waterStreak(), quick = waterQuick();
  const hhmmOf = at => new Date(at).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' });
  const entries = waterDay().map((e, k) => (waterEditing === k
    ? `<form class="prog-row water-edit" data-form="water-edit" data-k="${k}" novalidate>
        <span class="muted">${hhmmOf(e.at)}</span>
        <span class="bw-right">
          <input name="ml" class="grams" inputmode="numeric" value="${e.ml}" aria-label="Cantidad en ml"><span class="unit-label">ml</span>
          <button class="btn primary small-btn">Guardar</button>
          <button type="button" class="icon small" data-action="water-edit-cancel" aria-label="Cancelar">✕</button>
        </span>
      </form>`
    : `<div class="prog-row">
        <span class="muted">${hhmmOf(e.at)}</span>
        <span class="bw-right">${e.ml} ml
          <button class="icon small" data-action="water-edit" data-k="${k}" aria-label="Corregir">✏️</button>
          <button class="icon small danger" data-action="water-del" data-k="${k}" aria-label="Borrar">${TRASH_ICON}</button>
        </span>
      </div>`)).reverse().join('');

  // Últimos 7 días (si en esos días anotaste algo)
  const days = [];
  let any7 = false;
  for (let k = 6; k >= 0; k--) {
    const d = new Date(); d.setDate(d.getDate() - k);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const total = waterDay(key).reduce((a, e) => a + e.ml, 0);
    if (total) any7 = true;
    days.push(`<div class="water-day">
      <span class="muted">${k === 0 ? 'hoy' : d.toLocaleDateString('es', { weekday: 'short', day: 'numeric' })}</span>
      ${bar(total, g.ml)}
      <span>${fmtL(total)} L</span>
    </div>`);
  }

  return `${header('Agua', { back: true, sub: 'Se reinicia cada día' })}
    <section class="card water-now">
      <div class="water-big"><strong>${fmtL(ml)}</strong> / ${fmtL(g.ml)} L</div>
      ${bar(ml, g.ml)}
      <div class="muted">${ml >= g.ml ? '¡Meta cumplida! 🎉' : `Te faltan ${fmtL(g.ml - ml)} L`}</div>
      ${streak ? `<div class="streak">🔥 ${streak === 1 ? '1 día cumpliendo tu meta' : `${streak} días seguidos cumpliendo tu meta`}</div>` : ''}
      <div class="ex-actions water-btns">
        ${quick.map(q => `<button class="btn primary" data-action="water-add" data-ml="${q.ml}">+${q.ml} ml</button>`).join('')}
      </div>
      <form class="add-row" data-form="water-custom" novalidate>
        <input name="ml" inputmode="numeric" placeholder="Otra cantidad (ml)" autocomplete="off" aria-label="Cantidad en ml">
        <button class="btn">Agregar</button>
      </form>
    </section>

    ${entries ? `<h2>Hoy</h2><section class="card">${entries}</section>` : ''}

    ${any7 ? `<h2>Últimos 7 días</h2>
    <section class="card">${days.join('')}</section>` : ''}

    ${sectionHead('agua-ajustes', 'Ajustes: botones rápidos y meta diaria')}
    ${openSections.has('agua-ajustes') ? `
    <h2>Botones rápidos</h2>
    <section class="card stack">
      <p class="muted small" style="margin:0">Pon los ml de tu vaso, botella o shaker para anotar de un toque.</p>
      ${quick.map((q, k) => `<div class="add-row quick-row" style="margin-top:0">
        <span class="grow muted">Botón ${k + 1}</span>
        <input class="grams" data-bind="wq-ml" data-k="${k}" inputmode="numeric" value="${q.ml}" autocomplete="off" aria-label="Cantidad en ml del botón ${k + 1}">
        <span class="unit-label">ml</span>
        <button class="icon small danger" data-action="wq-del" data-k="${k}" ${quick.length <= 1 ? 'disabled' : ''} aria-label="Quitar botón">${TRASH_ICON}</button>
      </div>`).join('')}
      ${quick.length < 4 ? '<button class="btn ghost" data-action="wq-add">+ Agregar botón</button>' : ''}
    </section>

    <h2>Meta diaria</h2>
    <form class="stack card" data-form="water-goal" novalidate>
      <p class="muted" style="margin:0">${g.auto
        ? (g.kg ? `Calculada con tu peso: 35 ml × ${fmtNum(g.kg)} kg = ${fmtL(g.ml)} L` : 'Anota tu peso en Cuerpo para calcularla. Por ahora: 2,5 L')
        : `Meta personalizada: ${fmtL(g.ml)} L`}</p>
      <div class="add-row" style="margin-top:0">
        <input name="liters" inputmode="decimal" placeholder="Litros (ej. 3)" value="${g.auto ? '' : fmtL(g.ml)}" autocomplete="off" aria-label="Meta en litros">
        <button class="btn">Guardar</button>
      </div>
      ${g.auto ? '' : '<button type="button" class="btn ghost" data-action="water-auto">Usar la meta calculada con mi peso</button>'}
      <p class="form-msg" hidden></p>
    </form>` : ''}`;
}

// Última vez que se hizo un ejercicio (antes de la posición `before` del historial)
function lastFor(exerciseId, before = db.workouts.length, rid = null, gym = null, machine = '') {
  let deload = null;   // lo de una semana de descarga solo si no hay nada más
  for (let i = before - 1; i >= 0; i--) {
    const w = db.workouts[i];
    if (rid && w.routineId !== rid) continue;
    const ex = w.exercises.find(e => e.exerciseId === exerciseId);
    if (ex && (gymSkip(w, ex, gym, exerciseId) || machineSkip(ex, machine))) continue;   // otro gimnasio u otra máquina: sus pesos no sirven aquí
    if (ex && !w.deload) return { date: w.date, ex };
    if (ex && !deload) deload = { date: w.date, ex };
  }
  return deload;
}

// Todas las veces que se hizo un ejercicio, de la más reciente a la más antigua
function historyFor(exerciseId, skipId = null) {
  const rows = [];
  for (const w of db.workouts) {
    if (w.id === skipId) continue;
    const ex = w.exercises.find(e => e.exerciseId === exerciseId);
    if (ex) rows.push({ w, ex });
  }
  return rows.reverse();
}

// Series al empezar: vacías, con lo de la última vez en gris (pw, pr, prir) como referencia.
// Al guardar, lo que dejaste vacío se completa con lo de la vez pasada; un ejercicio sin nada anotado no se guarda.
// Si el objetivo pide más series que la última vez, las nuevas traen de referencia la última serie.
function prefillSets(prev, rir, goalSets = 0, dropset = false) {
  const ph = s => ({ w: '', r: '', ...(rir ? { rir: '' } : {}), pw: toField(s.w), pr: toField(s.r), ...(isSideSet(s) ? { pr2: toField(s.r2) } : {}), ...(s.note ? { pnote: s.note } : {}), ...(rir && s.rir != null ? { prir: toField(s.rir) } : {}) });
  const sets = prev ? prev.ex.sets.map(s => ({
    ...ph(s),
    ...(s.drops && s.drops.length ? { drops: s.drops.map(x => ({ w: '', r: '', pw: toField(x.w), pr: toField(x.r), ...(isSideSet(x) ? { r2: '', pr2: toField(x.r2) } : {}), ...(x.rp ? { rp: true } : {}) })) } : {}),
  })) : [];
  while (sets.length < Math.max(1, goalSets || 0)) {
    const last = sets[sets.length - 1];
    sets.push(last ? { w: '', r: '', ...(rir ? { rir: '' } : {}), pw: last.pw, pr: last.pr, ...(last.pr2 != null ? { pr2: last.pr2 } : {}) } : { w: '', r: '', ...(rir ? { rir: '' } : {}) });
  }
  // Dropset: la última serie trae lista una fila para la primera bajada
  const lastSet = sets[sets.length - 1];
  if (dropset && !(lastSet.drops && lastSet.drops.length)) lastSet.drops = [{ w: '', r: '' }];
  return sets;
}
// Lo que vale de una serie: lo escrito o, si está vacío, lo de la vez pasada
const effSet = s => ({ w: s.w !== '' && s.w != null ? s.w : s.pw ?? '', r: s.r !== '' && s.r != null ? s.r : s.pr ?? '', rir: s.rir !== '' && s.rir != null ? s.rir : s.prir ?? '',
  ...(s.r2 != null || s.pr2 != null ? { r2: s.r2 !== '' && s.r2 != null ? s.r2 : s.pr2 ?? s.pr ?? '' } : {}) });
// Peso corporal (dominadas, fondos…): el lastre vacío es el de la vez pasada, como en todos; si no hay vez pasada, 0 (sin lastre)
const lastreEx = ex => ex.unit !== 'placas' && isBwEx(ex);
const bwEff = (s, bw) => { const e = effSet(s); return bw && e.w === '' ? { ...e, w: '0' } : e; };
const typedSet = s => (s.w !== '' && s.w != null) || (s.r !== '' && s.r != null) || (s.r2 !== '' && s.r2 != null);
// Siguiente serie: trae de referencia la anterior
const nextSet = (sets, rir) => { const last = sets[sets.length - 1], e = last ? effSet(last) : null;
  return { w: '', r: '', ...(rir ? { rir: '' } : {}), ...(e && e.w !== '' ? { pw: e.w } : {}), ...(e && e.r !== '' ? { pr: e.r } : {}), ...(e && e.r2 != null && e.r2 !== '' ? { pr2: e.r2 } : {}) }; };

// Objetivo opcional por ejercicio: series, rango de reps ("8-10") y RIR objetivo ("2" o "1-2")
function parseRange(text, maxV) {
  const m = String(text).trim().match(/^(\d{1,3})(?:\s*(?:-|–|a|,|\.|\/|\s)\s*(\d{1,3}))?$/i);
  if (!m) return null;
  const a = +m[1], b = m[2] != null ? +m[2] : a;
  if (b > maxV || b < a) return null;
  return a === b ? `${a}` : `${a}-${b}`;
}
const rangeTop = t => +String(t).split('-').pop();
// Plan del ejercicio en la rutina: objetivo, dropset y superset con el siguiente
const planFields = ex => ({ ...goalFields(ex), ...(ex.dropset ? { dropset: true } : {}), ...(ex.ssNext ? { ssNext: true } : {}), ...(ex.bw ? { bw: true } : {}), ...(ex.side ? { side: true } : {}), ...(ex.warm ? { warm: ex.warm } : {}), ...(ex.guide ? { guide: ex.guide } : {}) });
// Repeticiones distintas por serie: ex.goalRepsBy[j] (vacío = el rango general de Reps)
const hasRepsBy = ex => (ex.goalSets || 0) >= 2 && Array.isArray(ex.goalRepsBy) && ex.goalRepsBy.slice(0, ex.goalSets).some(Boolean);
const repsFor = (ex, j) => (hasRepsBy(ex) ? ex.goalRepsBy[j] || '' : ex.goalReps || '');
// RIR objetivo distinto por serie (con "Distinto por serie" y RIR activado): ex.goalRirBy[j]
const hasRirBy = ex => !!ex.rir && (ex.goalSets || 0) >= 2 && Array.isArray(ex.goalRirBy) && ex.goalRirBy.slice(0, ex.goalSets).some(Boolean);
const rirFor = (ex, j) => (hasRirBy(ex) ? ex.goalRirBy[j] || '' : ex.goalRir || '');
const rirText = ex => (hasRirBy(ex) ? ex.goalRirBy.slice(0, ex.goalSets).map(x => x || '–').join(' / ') : ex.goalRir || '');
const goalFields = ex => ({
  ...(ex.goalSets ? { goalSets: ex.goalSets } : {}),
  ...(ex.goalReps ? { goalReps: ex.goalReps } : {}),
  ...(hasRepsBy(ex) ? { goalRepsBy: ex.goalRepsBy.slice(0, ex.goalSets || ex.goalRepsBy.length) } : {}),
  ...(ex.goalRir ? { goalRir: ex.goalRir } : {}),
  ...(hasRirBy(ex) ? { goalRirBy: ex.goalRirBy.slice(0, ex.goalSets) } : {}),
});

// Texto de una serie guardada: "40 kg × 10" o "40 kg × 10 · RIR 2"
const dropsText = s => (s.drops && s.drops.length ? s.drops.map(x => (x.rp ? ` + ${repsText(x)}` : ` ↓ ${fmtNum(x.w)}×${repsText(x)}`)).join('')
  + (s.drops.some(x => x.rp) ? ' (rest pause)' : '') : '');
const setText = (s, unit) => `${fmtNum(s.w)} ${unit} × ${repsText(s)}${s.rir != null ? ` · RIR ${fmtNum(s.rir)}` : ''}${dropsText(s)}`;
let setNoteOpen = null;   // serie con la casilla de nota abierta ("i-j")
let setMenuOpen = null;   // serie con su menú ⋮ abierto ("i-j")
const setNoteChip = s => (s.note ? `<em class="set-chip-note"> · ${esc(s.note)}</em>` : '');
const setsChips = ex => `<div class="sets-list">${ex.sets.map(s => `<span>${setText(s, ex.unit)}${setNoteChip(s)}</span>`).join('')}</div>`;

const unitSelect = () => `<select name="unit" aria-label="Unidad">
  <option ${lastUnit === 'kg' ? 'selected' : ''}>kg</option>
  <option ${lastUnit === 'lb' ? 'selected' : ''}>lb</option>
  <option ${lastUnit === 'placas' ? 'selected' : ''}>placas</option>
</select>`;

// Nota del ejercicio: en máquinas y poleas, una por gimnasio (el ajuste del asiento o de la polea cambia); en el primer gimnasio, la de siempre
function noteKey(exerciseId, i) {
  const d = cur(), ex = d && d.exercises[i], g = d ? draftGym(d) : GYM0;
  if (ex && ex.machine) return `${exerciseId}@m:${ex.machine}`;   // otra máquina igual: su propia nota (el ajuste cambia)
  return ex && g !== GYM0 && gymSplitEx(exerciseId, ex) ? `${exerciseId}@${g}` : exerciseId;
}
function noteHtml(exerciseId, i) {
  const note = db.notes[noteKey(exerciseId, i)] || '';
  let inner;
  if (editingNote === exerciseId) {
    inner = `<input class="note-input" data-bind="note" data-i="${i}" value="${esc(note)}" placeholder="Ej. altura asiento 7" enterkeyhint="done" autocomplete="off">`;
  } else if (note) {
    inner = `<button class="note" data-action="edit-note" data-i="${i}">${esc(note)}</button>`;
  } else {
    inner = `<button class="note add" data-action="edit-note" data-i="${i}">+ nota</button>`;
  }
  return `<div class="note-wrap" data-note="${i}">${inner}</div>`;
}

const routeParts = () => location.hash.replace(/^#\/?/, '').split('/');
const curRoutine = () => db.routines.find(r => r.id === routeParts()[1]);
const isEditing = () => routeParts()[0] === 'editar';
// Sesión con la que se trabaja: el entrenamiento en curso o la copia de uno guardado
const cur = () => (isEditing() ? editBuf : db.draft);
// Posición en el historial hasta donde se compara (al editar, solo con lo anterior a esa sesión)
const beforeIndex = d => (d.editOf ? db.workouts.findIndex(w => w.id === d.editOf) : db.workouts.length);

// ---------- Pantallas ----------
const routineHere = r => !r.gym || r.gym === curGym() || !gymsList().some(g => g.id === r.gym);
function viewHome() {
  const d = db.draft;
  const resume = d ? `
    <a class="card resume" href="#/entrenar">
      <div class="grow"><strong>Entrenamiento en curso</strong><span class="muted">${esc(d.routineName)}</span></div>
      <span class="chev">›</span>
    </a>` : '';
  const last = db.routines.length - 1, todays = plannedRoutine(todayKey());
  const lastDone = id => { for (let k = db.workouts.length - 1; k >= 0; k--) if (db.workouts[k].routineId === id) return db.workouts[k].date; return ''; };
  const order = db.routines.map((r, i) => [r, i]);
  if (!routineSort && multiGym()) order.sort((a, b) => routineHere(b[0]) - routineHere(a[0]) || a[1] - b[1]);   // las de otro gimnasio al final
  const routines = order.map(([r, i]) => {
    const at = lastDone(r.id);
    return `
    <div class="card routine${routineHere(r) ? '' : ' other-gym'}">
      <a href="#/rutina/${r.id}">
        <strong>${esc(r.name) || '(sin nombre)'}${todays && todays.id === r.id ? ' <span class="badge on">Hoy</span>' : ''}${multiGym() && r.gym && gymsList().some(g => g.id === r.gym) ? ` <span class="badge">${esc(gymName(r.gym))}</span>` : ''}</strong>
        <span class="muted small">${plural(r.exercises.length, 'ejercicio')}</span>${at ? `<span class="muted small" title="Última vez que la hiciste">${esc(agoText(at)[0].toUpperCase() + agoText(at).slice(1))}</span>` : ''}
      </a>
      ${routineSort ? `<div class="order">
        <button class="icon small" data-action="move-routine" data-i="${i}" data-d="-1" ${i === 0 ? 'disabled' : ''} aria-label="Subir rutina">↑</button>
        <button class="icon small" data-action="move-routine" data-i="${i}" data-d="1" ${i === last ? 'disabled' : ''} aria-label="Bajar rutina">↓</button>
      </div>` : `<a class="btn center routine-edit" href="#/rutina/${r.id}">Editar</a>
      <button class="btn primary" data-action="start" data-id="${r.id}" ${r.exercises.length ? '' : 'disabled'}>Empezar</button>`}
    </div>`;
  }).join('')
    + (last > 0 ? `<button class="link small routine-sort" data-action="routine-sort">${routineSort ? 'Listo' : 'Ordenar rutinas'}</button>` : '')
    + (guideRenames().length ? '<button class="link small routine-sort" data-action="rename-to-guides">Usar los nombres de la técnica</button>' : '')
    + (deletedRoutines().length ? `<button class="link small routine-sort" data-action="restore-open">${restoreOpen ? 'Ocultar rutinas borradas' : 'Recuperar una rutina borrada'}</button>
      ${restoreOpen ? `<section class="card restore-list">${deletedRoutines().map(x => `<div class="prog-row"><span class="grow"><strong>${esc(x.name)}</strong>
        <span class="muted small">${plural(x.count, 'entreno')} · última vez ${esc(agoText(x.date))}</span></span>
        <button class="btn small-btn" data-action="restore-routine" data-id="${esc(x.id)}">Recuperar</button></div>`).join('')}</section>` : ''}` : '');
  // Las 3 formas de partir, juntas arriba
  const startBtns = `<div class="rt-actions">
      ${d ? '' : '<button class="btn" data-action="start-free">Entrenar sin rutina</button>'}
      <button class="btn" data-action="routine-new">Crear rutina</button>
      <a class="btn center" href="#/rutinas-listas">Rutinas listas</a>
    </div>`;
  const free = routines ? startBtns
    : `<section class="card stack free-start">
        <strong>¿Vas a entrenar ahora?</strong>
        <span class="muted small">Anota tus ejercicios a medida que los haces, arma tu rutina o usa una lista.</span>
        ${startBtns}
        <a class="link small" href="#/programas" style="justify-self:start">O elige un split completo ›</a>
      </section>`;
  return `${header('Entreno', {})}${entrenoTabs('rutinas')}
    ${resume}
    ${free}
    ${routines}
    ${importForm('Importar rutina con código', 'rutina')}`;
}

// Formulario para pegar un código (sirve tanto para rutinas como para dietas)
// kind: qué se espera importar en esa pantalla ('rutina', 'dieta' o 'gymbro'), para el botón y el mensaje de error
// Un solo botón: al tocarlo lee el código copiado (o abre el cuadro para escribirlo)
const importForm = (label, kind = '') => `<section class="import-box">
    ${importOpen ? `<div class="muted small">${label}</div>
    <form class="stack" data-form="import-code" data-kind="${kind}" novalidate>
      <div class="add-row">
        <input name="code" placeholder="Código (ej. K7P-9XQ)" autocomplete="off" autocapitalize="characters" maxlength="9" aria-label="Código">
        <button class="btn">${kind === 'gymbro' ? 'Agregar' : 'Importar'}</button>
      </div>
      <p class="muted small" style="margin:0">Escribe el código que te pasaron y toca ${kind === 'gymbro' ? 'Agregar' : 'Importar'}.</p>
      <p class="form-msg" hidden></p>
    </form>`
    : `<button class="btn block" data-action="paste-import">${label}</button>`}
  </section>`;

// Saca el código de lo copiado: el código solo ("K7P-9XQ"), el link (?r=K7P9XQ) o el mensaje completo
function codeFromText(text) {
  const t = (text || '').toUpperCase();
  const m = t.match(/[?&][RGK]=([A-Z0-9]{6})\b/) || t.match(/\b([A-Z0-9]{3})-([A-Z0-9]{3})\b/) || t.trim().match(/^([A-Z0-9]{3})\s*-?\s*([A-Z0-9]{3})$/);
  return m ? m.slice(1).join('') : '';
}

// "Pegar código": lee lo copiado e importa de una vez; si no hay un código copiado, se abre el cuadro para escribirlo
async function pasteImport() {
  let text = '';
  try { text = await navigator.clipboard.readText(); } catch (e) { /* el teléfono no dejó leer lo copiado */ }
  const code = codeFromText(text);
  importOpen = true;
  render();
  const f = $app.querySelector('[data-form="import-code"]');
  if (!code) {
    f.elements.code.focus();
    if (text.trim()) formMsg(f, 'Lo que copiaste no es un código de Desdel.');
    return;
  }
  f.elements.code.value = fmtCode(code);
  importRoutine(f);
}

// Secciones plegables (quedan abiertas o cerradas mientras usas la app)
const openSections = new Set();
const sectionHead = (key, title) => {
  const open = openSections.has(key);
  return `<button class="sec-head ${open ? 'open' : ''}" data-action="toggle-sec" data-k="${key}" aria-expanded="${open}">
    <span>${title}</span><span class="sec-arrow">${open ? '▴' : '▾'}</span></button>`;
};

const moreBtn = (key, total) => (total > 7
  ? `<button class="btn ghost block" data-action="toggle-sec" data-k="${key}">${openSections.has(key) ? 'Ver menos' : `Ver todos (${total})`}</button>` : '');

let openEx = null;   // ejercicio abierto en el editor de rutina (los demás se ven como resumen)
// Alternativa abierta en el editor (dentro del ejercicio openEx), y si al tocar Listo se vuelve al entreno
let altEdit = null, editReturn = false;
const edEx = i => { const ex = curRoutine().exercises[i], a = altEdit && ex && (ex.alts || []).find(x => x.id === altEdit); return a || ex; };
const repsByOpen = new Set();   // ejercicios con "Distinto por serie" activado (aunque todavía no tengan rangos)
const repsByOn = ex => (ex.goalSets || 0) >= 2 && (repsByOpen.has(ex.id) || hasRepsBy(ex) || hasRirBy(ex));
// Casilla Reps: normal, o "Por serie" cuando cada serie tiene su rango
const repsCell = (ex, i) => (repsByOn(ex)
  ? '<div class="goal-fixed-wrap"><span>Reps</span><span class="goal-fixed">Por serie</span></div>'
  : `<label>Reps<input data-bind="ex-goal-reps" data-i="${i}" inputmode="decimal" value="${esc(ex.goalReps || '')}" placeholder="8-10" autocomplete="off" aria-label="Rango de repeticiones objetivo"></label>`);
// Casilla RIR obj.: normal, "Por serie" (cada serie con el suyo) o "Fallo" sin RIR
const rirCell = (ex, i) => (!ex.rir
  ? '<div class="goal-fixed-wrap"><span>Hasta</span><span class="goal-fixed" title="Activa RIR para poner un RIR objetivo">Fallo</span></div>'
  : repsByOn(ex)
    ? '<div class="goal-fixed-wrap"><span>RIR obj.</span><span class="goal-fixed">Por serie</span></div>'
    : `<label>RIR obj.<input data-bind="ex-goal-rir" data-i="${i}" inputmode="decimal" value="${esc(ex.goalRir || '')}" placeholder="–" autocomplete="off" aria-label="RIR objetivo"></label>`);
// Una casilla por serie (se redibuja sola al cambiar el número de series); con RIR, una fila por serie: reps y RIR
const repsByBlock = (ex, i) => (ex.goalSets && ex.rir
  ? `<div class="reps-by rir-by" data-i="${i}"><span></span><span>Repeticiones</span><span>RIR</span>${Array.from({ length: ex.goalSets }, (_, j) => `<span>Serie ${j + 1}</span>
      <input data-bind="ex-repby" data-i="${i}" data-j="${j}" inputmode="decimal" value="${esc((ex.goalRepsBy || [])[j] || '')}" placeholder="8-10" autocomplete="off" aria-label="Repeticiones de la serie ${j + 1}">
      <input data-bind="ex-rirby" data-i="${i}" data-j="${j}" inputmode="decimal" value="${esc((ex.goalRirBy || [])[j] || '')}" placeholder="–" autocomplete="off" aria-label="RIR de la serie ${j + 1}">`).join('')}</div>`
  : ex.goalSets
  ? `<div class="reps-by" data-i="${i}">${Array.from({ length: ex.goalSets }, (_, j) => `<label><span>Serie ${j + 1}</span>
      <input data-bind="ex-repby" data-i="${i}" data-j="${j}" inputmode="decimal" value="${esc((ex.goalRepsBy || [])[j] || '')}" placeholder="8-10" autocomplete="off" aria-label="Repeticiones de la serie ${j + 1}"></label>`).join('')}</div>`
  : `<p class="muted small reps-by" data-i="${i}">Pon cuántas Series para escribir el rango de cada una.</p>`);
// ⓘ: explicación corta de una palabra técnica (se abre y se cierra al tocarla)
const INFO = {
  rm: '1RM = el peso máximo que podrías levantar 1 vez. Desdel lo estima con tu 1ª serie (peso y repeticiones), así ves si te estás haciendo más fuerte aunque cambies las repeticiones.',
  rir: 'RIR = repeticiones en reserva: cuántas más podrías haber hecho con buena técnica. RIR 2 es que te quedaban 2; RIR 0, que no podías hacer otra. No es lo mismo que el fallo: al fallo intentas otra repetición y no la completas.',
  prog: 'Escribe una línea por sesión. 3x3 (sin % ni RPE) = 3 series de 3 con tu peso de trabajo, el mismo en todas las sesiones: si completas todas las series pasas a la siguiente, si no la repites, y al terminar la última el peso sube y vuelves a empezar. 8x80% = 1 serie de 8 repeticiones con el 80% de tu 1RM base. 2x8x75% = 2 series de 8 al 75%. Separa con coma lo que va en la misma sesión: 8x80%, 2x8x75%. 4x4 @8 = 4 series de 4 a RPE 8, o sea, te quedan 2 repeticiones (también vale 4x4 rir2); el peso se calcula con tu 1RM. "Intentar récord" = ese día buscas una marca nueva y, si superas tu 1RM base, al terminar te propongo actualizarlo. Los pesos son exactos, sin redondear a discos. Después de la última sesión vuelve a la primera.',
  opts: 'RIR: al entrenar anotas cuántas repeticiones te quedaban en cada serie (y puedes ponerle un RIR objetivo). Peso corporal: para dominadas, fondos y similares; lo que anotas es el lastre. Unilateral: anotas las repeticiones de cada lado. Calentamiento: al entrenar, arriba de tus series aparecen las series de aproximación con su peso, calculadas desde tu primera serie: el primer ejercicio de cada músculo lleva calentamiento completo y, si el músculo ya trabajó antes en la rutina, una sola aproximación. Si tu primera serie es pesada (1 a 5 repeticiones) lleva una aproximación más y más cerca del peso; si es larga (11 o más), una menos. En dominadas y fondos con lastre, primero sin lastre y después con la mitad. Apágalo en los ejercicios donde no lo quieras.',
};
const infoOpen = new Set();
const infoBtn = k => `<button class="info-btn ${infoOpen.has(k) ? 'on' : ''}" data-action="info" data-k="${k}" aria-label="¿Qué es?" aria-expanded="${infoOpen.has(k)}">ⓘ</button>`;
const infoBox = k => (infoOpen.has(k) ? `<p class="info-box">${INFO[k]}</p>` : '');
let routineSort = false;
// Miniatura del video de técnica en Editar rutina: tocarla lo reproduce ahí mismo (sin video: un recuadro vacío)
const thumbOf = g => g.video.replace('videos/', 'videos/thumbs/').replace(/\.mp4$/, '.jpg');
// attrs: lo que hace al tocar el nombre (data-action…); right: botones a la derecha (sin nada, una flecha)
const pickRow = (ex, attrs, title, sub, right = '<span class="chev">›</span>') => `<div class="explore-item pick-item">
    ${exThumb(ex)}
    <button type="button" class="explore-name" ${attrs}><strong>${title}</strong><span class="muted small">${sub}</span></button>
    ${right}</div>`;
const exThumb = ex => { const g = guideFor(ex.name, ex.guide);
  return g && g.video
    ? `<button type="button" class="ex-thumb" data-action="thumb-play" aria-label="Ver el video de ${esc(g.name)}"><video src="${esc(g.video)}" poster="${esc(thumbOf(g))}" muted loop playsinline preload="none"></video><span class="ex-thumb-play" aria-hidden="true"></span></button>`
    : '<span class="ex-thumb none" aria-hidden="true">Sin video</span>'; };   // Rutinas: modo para cambiar el orden (flechas en vez de Editar / Empezar)

// ---------- Progresión por porcentajes o RPE (por ejercicio) ----------
// ex.prog = { text, base, pos }: una línea por sesión, base = 1RM en la unidad del ejercicio, pos = la sesión que toca
// "8x80%" = 1 serie de 8 al 80% · "2x8x75%" = 2 series de 8 al 75% · "4x4 @8" = 4 de 4 a RPE 8 (RIR 2) · "4x4 rir2"
// "intentar récord" = día de marca · "repetir" = se ignora (después de la última sesión vuelve a la primera)
const progCache = new Map();
function parseProg(text) {
  const key = String(text || '');
  if (progCache.has(key)) return progCache.get(key);
  const out = [];
  for (const raw of key.split('\n').map(x => x.trim()).filter(Boolean)) {
    let l = raw.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/×/g, 'x');
    l = l.replace(/^(semana|sesion|dia|s)\s*\d{1,2}\s*[:.)-]?\s*/, '').replace(/^\d{1,2}\s*[:.)-]\s*/, '').replace(/^\d{1,2}\s+(?!x)/, '').trim();
    if (!l) continue;
    if (/^repet/.test(l)) { out.push({ kind: 'skip', raw }); continue; }
    if (/record|maximo|\btest\b|\brm\b/.test(l)) { out.push({ kind: 'record', raw }); continue; }
    const sets = [];
    let ok = true;
    // La coma decimal ("@7,5", "72,5%") no separa bloques
    l = l.replace(/(@\s*\d{1,2}|rpe\s*\d{1,2}|rir\s*\d),5(?!\d)/g, '$1.5').replace(/(\d),(\d+)\s*%/g, '$1.$2%');
    for (const b0 of l.split(/[,;+]|\s+y\s+|\s+luego\s+/)) {
      const b = b0.trim();
      if (!b) continue;
      // "3x3" sin % ni RPE = series con tu peso de trabajo (el mismo en todas las sesiones)
      const fx = b.match(/^(\d{1,2})\s*x\s*(\d{1,2})(?:\s*(?:reps?|repes|repeticiones))?$/);
      if (fx) {
        const n = +fx[1], r = +fx[2];
        if (n < 1 || n > 10 || r < 1 || r > 30) { ok = false; break; }
        for (let k = 0; k < n; k++) sets.push({ r, fixed: true });
        continue;
      }
      const m = b.match(/^(?:(\d{1,2})\s*x\s*)?(\d{1,2})(?:(?:\s*(?:x|al|a)\s*|\s+)(\d{1,3}(?:[.,]\d+)?)\s*%|\s*@\s*(?:rpe\s*)?(\d{1,2}(?:\.5)?)|\s*(?:x\s*)?rpe\s*(\d{1,2}(?:\.5)?)|\s*(?:x\s*)?rir\s*(\d(?:\.5)?))$/);
      if (!m) { ok = false; break; }
      const n = m[1] ? +m[1] : 1, r = +m[2];
      const pct = m[3] != null ? +m[3] : null;
      const rpe = m[4] != null ? +m[4] : m[5] != null ? +m[5] : null;
      const rir = rpe != null ? 10 - rpe : m[6] != null ? +m[6] : null;
      if (n < 1 || n > 10 || r < 1 || r > 30 || (pct != null && (pct < 30 || pct > 110)) || (rir != null && (rir < 0 || rir > 5))) { ok = false; break; }
      for (let k = 0; k < n; k++) sets.push(pct != null ? { r, pct } : { r, rir, ...(rpe != null ? { rpe: true } : {}) });
    }
    out.push(ok && sets.length && sets.length <= 15 ? { kind: 'sets', raw, sets } : { kind: 'bad', raw });
  }
  progCache.set(key, out);
  return out;
}
const progSteps = ex => (ex && ex.prog ? parseProg(ex.prog.text).filter(x => x.kind === 'sets' || x.kind === 'record') : []);
// Peso de una serie de la progresión (exacto, con 1 decimal): % del 1RM, o con RPE el que podrías mover reps + RIR veces
const progW = (base, x) => round1(x.pct != null ? (base * x.pct) / 100 : base * rmPct(x.r + x.rir));
// La sesión que toca hoy (null si no hay progresión)
function progStep(ex) {
  const st = progSteps(ex);
  if (!st.length) return null;
  const at = Math.min(Math.max(ex.prog.pos || 0, 0), st.length - 1);
  return { ...st[at], at, n: st.length };
}
// "80 kg × 8 · 2 series de 75 kg × 8"; sin 1RM base: "8 al 80% · 2 series de 8 al 75%"
function progText(step, base, unit, fw) {
  if (step.kind === 'record') return 'Intentar récord';
  const u = unitShort(unit), one = x => (x.fixed ? (fw ? `${fmtNum(fw)} ${u} × ${x.r}` : `${x.r} reps`) : x.pct != null
    ? (base ? `${fmtNum(progW(base, x))} ${u} × ${x.r}` : `${x.r} al ${fmtNum(x.pct)}%`)
    : `${x.r} ${x.rpe ? `@${fmtNum(10 - x.rir)}` : `RIR ${fmtNum(x.rir)}`}${base ? ` (≈ ${fmtNum(progW(base, x))} ${u})` : ''}`);
  const groups = [];
  for (const x of step.sets) {
    const g = groups[groups.length - 1];
    if (g && g.x.r === x.r && g.x.pct === x.pct && g.x.rir === x.rir && !g.x.fixed === !x.fixed) g.n++; else groups.push({ x, n: 1 });
  }
  return groups.map(g => (g.n > 1 ? `${g.n} series de ${one(g.x)}` : one(g.x))).join(' · ');
}
// 1RM estimado de los últimos 4 meses (para sugerirlo como base), en la unidad del ejercicio
function progRmGuess(ex) {
  if (!ex || ex.unit === 'placas') return null;
  const { unit, points } = progressPoints(ex.id, 120);
  if (!points.length) return null;
  return round1(convertWeight(Math.max(...points.map(p => p.y)), unit, ex.unit));
}
// El entreno toma las series de la sesión que toca: pesos exactos de referencia (en gris) y las repeticiones
function progDraft(dx, ex) {
  const st = progStep(ex);
  if (!st) return dx;
  const base = ex.prog.base > 0 ? ex.prog.base : null, fw = ex.prog.w > 0 ? ex.prog.w : null;
  Object.assign(dx, { progAt: st.at, progN: st.n, ...(base ? { progBase: base } : {}) });
  if (st.kind === 'record') { dx.progRecord = true; return dx; }
  const rows = st.sets, useRir = rows.some(x => x.rir != null);
  if (rows.some(x => x.fixed)) { dx.progFixed = true; if (fw) dx.progW = fw; }
  if (useRir) dx.rir = true;
  for (const k of ['goalSets', 'goalReps', 'goalRepsBy', 'goalRir', 'goalRirBy']) delete dx[k];
  dx.goalSets = rows.length;
  const reps = rows.map(x => String(x.r));
  if (reps.every(x => x === reps[0])) dx.goalReps = reps[0]; else dx.goalRepsBy = reps;
  if (useRir) {
    const rirs = rows.map(x => (x.rir != null ? toField(x.rir) : ''));
    if (rirs.every(x => x === rirs[0])) dx.goalRir = rirs[0]; else dx.goalRirBy = rirs;
  }
  const prev = dx.sets;
  dx.sets = rows.map((x, j) => {
    const p = prev[j] || prev[prev.length - 1] || {};
    const pw = x.fixed ? (fw ? toField(fw) : p.pw) : base ? toField(progW(base, x)) : p.pw;
    return { w: '', r: '', ...(dx.rir ? { rir: '' } : {}), ...(pw ? { pw } : {}), pr: String(x.r),
      ...(x.rir != null ? { prir: toField(x.rir) } : {}), ...(p.pnote ? { pnote: p.pnote } : {}) };
  });
  if (ex.dropset) dx.sets[dx.sets.length - 1].drops = [{ w: '', r: '' }];
  return dx;
}
// Sección "Progresión" en Editar rutina
const exProgOpen = new Set();   // ejercicios con la sección abierta
function progPrevHtml(ex, i) {
  const items = parseProg(ex.prog && ex.prog.text);
  if (!items.length) return '<p class="muted small" style="margin:0">Escribe una línea por sesión para ver aquí los pesos de cada una.</p>';
  const base = ex.prog.base > 0 ? ex.prog.base : null, fw = ex.prog.w > 0 ? ex.prog.w : null, at = (progStep(ex) || {}).at;
  const sets = items.filter(x => x.kind === 'sets').flatMap(x => x.sets);
  let k = -1;
  return items.map(x => {
    if (x.kind === 'bad') return `<div class="exprog-row bad">No entendí: «${esc(x.raw)}»</div>`;
    if (x.kind === 'skip') return '';
    k++;
    return `<button type="button" class="exprog-row${k === at ? ' on' : ''}" data-action="exprog-pos" data-i="${i}" data-k="${k}">
      <span class="exprog-n">${k + 1}</span><span class="grow">${progText(x, base, ex.unit, fw)}</span>${k === at ? '<span class="exprog-today">Toca hoy</span>' : ''}</button>`;
  }).join('') + (!base && sets.some(x => !x.fixed) ? '<p class="muted small" style="margin:0">Pon tu 1RM base para ver los pesos.</p>' : '')
    + (!fw && sets.some(x => x.fixed) ? '<p class="muted small" style="margin:0">Pon tu peso de trabajo para ver los pesos.</p>' : '');
}
// Progresión con peso fijo: mismo peso en todas las sesiones; si completas todas las series pasas a la siguiente,
// y al terminar la última el peso sube (prog.inc) y vuelves a la primera
const PROG_FUERZA = '3x3\n4x3\n5x3\n3x4\n4x4\n5x4\n3x5\n4x5\n5x5';
const progHasFixed = ex => progSteps(ex).some(x => x.kind === 'sets' && x.sets.some(s => s.fixed));
const progHasPct = ex => progSteps(ex).some(x => x.kind === 'sets' && x.sets.some(s => !s.fixed));
const progIncDef = unit => (unit === 'lb' ? 5 : unit === 'placas' ? 1 : 2.5);
const progInc = ex => (ex.prog && ex.prog.inc > 0 ? ex.prog.inc : progIncDef(ex.unit));
// Peso sugerido para empezar: lo más pesado que hiciste 8 veces o más en los últimos 4 meses (unas 2 reps más que 5x5)
function progWGuess(ex) {
  if (!ex) return null;
  const since = Date.now() - 120 * 864e5;
  let best = null;
  for (const w of db.workouts) {
    if (new Date(w.date).getTime() < since || w.deload || w.comeback) continue;
    for (const x of w.exercises) {
      if (x.exerciseId !== ex.id || x.unit === 'placas' && ex.unit !== 'placas') continue;
      for (const s of x.sets) if (s.w != null && (repsMin(s) || 0) >= 8) { const v = round1(convertWeight(s.w, x.unit, ex.unit)); if (best == null || v > best) best = v; }
    }
  }
  return best;
}
function progSection(ex, i) {
  if (!ex.prog && !exProgOpen.has(ex.id)) return `<button class="link small" data-action="exprog-add" data-i="${i}" style="justify-self:start">+ Progresión (3x3 a 5x5, porcentajes o RPE)</button>`;
  const p = ex.prog || {}, u = unitShort(ex.unit), fixed = progHasFixed(ex), pct = progHasPct(ex) || !fixed;
  const guess = pct && progRmGuess(ex), wGuess = fixed && progWGuess(ex);
  return `<div class="exprog">
      <div class="exprog-head"><strong>Progresión</strong>${infoBtn('prog')}</div>
      ${infoBox('prog')}
      ${(p.text || '').trim() !== PROG_FUERZA ? `<button class="link small" data-action="exprog-fuerza" data-i="${i}" style="justify-self:start">Usar la progresión de fuerza 3x3 a 5x5</button>` : ''}
      <textarea data-bind="exprog-text" data-i="${i}" rows="5" placeholder="Una línea por sesión. Ej:&#10;3x3 (mismo peso)&#10;8x80%, 2x8x75%&#10;4x4 @8&#10;intentar récord" aria-label="Progresión: una línea por sesión">${esc(p.text || '')}</textarea>
      ${fixed ? `<div class="exprog-base">
        <label>Peso de trabajo (${u})<input data-bind="exprog-w" data-i="${i}" inputmode="decimal" value="${p.w ? toField(p.w) : ''}" placeholder="–" autocomplete="off" aria-label="Peso de trabajo"></label>
        <label>Al terminar, subir (${u})<input data-bind="exprog-inc" data-i="${i}" inputmode="decimal" value="${toField(progInc(ex))}" autocomplete="off" aria-label="Cuánto sube el peso al terminar la progresión"></label>
        ${wGuess && wGuess !== p.w ? `<button class="link small" data-action="exprog-wguess" data-i="${i}">Usar ${fmtNum(wGuess)} ${u} (lo hiciste 8 veces o más)</button>` : ''}
      </div>
      <p class="muted small" style="margin:0">Elige un peso que puedas hacer unas 8 veces: así llegas al 5x5. Si no completas todas las series de una sesión, la repites.</p>` : ''}
      ${pct ? `<div class="exprog-base">
        <label>1RM base (${u})<input data-bind="exprog-base" data-i="${i}" inputmode="decimal" value="${p.base ? toField(p.base) : ''}" placeholder="–" autocomplete="off" aria-label="1RM base"></label>
        ${guess && guess !== p.base ? `<button class="link small" data-action="exprog-rm" data-i="${i}">Usar mi 1RM estimado: ${fmtNum(guess)} ${u}</button>` : ''}
      </div>` : ''}
      <div class="exprog-prev" data-i="${i}">${progPrevHtml(ex, i)}</div>
      <p class="muted small" style="margin:0">Mientras tengas progresión, las series, repeticiones y pesos de cada entreno salen de aquí. Al terminar el entreno pasa a la siguiente sesión.</p>
      <button class="link small danger-text" data-action="exprog-del" data-i="${i}" style="justify-self:start">Quitar progresión</button>
    </div>`;
}

// "4 × 8-10 · RIR 2 · Dropset · Rest 1:30"
function exSummary(ex) {
  const parts = [];
  if (ex.goalSets && hasRepsBy(ex)) parts.push(`${ex.goalSets} × ${Array.from({ length: ex.goalSets }, (_, j) => repsFor(ex, j) || '–').join(' / ')}`);
  else if (ex.goalSets && ex.goalReps) parts.push(`${ex.goalSets} × ${ex.goalReps}`);
  else if (ex.goalSets) parts.push(plural(ex.goalSets, 'serie'));
  else if (ex.goalReps) parts.push(`${ex.goalReps} reps`);
  if (ex.rir) parts.push(rirText(ex) ? `RIR ${rirText(ex)}` : 'Con RIR');
  else if (ex.goalSets || ex.goalReps) parts.push('Al fallo');
  if (ex.bw) parts.push('Peso corporal');
  if (ex.side) parts.push('Unilateral');
  if (ex.warm === 'never') parts.push('Sin calentamiento');
  { const st = progStep(ex); if (st) parts.push(`Progresión ${st.at + 1}/${st.n}`); }
  if (ex.rest) parts.push(`Descanso ${fmtRest(ex.rest)}`);
  if (ex.unit !== 'kg') parts.push(ex.unit);
  return parts.join(' · ') || 'Toca para configurar';
}

function viewRoutine() {
  const r = curRoutine();
  if (!r) { location.replace('#/rutinas'); return ''; }
  const last = r.exercises.length - 1;
  const blocks = groupsOf(r), blockOf = k => blocks.findIndex(g => g.includes(k));   // ↑↓ mueven el bloque (superset) completo
  const items = r.exercises.map((ex0, i) => {
    const alt = openEx === i && altEdit ? (ex0.alts || []).find(a => a.id === altEdit) : null, ex = alt || ex0;
    return (openEx === i ? `
    <li class="card ex-open">
      ${alt ? `<div class="alt-head muted small">Alternativa de <strong>${esc(ex0.name)}</strong> · la eliges con Cambiar al entrenar</div>` : ''}
      <input class="grow" data-bind="ex-name" data-i="${i}" value="${esc(ex.name)}" aria-label="Nombre del ejercicio">
      <button class="chip" data-action="toggle-unit" data-i="${i}" aria-label="Cambiar unidad">${ex.unit}</button>
      ${alt ? '<span class="grow"></span>' : `<button class="icon" data-action="move" data-i="${i}" data-d="-1" ${blockOf(i) === 0 ? 'disabled' : ''} aria-label="Subir">↑</button>
      <button class="icon" data-action="move" data-i="${i}" data-d="1" ${blockOf(i) === blocks.length - 1 ? 'disabled' : ''} aria-label="Bajar">↓</button>`}
      <button class="icon danger" data-action="del-ex" data-i="${i}" aria-label="${alt ? 'Quitar alternativa' : 'Quitar'}">${TRASH_ICON}</button>
      <div class="ex-goals" aria-label="Objetivo (opcional)">
        <label>Series<input data-bind="ex-goal-sets" data-i="${i}" inputmode="numeric" value="${ex.goalSets || ''}" placeholder="–" autocomplete="off" aria-label="Series objetivo"></label>
        <div class="reps-cell" data-i="${i}">${repsCell(ex, i)}</div>
        <div class="reps-cell rir-cell" data-i="${i}">${rirCell(ex, i)}</div>
        <label>Descanso<input data-bind="ex-rest" data-i="${i}" value="${ex.rest ? fmtRest(ex.rest) : ''}" placeholder="m:ss" autocomplete="off" aria-label="Descanso entre series"></label>
      </div>
      <div class="reps-by-wrap" data-i="${i}">${repsByOn(ex) ? repsByBlock(ex, i) : ''}</div>
      <button class="link small reps-by-toggle" data-action="reps-by" data-i="${i}" ${ex.goalSets >= 2 ? '' : 'hidden'}>${repsByOn(ex) ? 'Usar un solo rango' : 'Distinto por serie'}</button>
      <div class="ex-toggles">
        <button class="chip toggle ${ex.rir ? 'on' : ''}" data-action="toggle-rir" data-i="${i}" aria-pressed="${!!ex.rir}">RIR</button>
        <button class="chip toggle ${ex.bw ? 'on' : ''}" data-action="toggle-bw" data-i="${i}" aria-pressed="${!!ex.bw}" title="Dominadas, dips…: lo que anotas es el lastre">Peso corporal</button>
        <button class="chip toggle ${ex.side ? 'on' : ''}" data-action="toggle-side" data-i="${i}" aria-pressed="${!!ex.side}" title="Búlgara, remo a una mano…: repeticiones de cada lado">Unilateral</button>
        <button class="chip toggle ${ex.warm !== 'never' ? 'on' : ''}" data-action="ex-warm" data-i="${i}" aria-pressed="${ex.warm !== 'never'}" title="Series de aproximación sugeridas al entrenar">Calentamiento</button>
      </div>
      <button class="link small" data-action="info" data-k="opts" style="justify-self:start">${infoOpen.has('opts') ? 'Ocultar' : '¿Qué hace cada opción?'}</button>
      ${infoBox('opts')}
      ${alt ? '' : progSection(ex, i)}
      ${(g => {
        // Elegida por ti o con el mismo nombre: está bien. Conectada por un nombre parecido: puede ser otra
        const sure = g && ((ex.guide && ex.guide !== 'none') || guideKey(g.name) === guideKey(ex.name));
        return `<div class="ex-guide"><span class="muted small">Técnica: ${g ? `<strong>${esc(g.name)}</strong>${sure ? ' ✓' : ''}` : 'sin guía'}</span>
          ${sure ? '' : `<button class="link small" data-action="guide-pick" data-i="${i}">${g ? '¿Es otro? Cambiar' : 'Elegir guía'}</button>`}</div>`;
      })(guideFor(ex.name, ex.guide))}
      ${!alt && (ex.alts || []).length ? `<div class="ex-alts"><span class="muted small">Alternativas (las eliges con Cambiar al entrenar)</span>
        <div class="ex-alts-list">${ex.alts.map(a => `<button class="chip" data-action="alt-open" data-i="${i}" data-id="${a.id}">${esc(a.name)} ›</button>`).join('')}</div></div>` : ''}
      ${i < last && !alt ? `<button class="chip toggle ss-toggle ${ex.ssNext ? 'on' : ''}" data-action="toggle-ss" data-i="${i}" aria-pressed="${!!ex.ssNext}">🔗 ${ex.ssNext ? 'En superset con el siguiente' : 'Hacer superset con el siguiente'}</button>` : ''}
      <button class="btn block ex-done" data-action="ex-close">Listo</button>
    </li>`
    : `
    <li class="card ex-closed" data-action="ex-open" data-i="${i}" role="button" tabindex="0">
      ${exThumb(ex)}
      <div class="grow"><strong>${esc(ex.name) || '(sin nombre)'}</strong>
        ${zoneOf(ex) ? `<span class="ex-zone-chip">${zoneOf(ex)}</span>` : ''}
        <span class="muted small">${exSummary(ex)}</span></div>
      <button class="btn small-btn ex-edit-btn" data-action="ex-open" data-i="${i}">Editar</button>
    </li>`)
    + (i < last && ex0.ssNext ? '<li class="ss-join">🔗 Superset</li>' : ''); }).join('');
  return `${header('Editar rutina', { back: true })}
    <label class="field"><span>Nombre de la rutina</span>
      <input data-bind="routine-name" value="${esc(r.name)}" autocomplete="off">
    </label>
    ${multiGym() && !viewing ? `<div class="field"><span>¿En qué gimnasio la haces?</span>
      <div class="gym-chips">${[['', 'En todos'], ...gymsList().map(g => [g.id, g.name])].map(([id, n]) => { const on = (r.gym || '') === id;
        return `<button class="chip toggle ${on ? 'on' : ''}" data-action="routine-gym" data-id="${id}" aria-pressed="${on}">${esc(n)}</button>`; }).join('')}</div></div>` : ''}
    ${r.exercises.length || viewing ? `<section class="card stack edit-hint" style="margin-top:14px">
      <span class="muted small">Aquí armas la rutina: ejercicios, series y repeticiones. Los pesos de cada serie se anotan al entrenar.</span>
      <button class="btn primary block" data-action="start" data-id="${r.id}" ${r.exercises.length ? '' : 'disabled'}>Empezar rutina</button>
    </section>` : aiCard('rutina')}
    <h2>Ejercicios</h2>
    <ul class="list ex-edit">${items || '<p class="empty">Agrega los ejercicios de esta rutina.</p>'}</ul>
    <button type="button" class="add-ex-field" data-action="explore-list">+ Agregar ejercicio</button>
    <button class="btn block" data-action="share-routine" style="margin-top:32px">Compartir rutina</button>
    <button class="btn block" data-action="dup-routine">Duplicar rutina</button>
    <button class="btn ghost block danger-text" data-action="del-routine">Eliminar rutina</button>
    ${guidePickerHtml()}
    ${exploreSheetHtml()}`;
}

// Agregar un ejercicio que ya está en la rutina: casi siempre se quería hacer otra serie
// Ya está en esta rutina: con el mismo nombre, o con otro nombre y la misma técnica ("Laterales mancuerna" = Elevaciones laterales)
async function okRepeatedEx(name, gid = null) {
  const r = curRoutine(), g = gid ? GUIDE_BY_ID.get(gid) : guideFor(name);
  let k = r.exercises.findIndex(ex => sameName(ex.name, name));
  if (k < 0 && g) k = r.exercises.findIndex(ex => (guideFor(ex.name, ex.guide) || {}).id === g.id);
  if (k < 0) return true;
  const same = sameName(r.exercises[k].name, name) ? '' : ` con la misma técnica (${g.name})`;
  if (await ask(`"${r.exercises[k].name}" ya está en esta rutina${same}.\n\nSi quieres hacer más series, no lo agregues otra vez: cambia el número de Series. Cada serie, con su peso, se anota al entrenar (Empezar rutina).\n\n¿Agregarlo igual?`, 'Agregar igual')) return true;
  openEx = k;   // se abre el que ya estaba, para cambiar sus series
  render();
  return false;
}

// Superset: los ejercicios unidos con el siguiente (ssNext) se hacen juntos, intercalando sus series
function groupsOf(d) {
  const groups = [];
  let g = [];
  d.exercises.forEach((ex, k) => {
    g.push(k);
    if (!ex.ssNext || k === d.exercises.length - 1) { groups.push(g); g = []; }
  });
  return groups;
}
const groupIndex = (groups, pos) => Math.max(0, groups.findIndex(g => g.includes(pos)));
const groupName = (d, g) => g.map(k => d.exercises[k].name).join(' + ');
const letterOf = n => String.fromCharCode(65 + n);   // A, B, C… en un superset

// Entreno libre (sin rutina): eliges cada ejercicio y cuántas series vas a hacer.
// freeAdd = null (cerrado), {} (eligiendo ejercicio) o { name, guide, known } (eligiendo cuántas series)
let freeAdd = null, freeQ = '';
const FREE_REST = 120;   // descanso por defecto de un ejercicio nuevo en el entreno libre

// Tus ejercicios (historial y rutinas), del más reciente al más antiguo, sin repetir
function ownExercises() {
  const seen = new Set(), out = [];
  const add = n => { const k = normText(n.trim()); if (k && !seen.has(k)) { seen.add(k); out.push(n); } };
  for (let i = db.workouts.length - 1; i >= 0; i--) for (const ex of db.workouts[i].exercises) add(ex.name);
  for (const r of db.routines) for (const ex of r.exercises) add(ex.name);
  return out;
}
const freePickBtn = (name, sub, g = '') => pickRow({ name, guide: g || undefined }, `data-action="free-pick" data-name="${esc(name)}" data-g="${g}"`,
  esc(name), esc(sub), '<span class="chev">+</span>');
function freeSuggHtml(q) {
  const own = ownExercises(), text = q.trim();
  if (!text) {
    return own.length ? `<span class="muted small">Recientes</span>${own.slice(0, 6).map(n => freePickBtn(n, 'Ya lo has hecho')).join('')}`
      : '<span class="muted small">Escribe el nombre y elige de la lista. Si no aparece, agrégalo igual.</span>';
  }
  const mine = own.filter(n => normText(n).includes(normText(text))).slice(0, 3);
  const guides = searchGuides(text, 6).filter(g => !mine.some(n => sameName(n, g.name))).slice(0, 6 - mine.length);
  const exact = [...mine, ...guides.map(g => g.name)].some(n => sameName(n, text));
  return mine.map(n => freePickBtn(n, 'Ya lo has hecho')).join('')
    + guides.map(g => freePickBtn(g.name, g.musc, g.id)).join('')
    + (exact ? '' : freePickBtn(text[0].toUpperCase() + text.slice(1), 'Agregar este ejercicio'));
}
function freePickerHtml(d) {
  const fp = freeAdd || {};
  if (fp.name) {
    return `<section class="card stack free-pick">
      <strong>¿Cuántas series de ${esc(fp.name)}?</strong>
      <div class="free-sets">${[1, 2, 3, 4, 5, 6].map(n => `<button class="btn" data-action="free-sets" data-n="${n}">${n}</button>`).join('')}</div>
      ${fp.known ? '' : `<label class="free-unit muted small">Unidad ${unitSelect()}</label>`}
      <span class="muted small">Si después haces más, agregas otra con "+ serie".</span>
      <button class="link small" data-action="free-change" style="justify-self:start">Cambiar ejercicio</button>
    </section>`;
  }
  return `<section class="card stack free-pick">
      <strong>${d.exercises.length ? '¿Qué ejercicio sigue?' : '¿Qué ejercicio vas a hacer?'}</strong>
      <input data-bind="free-q" value="${esc(freeQ)}" placeholder="Ej. press militar" autocomplete="off" aria-label="Nombre del ejercicio">
      <div class="ex-sugg free-sugg">${freeSuggHtml(freeQ)}</div>
      ${d.exercises.length ? '<button class="link small" data-action="free-cancel" style="justify-self:start">Cancelar</button>' : ''}
    </section>`;
}
async function startFree() {
  if (db.draft && !await ask(`Tienes un entrenamiento de "${db.draft.routineName}" sin guardar. ¿Descartarlo y empezar uno nuevo?`, 'Descartar y empezar')) return;
  setTimer(null);
  await maybeComeback();
  db.draft = { free: true, routineId: null, routineName: 'Entreno libre', start: new Date().toISOString(), timer: null, gym: curGym(), exercises: [] };
  if (!deloadOn() && comebackOn()) db.draft.comeback = COMEBACK_N - db.body.comeback.left + 1;
  freeAdd = null; freeQ = '';
  save();
  go('#/entrenar');
}
function addFreeExercise(n) {
  const d = cur(), fp = freeAdd;
  if (!d || !fp || !fp.name) return;
  const found = findExercise(fp.name), id = found ? found.id : uid();
  if (d.exercises.some(e => e.exerciseId === id)) { notice(`"${fp.name}" ya está en este entrenamiento.`); return; }
  const sel = $app.querySelector('.free-pick select[name="unit"]');
  if (sel) lastUnit = sel.value;
  const rir = !!(found && found.rir);
  const sets = prefillSets(lastFor(id, beforeIndex(d), null, draftGym(d)), rir, n).slice(0, n);
  // El que estabas haciendo queda con ✓ si anotaste algo
  const prev = d.exercises[d.pos || 0];
  if (prev && (d.touched || {})[prev.exerciseId] && !(d.done ||= []).includes(prev.exerciseId)) d.done.push(prev.exerciseId);
  d.exercises.push({
    exerciseId: id, name: found ? found.name : fp.name, unit: found ? found.unit : lastUnit,
    rest: (found && found.rest) || FREE_REST, rir, extra: true,
    ...(fp.guide ? { guide: fp.guide } : {}),
    sets,
  });
  if (d.comeback) comebackEx(d, d.exercises[d.exercises.length - 1]);
  d.pos = d.exercises.length - 1;
  freeAdd = null; freeQ = '';
  save(); render();
  window.scrollTo(0, 0);
}

function viewWorkout() {
  const d = cur();
  if (!d) { location.replace(isEditing() ? '#/historial' : '#/rutinas'); return ''; }
  // Entreno libre recién empezado: primero se elige el ejercicio
  if (!d.exercises.length) {
    return `${header(d.routineName, { back: true, sub: `Duración ${elapsedClock(d.start)}` })}
      ${freePickerHtml(d)}
      <div class="actions"><button class="btn ghost block danger-text" data-action="discard">Descartar entrenamiento</button></div>`;
  }
  const editing = !!d.editOf;
  const before = beforeIndex(d);

  // Un bloque a la vez (un ejercicio, o varios si van en superset): d.pos es un ejercicio del bloque en pantalla
  // y d.done los ejercicios que ya pasaste con "Siguiente"
  const groups = groupsOf(d);
  d.pos = Math.min(Math.max(d.pos || 0, 0), d.exercises.length - 1);
  d.done = d.done || [];
  const gi = groupIndex(groups, d.pos), group = groups[gi], isLast = gi === groups.length - 1;
  const ridOf = ex => (ex.extra ? null : d.routineId);
  const dg = draftGym(d);
  const noCmp = d.deload || d.comeback;   // descarga o vuelta de una pausa: no se compara con tus marcas
  const bests = new Map(group.map(k => [k, noCmp ? [] : bestSets(d.exercises[k].exerciseId, before, d.exercises[k].unit, ridOf(d.exercises[k]), dg, d.exercises[k].machine || '')]));
  const dropBests = new Map(group.map(k => [k, noCmp ? [] : bestDrops(d.exercises[k].exerciseId, before, d.exercises[k].unit, ridOf(d.exercises[k]), dg, d.exercises[k].machine || '')]));

  // "↓ drop" solo en ejercicios marcados como Dropset en la rutina (o que ya tienen bajadas, al editar uno guardado)
  // Fila de una serie, con sus bajadas de dropset debajo (label: "1", o "A1" en un superset)
  // Debajo de cada serie: tu mejor marca, "+ nota" (o la nota que escribiste) y la nota de la vez pasada
  const bestLine = (b, drop = false, noUnit = false) => (b ? `<div class="set-ref${drop ? ' drop-ref' : ''}"><span>Mejor: ${bestText(b, noUnit ? '' : b.unit)}</span></div>` : '');
  const setFoot = (ex, i, s, j, best, label) => {
    const open = !!s.note || setNoteOpen === `${i}-${j}`;
    return `${open ? `<input class="set-note-in" data-bind="snote" data-i="${i}" data-j="${j}" value="${esc(s.note || '')}" maxlength="140" placeholder="Nota de esta serie (ej. me dolió el codo)" aria-label="Nota de la serie ${label}">` : ''}
      ${s.pnote ? `<p class="set-prev-note">La vez pasada: ${esc(s.pnote)}</p>` : ''}
      ${videoUp[`${i}-${j}`] != null ? `<p class="set-video up" data-video-up="${i}-${j}">Subiendo video… ${Math.round(videoUp[`${i}-${j}`] * 100)}%</p>`
        : s.video ? `<button class="set-video" data-action="video-open" data-i="${i}" data-j="${j}">${PLAY_ICON}Ver video de la serie</button>` : ''}`;
  };
  // Opciones de una serie (⋮): nota, bajada (dropset) y borrar
  const setMenu = (s, i, j, label) => (setMenuOpen === `${i}-${j}` ? `<div class="set-pop-wrap">
      <div class="set-pop-back" data-action="set-menu-close"></div>
      <div class="set-pop" role="menu" aria-label="Opciones de la serie ${label}">
        ${s.note && s.note.trim() ? `<button class="set-pop-item" role="menuitem" data-action="set-note-del" data-i="${i}" data-j="${j}">Quitar nota</button>`
          : `<button class="set-pop-item" role="menuitem" data-action="set-note" data-i="${i}" data-j="${j}">Agregar nota</button>`}
        <button class="set-pop-item" role="menuitem" data-action="add-drop" data-i="${i}" data-j="${j}">${(s.drops || []).some(x => !x.rp) ? 'Agregar otro dropset' : 'Agregar dropset'}</button>
        ${(s.drops || []).some(x => !x.rp) ? `<button class="set-pop-item" role="menuitem" data-action="del-drop" data-i="${i}" data-j="${j}" data-k="${s.drops.map(x => !x.rp).lastIndexOf(true)}">Quitar dropset</button>` : ''}
        <button class="set-pop-item" role="menuitem" data-action="add-rp" data-i="${i}" data-j="${j}">${(s.drops || []).some(x => x.rp) ? 'Agregar otro rest pause' : 'Agregar rest pause'}</button>
        ${(s.drops || []).some(x => x.rp) ? `<button class="set-pop-item" role="menuitem" data-action="del-drop" data-i="${i}" data-j="${j}" data-k="${s.drops.map(x => !!x.rp).lastIndexOf(true)}">Quitar rest pause</button>` : ''}
        ${editing ? '' : `<button class="set-pop-item" role="menuitem" data-action="set-video" data-i="${i}" data-j="${j}">${s.video ? 'Cambiar video' : 'Subir video'}</button>`}
        <button class="set-pop-item danger" role="menuitem" data-action="del-set" data-i="${i}" data-j="${j}">${TRASH_ICON}Borrar serie</button>
      </div>
    </div>` : '');
  // Título de la columna del peso con la unidad (null = va "Peso" y la unidad en cada fila)
  const headUnit = list => {
    const rir = !!list[0].rir, side = !!list[0].side, u = list[0].unit;
    if (list.some(x => !!x.rir !== rir || !!x.side !== side || x.unit !== u)) return null;
    return u === 'placas' ? 'Placas' : list.every(isBwEx) ? `Lastre ${u}` : u;
  };
  const grpOf = i => (groups.find(g => g.includes(i)) || [i]).map(k => d.exercises[k]);
  // badge: en un superset, la letra de color (va junto a los ⋮)
  const setRow = (ex, i, s, j, label, badge = '') => {
    const uInHead = !!headUnit(grpOf(i)), noU = !ex.side && uInHead;
    const best = bests.get(i);
    const dots = `${badge}<button class="set-dots${setMenuOpen === `${i}-${j}` ? ' on' : ''}" data-action="set-menu" data-i="${i}" data-j="${j}" aria-label="Opciones de la serie ${label}" aria-expanded="${setMenuOpen === `${i}-${j}`}">⋮</button>`;
    const rpW = bwEff(s, lastreEx(ex)).w;
    // Unilateral: izquierda y derecha en vez de "× repeticiones"
    const dReps = (x, k, what) => (ex.side
      ? `<input inputmode="numeric" enterkeyhint="next" data-bind="dr" data-i="${i}" data-j="${j}" data-k="${k}" value="${esc(x.r)}" placeholder="${esc(x.pr || 'izq')}" aria-label="Repeticiones izquierda ${what} ${k + 1} de la serie ${label}">
        <input inputmode="numeric" enterkeyhint="next" data-bind="dr2" data-i="${i}" data-j="${j}" data-k="${k}" value="${esc(x.r2 ?? '')}" placeholder="${esc(x.pr2 ?? x.pr ?? 'der')}" aria-label="Repeticiones derecha ${what} ${k + 1} de la serie ${label}">`
      : `${noU ? '' : `<span class="u">${unitShort(ex.unit)}</span>`}
        <span class="x">×</span>
        <input inputmode="numeric" enterkeyhint="next" data-bind="dr" data-i="${i}" data-j="${j}" data-k="${k}" value="${esc(x.r)}" placeholder="${esc(x.pr || 'reps')}" aria-label="Repeticiones ${what} ${k + 1} de la serie ${label}">`);
    const drops = (s.drops || []).map((x, k) => x.rp ? `
      <div class="set drop rp ${ex.side ? 'side' : ''} ${ex.rir ? 'has-rir' : ''} ${noU ? 'no-u' : ''}">
        <span class="n">RP</span>
        <span class="rp-w" data-rpw="${i}-${j}">${rpW !== '' ? esc(rpW) : '–'}</span>
        ${dReps(x, k, 'rest pause')}
        ${ex.rir ? '<span></span>' : ''}
        <span class="mark-cell" data-mark="${i}-${j}-${k}" data-action="mark-why" data-key="${i}-${j}-${k}">${markSpan(dropCmp({ ...x, w: rpW }, ex, (dropBests.get(i)[j] || [])[dKey(x, k)]))}</span>
      </div>
      ${whyPop(`${i}-${j}-${k}`, liveSet({ ...x, w: rpW }, { ...ex, rir: false }), (dropBests.get(i)[j] || [])[dKey(x, k)], ex)}
      ${bestLine((dropBests.get(i)[j] || [])[dKey(x, k)], true, uInHead)}` : `
      <div class="set drop ${ex.side ? 'side' : ''} ${ex.rir ? 'has-rir' : ''} ${noU ? 'no-u' : ''}">
        <span class="n">↓</span>
        <input inputmode="decimal" enterkeyhint="next" data-bind="dw" data-i="${i}" data-j="${j}" data-k="${k}" value="${esc(x.w)}" placeholder="${esc(x.pw || ex.unit)}" aria-label="Peso bajada ${k + 1} de la serie ${label}">
        ${dReps(x, k, 'bajada')}
        ${ex.rir ? '<span></span>' : ''}
        <span class="mark-cell" data-mark="${i}-${j}-${k}" data-action="mark-why" data-key="${i}-${j}-${k}">${markSpan(dropCmp(x, ex, (dropBests.get(i)[j] || [])[k]))}</span>
      </div>
      ${whyPop(`${i}-${j}-${k}`, liveSet(x, { ...ex, rir: false }), (dropBests.get(i)[j] || [])[k], ex)}
      ${bestLine((dropBests.get(i)[j] || [])[k], true, uInHead)}`).join('');
    const wPh = s.pw || (lastreEx(ex) ? '0' : ex.unit);   // vacía: la unidad (kg, lb o placas)
    const rPh = (pr, side) => repsFor(ex, j) || pr || side;
    if (ex.side) return `
      <div class="set side ${ex.rir ? 'has-rir' : ''}">
        <span class="n">${dots}</span>
        <input inputmode="decimal" enterkeyhint="next" data-bind="w" data-i="${i}" data-j="${j}" value="${esc(s.w)}" placeholder="${esc(wPh)}" aria-label="${ex.unit === 'placas' ? 'Placas' : isBwEx(ex) ? 'Lastre' : 'Peso'} serie ${label}">
        <input inputmode="numeric" enterkeyhint="next" data-bind="r" data-i="${i}" data-j="${j}" value="${esc(s.r)}" placeholder="${esc(rPh(s.pr, 'izq'))}" aria-label="Repeticiones izquierda serie ${label}">
        <input inputmode="numeric" enterkeyhint="next" data-bind="r2" data-i="${i}" data-j="${j}" value="${esc(s.r2 ?? '')}" placeholder="${esc(rPh(s.pr2 ?? s.pr, 'der'))}" aria-label="Repeticiones derecha serie ${label}">
        ${ex.rir ? `<input class="rir" inputmode="numeric" enterkeyhint="next" data-bind="rir" data-i="${i}" data-j="${j}" value="${esc(s.rir ?? '')}" placeholder="${esc(rirFor(ex, j) || s.prir || 'RIR')}" aria-label="RIR serie ${label}">` : ''}
        <span class="mark-cell" data-mark="${i}-${j}" data-action="mark-why" data-key="${i}-${j}">${markSpan(liveCmp(s, ex, best[j]))}</span>
      </div>
      ${whyPop(`${i}-${j}`, liveSet(s, ex), best[j], ex)}
      ${bestLine(best[j], false, uInHead)}
      ${setMenu(s, i, j, label)}
      ${drops}
      ${setFoot(ex, i, s, j, best, label)}`;
    return `
      <div class="set ${ex.rir ? 'has-rir' : ''} ${noU ? 'no-u' : ''}">
        <span class="n">${dots}</span>
        <input inputmode="decimal" enterkeyhint="next" data-bind="w" data-i="${i}" data-j="${j}" value="${esc(s.w)}" placeholder="${esc(wPh)}" aria-label="${ex.unit === 'placas' ? 'Placas' : isBwEx(ex) ? 'Lastre' : 'Peso'} serie ${label}">
        ${noU ? '' : `<span class="u">${unitShort(ex.unit)}</span>`}
        <span class="x">×</span>
        <input inputmode="numeric" enterkeyhint="next" data-bind="r" data-i="${i}" data-j="${j}" value="${esc(s.r)}" placeholder="${esc(repsFor(ex, j) || s.pr || 'reps')}" aria-label="Repeticiones serie ${label}">
        ${ex.rir ? `<input class="rir" inputmode="numeric" enterkeyhint="next" data-bind="rir" data-i="${i}" data-j="${j}" value="${esc(s.rir ?? '')}" placeholder="${esc(rirFor(ex, j) || s.prir || 'RIR')}" aria-label="RIR serie ${label}">` : ''}
        <span class="mark-cell" data-mark="${i}-${j}" data-action="mark-why" data-key="${i}-${j}">${markSpan(liveCmp(s, ex, best[j]))}</span>
      </div>
      ${whyPop(`${i}-${j}`, liveSet(s, ex), best[j], ex)}
      ${bestLine(best[j], false, uInHead)}
      ${setMenu(s, i, j, label)}
      ${drops}
      ${setFoot(ex, i, s, j, best, label)}`;
  };

  // Objetivo de la rutina (si tiene), aviso para subir el peso, nota y "Primera vez"
  const exInfo = (ex, i, compact = false) => {
    let hint = '';
    if (!editing && ex.progAt != null) {
      const u = unitShort(ex.unit);
      hint = ex.progFixed
        ? `<p class="prog-line"><strong>Progresión · sesión ${ex.progAt + 1} de ${ex.progN}</strong>${ex.progW ? ` · peso de trabajo ${fmtNum(ex.progW)} ${u}` : ''}</p>
          <p class="goal-hint">${ex.progW ? `Completa todas las series con ${fmtNum(ex.progW)} ${u} para pasar a la siguiente sesión.` : 'Pon tu peso de trabajo en Editar rutina.'}</p>`
        : `<p class="prog-line"><strong>Progresión · sesión ${ex.progAt + 1} de ${ex.progN}</strong>${ex.progBase ? ` · 1RM base ${fmtNum(ex.progBase)} ${u}` : ''}</p>
        ${ex.progRecord ? `<p class="goal-hint">Hoy toca intentar un récord.${ex.progBase ? ' Si superas tu 1RM base, al terminar te propongo actualizarlo.' : ''}</p>`
          : !ex.progBase ? '<p class="goal-hint">Pon tu 1RM base en Editar rutina para ver los pesos de la progresión.</p>' : ''}`;
    } else if (!editing && !noCmp && (ex.goalReps || hasRepsBy(ex))) {
      const prev = lastFor(ex.exerciseId, before, ridOf(ex), dg, ex.machine || '');
      const done = prev ? prev.ex.sets.filter(x => x.w != null) : [];
      const topOf = j => (repsFor(ex, j) ? rangeTop(repsFor(ex, j)) : Infinity);
      if (done.length && done.length >= (ex.goalSets || 1) && done.every((x, j) => (repsMin(x) || 0) >= topOf(j))) {
        hint = hasRepsBy(ex)
          ? '<p class="goal-hint">💡 La última vez llegaste al tope del rango en todas las series: prueba subir el peso.</p>'
          : `<p class="goal-hint">💡 La última vez llegaste a ${rangeTop(ex.goalReps)} repeticiones en todas las series: prueba subir el peso.</p>`;
      }
    }
    return `${hint}
      ${noteHtml(ex.exerciseId, i)}
      ${compact || noCmp || bests.get(i).length ? '' : '<p class="prev">Primera vez</p>'}`;
  };
  // Historial al entrenar: los últimos 5 entrenos; "Ver más" muestra 10 más cada vez
  const historyHtml = ex => {
    // Solo los entrenos en la misma máquina (la principal o la otra que elegiste en Cambiar)
    const all = historyFor(ex.exerciseId, d.editOf).filter(({ ex: pex }) => (pex.machine || '') === (ex.machine || '')), n = histShown.get(ex.exerciseId) || HIST_FIRST;
    if (!all.length) return `<p class="muted">${ex.machine ? `Aún no hay historial en ${esc(machineName(ex.exerciseId, ex.machine))}.` : 'Aún no hay historial de este ejercicio.'}</p>`;
    return all.slice(0, n).map(({ w, ex: pex }) => `
      <div class="hist-item">
        <div class="muted">${fmtDate(w.date)}${w.routineName ? ` · ${esc(w.routineName)}` : ''}${multiGym() ? ` · ${esc(gymName(gymOf(w)))}` : ''}${pex.machine ? ` · ${esc(machineName(pex.exerciseId, pex.machine))}` : ''}</div>
        ${setsChips(pex)}
      </div>`).join('')
      + (all.length > n || n > HIST_FIRST ? `<div class="hist-btns">
        ${all.length > n ? `<button class="btn ghost hist-more" data-action="hist-more" data-id="${esc(ex.exerciseId)}">Ver más (${all.length - n})</button>` : ''}
        ${n > HIST_FIRST ? `<button class="btn ghost hist-less" data-action="hist-less" data-id="${esc(ex.exerciseId)}">Ver menos</button>` : ''}
      </div>` : '');
  };
  // pre: letra del ejercicio en un superset ("A "), para saber de cuál es cada descanso
  const restBtn = (i, pre = '') => (!editing && d.exercises[i].rest
    ? `<button class="btn ghost" data-action="rest" data-i="${i}" data-rest="${i}" data-pre="${pre}">Descanso ${pre}${fmtRest(d.exercises[i].rest)}</button>` : '');
  const dropBadge = () => '';
  // Técnica: ícono de video (deja más espacio para el nombre del ejercicio)
  const techBtn = i => `<button class="btn small-btn tech-btn" data-action="guide-view" data-i="${i}" aria-label="Ver técnica" title="Técnica">${VIDEO_ICON}</button>`;
  const exTitle = (ex, label) => `<div class="ex-title"><strong>${label}</strong></div>`;
  // El músculo va en una pestaña que sale del borde de arriba de la tarjeta (sale de la guía de técnica; sin guía no aparece)
  const muscleTab = list => { const z = [...new Set(list.map(zoneOf).filter(Boolean))].join(' · ');
    return z ? `<span class="ex-tab">${z}</span>` : ''; };
  const swapBtn = i => (editing ? '' : `<button class="btn small-btn swap-btn" data-action="swap-open" data-i="${i}">Cambiar</button>`);

  // En un superset con y sin RIR las columnas no calzan: ahí van sin títulos
  const setHead = list => {
    const rir = !!list[0].rir, side = !!list[0].side;
    if (list.some(x => !!x.rir !== rir || !!x.side !== side)) return '';
    const hu = headUnit(list);
    if (side) return `<div class="set set-head side${rir ? ' has-rir' : ''}"><span></span><span>${hu || `Peso ${unitShort(list[0].unit)}`}</span><span>Izq</span><span>Der</span>
      ${rir ? `<span class="rir-h">RIR${infoBtn('rir')}</span>` : ''}<span></span></div>${rir ? infoBox('rir') : ''}`;
    return `<div class="set set-head${rir ? ' has-rir' : ''}${hu ? ' no-u' : ''}"><span></span><span>${hu || 'Peso'}</span>${hu ? '' : '<span></span>'}<span></span><span>Repeticiones</span>
      ${rir ? `<span class="rir-h">RIR${infoBtn('rir')}</span>` : ''}<span></span></div>${rir ? infoBox('rir') : ''}`;
  };
  const exerciseBlock = (ex, i) => {
    const open = openHistory.has(ex.exerciseId);
    const tab = muscleTab([ex]);
    return `<section class="card${tab ? ' has-tab' : ''}" data-ex="${i}">${tab}
      <div class="ex-head">${exTitle(ex, `${esc(ex.name)}${ex.machine ? ` <span class="machine-tag">${esc(machineName(ex.exerciseId, ex.machine))}</span>` : ''}`)}${dropBadge(ex)}${swapBtn(i)}${techBtn(i)}</div>
      ${exInfo(ex, i)}
      ${editing ? '' : `<p class="warm-line" data-warm="${i}">${warmLine(d, i)}</p>`}
      <div class="sets">${setHead([ex])}${ex.sets.map((st, j) => setRow(ex, i, st, j, j + 1)).join('')}</div>
      <div class="ex-actions">
        <button class="btn ghost" data-action="add-set" data-i="${i}">+ serie</button>
        ${restBtn(i)}
        <button class="btn ghost ${open ? 'on' : ''}" data-action="toggle-history" data-i="${i}">Historial ${open ? '▴' : '▾'}</button>
        ${ex.extra ? `<button class="btn ghost danger-text" data-action="del-extra" data-i="${i}">Quitar ejercicio</button>` : ''}
      </div>
      ${open ? `<div class="hist">${historyHtml(ex)}</div>` : ''}
    </section>`;
  };

  // Superset: A1, B1, A2, B2… en una sola tarjeta; cada ejercicio tiene su propio Rest (haces A, descansas, haces B…)
  const supersetBlock = idx => {
    const rounds = Math.max(...idx.map(k => d.exercises[k].sets.length));
    const letter = n => `<span class="ss-letter l${n % 3}">${letterOf(n)}</span>`;   // A, B… del mismo color arriba y en cada fila
    let rows = '';
    for (let j = 0; j < rounds; j++) {
      rows += `<div class="ss-round"><div class="ss-round-title">Vuelta ${j + 1}</div>${idx.map((k, n) => {
        const ex = d.exercises[k], st = ex.sets[j];
        return st ? setRow(ex, k, st, j, `${letterOf(n)}${j + 1}`, letter(n)) : '';
      }).join('')}</div>`;
    }
    const open = idx.some(k => openHistory.has(d.exercises[k].exerciseId));
    const tab = muscleTab(idx.map(k => d.exercises[k]));
    return `<section class="card superset${tab ? ' has-tab' : ''}" data-ex="${idx[0]}">${tab}
      <div class="ss-tag">Superset · alterna una serie de cada uno</div>
      ${idx.map((k, n) => `<div class="ss-ex">
        <div class="ss-line">${letter(n)}<strong class="grow">${esc(d.exercises[k].name)}${d.exercises[k].machine ? ` <span class="machine-tag">${esc(machineName(d.exercises[k].exerciseId, d.exercises[k].machine))}</span>` : ''}</strong>${dropBadge(d.exercises[k])}${swapBtn(k)}${techBtn(k)}</div>
        ${exInfo(d.exercises[k], k, true)}
        ${editing ? '' : `<p class="warm-line" data-warm="${k}">${warmLine(d, k)}</p>`}
      </div>`).join('')}
      <div class="sets">${setHead(idx.map(k => d.exercises[k]))}${rows}</div>
      <div class="ex-actions">
        <button class="btn ghost" data-action="add-round" data-i="${idx[0]}">+ vuelta</button>
        ${(k => (k == null ? '' : restBtn(k)))(idx.slice().reverse().find(k => d.exercises[k].rest))}
        <button class="btn ghost ${open ? 'on' : ''}" data-action="toggle-history" data-i="${idx[0]}" data-group="1">Historial ${open ? '▴' : '▾'}</button>
      </div>
      ${open ? idx.map((k, n) => `<div class="hist"><strong>${letterOf(n)} · ${esc(d.exercises[k].name)}</strong>${historyHtml(d.exercises[k])}</div>`).join('') : ''}
    </section>`;
  };

  // Fila con todos los bloques para saltar a cualquiera (✓ = ya lo pasaste)
  const steps = `<nav class="steps" aria-label="Ejercicios">${groups.map((g, k) => {
    const done = g.every(x => d.done.includes(d.exercises[x].exerciseId));
    return `<button class="step ${k === gi ? 'on' : ''} ${done ? 'done' : ''}" data-action="go-ex" data-i="${g[0]}"
      ${k === gi ? 'aria-current="step"' : ''}>${done ? '✓ ' : ''}${g.length > 1 ? '🔗 ' : ''}${esc(groupName(d, g))}</button>`;
  }).join('')}
  </nav>`;
  const nav = `<div class="step-nav">
      <button class="btn" data-action="prev-ex" ${gi === 0 ? 'disabled' : ''}>‹ Anterior</button>
      ${isLast
        ? (editing ? '<button class="btn primary" data-action="save-edit">Guardar cambios</button>'
                   : '<button class="btn primary" data-action="finish">Terminar y guardar</button>')
        : `<button class="btn primary" data-action="next-ex">Siguiente: ${esc(groupName(d, groups[gi + 1]))} ›</button>`}
    </div>`;

  const title = editing ? `Editar · ${d.routineName}` : d.routineName;
  // Entrenando: cuánto llevas (se actualiza solo). Editando uno guardado: su fecha
  return `${header(title, { back: true, sub: `Ejercicio ${gi + 1} de ${groups.length} · ${editing ? fmtDate(d.start) : `Duración ${elapsedClock(d.start)}`}` })}
    ${steps}
    ${d.deload ? '<p class="deload-tag">Semana de descarga · la mitad de las series y 10% menos de peso</p>' : ''}
    ${d.comeback ? `<p class="deload-tag">Volviendo de una pausa · entreno ${d.comeback} de ${COMEBACK_N}: sin comparar con tus marcas, y lo que no has hecho desde la pausa viene con 15% menos de peso</p>` : ''}
    ${group.length > 1 ? supersetBlock(group) : exerciseBlock(d.exercises[group[0]], group[0])}
    ${editing ? '' : '<div id="quizcard" class="quiz card" hidden></div>'}
    ${d.free && isLast ? (freeAdd ? freePickerHtml(d) : '<button class="btn block free-more" data-action="free-open">+ Otro ejercicio</button>') : ''}
    ${d.free && freeAdd ? '' : nav}
    ${isLast ? `
    ${d.free ? '' : '<button type="button" class="add-ex-field" data-action="explore-list" data-for="entreno">+ Agregar ejercicio</button>'}
    <div class="actions">
      ${editing
        ? '<button class="btn ghost block" data-action="back">Cancelar</button>'
        : '<button class="btn ghost block danger-text" data-action="discard">Descartar entrenamiento</button>'}
    </div>` : ''}
    ${guideView != null ? guideViewHtml() : ''}
    ${guidePickerHtml()}
    ${swapSheetHtml()}
    ${exploreSheetHtml()}
    ${editing ? '' : `<div id="restbar" class="restbar" hidden>
      <span class="rb-text"></span>
      <button class="btn rest-plus" data-action="rest-add">+30 s</button>
      <button class="icon" data-action="rest-stop" aria-label="Cerrar descanso">✕</button>
    </div>`}`;
}

// ---------- Historial (calendario) ----------
let histMonth = null;   // { y, m } del mes a la vista (m de 0 a 11)
let histDay = null;     // día elegido 'AAAA-MM-DD' (null = todo el mes)
const dayKeyOf = date => {
  const d = new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const monthName = (y, m) => { const t = new Date(y, m, 1).toLocaleDateString('es', { month: 'long', year: 'numeric' }); return t[0].toUpperCase() + t.slice(1); };

const sessionCard = w => `
  <a class="card" href="#/sesion/${w.id}">
    <div class="grow">
      <strong>${esc(w.routineName)}</strong>
      <span class="muted">${fmtDate(w.date)} · ${plural(w.exercises.length, 'ejercicio')} · ${plural(setsCount(w), 'serie')}${w.durationSec ? ` · ${fmtDuration(w.durationSec)}` : ''}</span>
    </div>
    <span class="chev">›</span>
  </a>`;

function viewHistory() {
  const now = new Date();
  if (!histMonth) histMonth = { y: now.getFullYear(), m: now.getMonth() };
  const { y, m } = histMonth;

  // Entrenamientos por día
  const byDay = new Map();
  for (const w of db.workouts) {
    const k = dayKeyOf(w.date);
    if (!byDay.has(k)) byDay.set(k, []);
    byDay.get(k).push(w);
  }

  // Cuadrícula del mes: la semana parte el lunes
  const first = new Date(y, m, 1), daysInMonth = new Date(y, m + 1, 0).getDate();
  const lead = (first.getDay() + 6) % 7;
  const today = todayKey();
  const cells = [];
  for (let k = 0; k < lead; k++) cells.push('<span class="cal-cell empty"></span>');
  for (let d = 1; d <= daysInMonth; d++) {
    const key = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const n = (byDay.get(key) || []).length, pl = plannedRoutine(key);
    const planned = !n && pl && key >= today, missed = !n && pl && key < today && (!db.plan || key >= db.plan.start);
    const cls = ['cal-cell', n ? 'trained' : '', planned ? 'planned' : '', missed ? 'missed' : '', key === today ? 'today' : '', key === histDay ? 'selected' : ''].join(' ');
    cells.push(`<button class="${cls}" data-action="hist-day" data-date="${key}" aria-label="${d}${n ? `, ${plural(n, 'entrenamiento')}` : ''}">
      ${d}${n > 1 ? `<small>${n}</small>` : ''}</button>`);
  }

  const monthKey = `${y}-${String(m + 1).padStart(2, '0')}`;
  const monthWorkouts = db.workouts.filter(w => dayKeyOf(w.date).startsWith(monthKey)).reverse();
  const shown = histDay ? (byDay.get(histDay) || []).slice().reverse() : monthWorkouts;
  const title = histDay
    ? new Date(`${histDay}T12:00:00`).toLocaleDateString('es', { weekday: 'long', day: 'numeric', month: 'long' })
    : `${plural(monthWorkouts.length, 'entrenamiento')} en ${new Date(y, m, 1).toLocaleDateString('es', { month: 'long' })}`;
  const isCurrent = y === now.getFullYear() && m === now.getMonth();

  return `${header('Entreno', {})}${entrenoTabs('historial')}
    <section class="card cal">
      <div class="cal-head">
        <button class="icon" data-action="hist-month" data-d="-1" aria-label="Mes anterior">‹</button>
        <strong>${monthName(y, m)}</strong>
        <button class="icon" data-action="hist-month" data-d="1" ${isCurrent && !db.plan ? 'disabled' : ''} aria-label="Mes siguiente">›</button>
      </div>
      <div class="cal-grid cal-week">${['L', 'M', 'M', 'J', 'V', 'S', 'D'].map(d => `<span>${d}</span>`).join('')}</div>
      <div class="cal-grid">${cells.join('')}</div>
      ${db.plan ? '<div class="cal-legend muted small"><span class="lg trained"></span>Entrenaste <span class="lg planned"></span>Te toca <span class="lg missed"></span>No hecho</div>' : ''}
    </section>
    <h2 class="hist-title">${title}${histDay ? ' <button class="link" data-action="hist-day" data-date="">Ver todo el mes</button>' : ''}</h2>
    ${histDay && plannedRoutine(histDay) !== undefined ? `<p class="muted plan-day-note">${plannedRoutine(histDay) ? `Según tu plan, ese día toca <strong>${esc(plannedRoutine(histDay).name)}</strong>` : 'Según tu plan, ese día es de descanso'}</p>` : ''}
    ${shown.map(sessionCard).join('') || `<p class="empty">${histDay ? (histDay > todayKey() ? 'Todavía no llega ese día.' : 'Ese día no entrenaste.') : 'No hay entrenamientos este mes.'}</p>`}`;
}

// ---------- Cuenta ----------
function viewAuth(mode) {
  const reg = mode === 'registro';
  return `<div class="auth">
    <h1><img class="auth-logo" src="icons/logo-full.png" alt="Desdel"></h1>
    <p class="muted">Entrena. Anota. Supera.</p>
    ${localStorage.getItem(PENDING_IMPORT) ? `<p class="auth-note">Abriste un link de Desdel. ${reg ? 'Crea tu cuenta' : 'Inicia sesión'} y se agrega automáticamente.</p>` : ''}
    ${readLegacy() ? `<p class="auth-note">Tienes rutinas guardadas en este celular. Al ${reg ? 'crear tu cuenta' : 'iniciar sesión'} se suben a tu cuenta automáticamente.</p>` : ''}
    <form class="auth-form" data-form="${reg ? 'register' : 'login'}" novalidate>
      <label class="field"><span>Correo</span>
        <input name="email" type="email" autocomplete="email" inputmode="email" required>
      </label>
      ${reg ? `<label class="field"><span>Nombre de usuario</span>
        <input name="username" autocomplete="nickname" maxlength="30" required>
      </label>` : ''}
      ${reg ? `<div class="reg-optional">
        <div class="two-fields">
          <label class="field"><span>Año nacim. (opcional)</span>
            <input name="birth" inputmode="numeric" placeholder="ej. 1998" autocomplete="bday-year" aria-label="Año de nacimiento">
          </label>
          <label class="field"><span>Estatura (opcional)</span>
            <div class="add-row" style="margin-top:0"><input name="height" inputmode="numeric" placeholder="ej. 175" autocomplete="off" aria-label="Estatura en cm"><span class="unit-label">cm</span></div>
          </label>
        </div>
        <div class="field"><span>Sexo (opcional)</span>
          <div class="per-choice">
            <label><input type="radio" name="sex" value="h"> Hombre</label>
            <label><input type="radio" name="sex" value="m"> Mujer</label>
          </div>
        </div>
      </div>` : ''}
      <label class="field"><span>Contraseña${reg ? ' (mínimo 6 caracteres)' : ''}</span>
        <input name="password" type="password" autocomplete="${reg ? 'new-password' : 'current-password'}" required>
      </label>
      ${reg ? '<p class="muted small" style="margin:0">Se usan para calcular tu FFMI y tus kcal objetivo. Puedes cambiarlos después en ⚙️ Cuenta.</p>' : ''}
      <p class="auth-error" hidden></p>
      <button class="btn primary block">${reg ? 'Crear cuenta' : 'Entrar'}</button>
    </form>
    ${reg ? '' : '<button class="btn ghost block" data-action="reset-pass">¿Olvidaste tu contraseña?</button>'}
    <p class="auth-switch">${reg
      ? '¿Ya tienes cuenta? <a href="#/login">Inicia sesión</a>'
      : '¿No tienes cuenta? <a href="#/registro">Crear cuenta</a>'}</p>
  </div>`;
}

function syncHtml() {
  if (!hasUnsynced()) return '<span class="ok">Todo guardado en la nube</span>';
  return navigator.onLine
    ? '⏳ Guardando en la nube…'
    : '⏳ Sin internet: tus cambios se subirán cuando vuelva la conexión.';
}
const paintSync = () => { const el = $app.querySelector('[data-sync]'); if (el) el.innerHTML = syncHtml(); };

const IG_USER = 'desdel.app';   // cuenta de Instagram de Desdel (para las ideas por DM)
// Cuenta: un menú corto por grupos; cada fila abre su pantalla (#/cuenta/datos, /clave, /gimnasios, /descarga, /quiz, /coach)
const acctRow = (label, { href = '', action = '', value = '', on = false, ext = false } = {}) => {
  const inner = `<span class="grow">${label}</span>${value ? `<span class="acct-val ${on ? 'on' : ''}">${value}</span>` : ''}<span class="chev" aria-hidden="true">›</span>`;
  return action ? `<button class="acct-row" data-action="${action}">${inner}</button>`
    : `<a class="acct-row" href="${href}"${ext ? ' target="_blank" rel="noopener"' : ''}>${inner}</a>`;
};
function viewAccount() {
  const sub = routeParts()[1];
  if (sub === 'datos') return viewAcctData();
  if (sub === 'clave') return viewAcctPassword();
  if (sub === 'gimnasios') return viewAcctGyms();
  if (sub === 'descarga') return viewAcctDeload();
  if (sub === 'quiz') return viewAcctQuiz();
  if (sub === 'coach') return viewAcctCoach();
  if (sub === 'avisos') return viewAcctPush();
  const admin = (probeAdmin(), localStorage.getItem(adminKey()) === '1');
  return `${header('Cuenta', { back: true })}
    <h2>Tu perfil</h2>
    <section class="card acct-group">
      ${acctRow('Mis datos', { href: '#/cuenta/datos', value: esc(user.username || '') })}
      ${acctRow('Cambiar contraseña', { href: '#/cuenta/clave' })}
      ${acctRow('Notificaciones', { href: '#/cuenta/avisos', value: pushState() === 'on' ? 'Activadas' : 'Desactivadas', on: pushState() === 'on' })}
    </section>

    <h2>Entrenamiento</h2>
    <section class="card acct-group">
      ${acctRow('Gimnasios', { href: '#/cuenta/gimnasios', value: multiGym() ? esc(gymsList().find(g => g.id === curGym())?.name || '') : '' })}
      ${acctRow('Semana de descarga', { href: '#/cuenta/descarga', value: deloadOn() ? 'Activada' : '', on: deloadOn() })}
      ${acctRow('Quiz entre series', { href: '#/cuenta/quiz', value: quizOn() ? 'Activado' : 'Desactivado', on: quizOn() })}
    </section>

    <h2>Coach</h2>
    <section class="card acct-group">
      ${acctRow('Modo coach', { href: '#/cuenta/coach', value: coachOn() ? 'Activado' : 'Desactivado', on: coachOn() })}
      ${coachOn() ? acctRow('Mis atletas', { href: '#/alumnos' }) : ''}
      ${admin ? acctRow('Estadísticas de Desdel', { href: '#/estadisticas' }) : ''}
    </section>

    <h2>Tus datos</h2>
    <section class="card acct-group">
      ${acctRow('Descargar mi historial (Excel)', { action: 'export-excel' })}
    </section>

    <h2>Ayuda</h2>
    <section class="card acct-group">
      ${acctRow('Ver tutorial', { action: 'tour-open' })}
      ${acctRow('Volver a mostrar los consejos', { action: 'tips-reset' })}
      ${acctRow('Sugerir una idea', { href: `https://ig.me/m/${IG_USER}`, value: 'Instagram', ext: true })}
    </section>

    <p class="muted small acct-sync" data-sync>${syncHtml()}</p>
    <button class="btn ghost block danger-text" data-action="logout" style="margin-top:16px">Cerrar sesión</button>
    <div class="account-foot">
      <a href="privacidad.html" target="_blank" rel="noopener">Política de privacidad</a>
      <a href="#/eliminar-cuenta">Eliminar mi cuenta</a>
    </div>`;
}
function viewAcctData() {
  const bd = db.body;
  return `${header('Mis datos', { back: true })}
    <form class="stack card" data-form="profile" novalidate>
      <label class="field"><span>Correo</span>
        <input class="readonly" value="${esc(user.email)}" readonly tabindex="-1" aria-label="Correo (no se puede cambiar)">
      </label>
      <label class="field"><span>Nombre de usuario</span>
        <input name="username" value="${esc(user.username)}" maxlength="30" autocomplete="nickname">
      </label>
      <div class="two-fields">
        <label class="field"><span>Año de nacimiento</span>
          <input name="birth" inputmode="numeric" value="${bd.birthYear || ''}" placeholder="ej. 1998" autocomplete="bday-year" aria-label="Año de nacimiento">
        </label>
        <label class="field"><span>Estatura</span>
          <div class="add-row" style="margin-top:0"><input name="height" inputmode="numeric" value="${bd.heightCm || ''}" placeholder="ej. 175" autocomplete="off" aria-label="Estatura en cm"><span class="unit-label">cm</span></div>
        </label>
      </div>
      <div class="field"><span>Sexo</span>
        <div class="per-choice">
          <label><input type="radio" name="sex" value="h" ${bd.sex === 'h' ? 'checked' : ''}> Hombre</label>
          <label><input type="radio" name="sex" value="m" ${bd.sex === 'm' ? 'checked' : ''}> Mujer</label>
        </div>
      </div>
      <p class="muted small" style="margin:0">Se usan para calcular tu FFMI (Cuerpo → % Grasa) y tus kcal objetivo (Nutrición).</p>
      <p class="form-msg" hidden></p>
      <button class="btn primary block">Guardar cambios</button>
    </form>
    <p class="muted hint">Tus datos se guardan en tu cuenta. Inicia sesión con el mismo correo en otro teléfono para verlos.</p>`;
}
function viewAcctPassword() {
  return `${header('Cambiar contraseña', { back: true })}
    <form class="stack card" data-form="password" novalidate>
      <label class="field"><span>Contraseña actual</span>
        <input name="current" type="password" autocomplete="current-password">
      </label>
      <label class="field"><span>Nueva contraseña (mínimo 6 caracteres)</span>
        <input name="next" type="password" autocomplete="new-password">
      </label>
      <p class="form-msg" hidden></p>
      <button class="btn primary block">Cambiar contraseña</button>
    </form>`;
}
function viewAcctGyms() {
  return `${header('Gimnasios', { back: true })}
    <section class="card stack gyms-card">
      <span class="muted small">¿Entrenas en más de un gimnasio? Agrégalo: en máquinas y poleas tus pesos y marcas se separan por gimnasio. Con barra, mancuernas y peso corporal siguen juntos. Si una máquina no se separa, ponle "máquina" en el nombre.</span>
      ${gymsList().map(g => `<div class="gym-item">
        <div class="gym-row">
          <input data-bind="gym-name" data-id="${g.id}" value="${esc(g.name)}" maxlength="40" autocomplete="off" aria-label="Nombre del gimnasio">
          ${g.id === curGym() ? '<span class="badge on">Aquí</span>' : `<button class="btn small-btn" data-action="gym-set" data-id="${g.id}">Estoy aquí</button>`}
          ${multiGym() ? `<button class="icon small danger" data-action="gym-del" data-id="${g.id}" aria-label="Eliminar ${esc(g.name)}">${TRASH_ICON}</button>` : ''}
        </div>
      </div>`).join('')}
      <button class="btn block" data-action="gym-add" style="margin-top:0">+ Agregar gimnasio</button>
    </section>`;
}
function viewAcctDeload() {
  return `${header('Semana de descarga', { back: true })}
    <section class="card stack deload-acct">
      ${deloadOn() ? `<p class="muted" style="margin:0"><strong>Activada.</strong> Esta semana entrenas con la mitad de las series y 10% menos de peso. El lunes vuelves a lo normal.</p>
      <button class="btn block" data-action="deload-off" style="margin-top:0">Terminarla</button>`
      : `<p class="muted" style="margin:0">Una semana suave para recuperarte: mismas rutinas, la mitad de las series y 10% menos de peso. Se termina sola el lunes. Desdel te la sugiere cuando llevas ${DELOAD_WEEKS} semanas seguidas, pero puedes activarla cuando quieras.</p>
      <button class="btn block" data-action="deload-set" style="margin-top:0">Activar semana de descarga</button>`}
    </section>`;
}
function viewAcctQuiz() {
  return `${header('Quiz entre series', { back: true })}
    <section class="card stack">
      <div class="quiz-set"><span class="muted">Preguntas cortas de entrenamiento, nutrición y salud mientras descansas.</span>
        <button class="chip toggle ${quizOn() ? 'on' : ''}" data-action="quiz-toggle" aria-pressed="${quizOn()}">${quizOn() ? 'Activado' : 'Desactivado'}</button></div>
      ${quizState().n ? `<span class="muted small">${quizName()}: llevas ${quizState().ok || 0} de ${quizState().n} correctas</span>` : ''}
    </section>`;
}
function viewAcctCoach() {
  return `${header('Modo coach', { back: true })}
    <section class="card stack">
      <div class="quiz-set"><span class="muted">Sigue a tus atletas: ve sus entrenos, peso, medidas, nutrición y fotos, y cambia sus rutinas.</span>
        <button class="chip toggle ${coachOn() ? 'on' : ''}" data-action="${coachOn() ? 'coach-off' : 'coach-on'}" aria-pressed="${coachOn()}">${coachOn() ? 'Activado' : 'Desactivado'}</button></div>
      ${coachOn() ? '<a class="btn block center" href="#/alumnos" style="margin-top:0">Mis atletas</a>' : ''}
    </section>`;
}

// Eliminar la cuenta: explica qué se borra, ofrece descargar el historial y pide la contraseña
function viewDeleteAccount() {
  const plan = coachPlan && !coachPlan.trial && coachPlan.until > Date.now();
  return `${header('Eliminar cuenta', { back: true })}
    <section class="card stack del-card">
      <strong>Se borra todo y no se puede recuperar</strong>
      <ul class="del-list">
        <li>Tu cuenta (correo y contraseña)</li>
        <li>Rutinas, entrenamientos, récords y notas</li>
        <li>Peso, medidas, fotos de progreso, sueño, agua y dietas</li>
        <li>Videos de técnica, tus chats y tu perfil para gymbros</li>
        <li>El vínculo con tu coach${coachOn() ? ' y con tus atletas' : ''}</li>
      </ul>
      ${plan ? '<p class="del-warn">Tienes un plan de coach pagado: se pierde al eliminar la cuenta.</p>' : ''}
      ${students.length ? `<p class="del-warn">Tus ${plural(students.length, 'atleta')} dejan de estar vinculados contigo.</p>` : ''}
    </section>
    <section class="card stack" style="margin-top:12px">
      <span class="muted small">¿Quieres guardar tu historial antes? Descárgalo en un Excel.</span>
      <button class="btn block" data-action="export-excel" style="margin-top:0">Descargar mi historial (Excel)</button>
    </section>
    <form class="stack card" data-form="delete-account" novalidate style="margin-top:12px">
      <label class="field"><span>Escribe tu contraseña para confirmar</span>
        <input name="password" type="password" autocomplete="current-password">
      </label>
      <p class="form-msg" hidden></p>
      <button class="btn block del-btn">Eliminar mi cuenta para siempre</button>
    </form>
    <p class="muted hint">¿Prefieres solo dejar de usar Desdel? Puedes <strong>cerrar sesión</strong> y tus datos quedan guardados.</p>`;
}
async function submitDeleteAccount(f) {
  const pw = f.elements.password.value;
  if (!pw) return formMsg(f, 'Escribe tu contraseña.');
  if (!await dialog('¿Eliminar tu cuenta y todos tus datos para siempre?\n\nNo se puede deshacer.', { ok: 'Eliminar', cancel: 'Cancelar', danger: true })) return;
  const btn = f.querySelector('button');
  try {
    await busy(btn, 'Revisando…', () => withTimeout(cloud.reauth(pw)));
  } catch (e) {
    return formMsg(f, e && (e.code === 'auth/invalid-credential' || e.code === 'auth/wrong-password') ? 'La contraseña no es correcta.' : authError(e));
  }
  // Desde aquí no se sube nada más a la nube (si no, se volverían a crear datos recién borrados)
  const uid = user.uid;
  keepScreenOn(false); stopListening(); stopSocial(); setTimer(null);
  user = null;
  btn.disabled = true; btn.textContent = 'Eliminando… no cierres la app';
  try {
    await cloud.deleteAccount();
  } catch (e) {
    notice('No se pudo eliminar la cuenta (¿sin internet?). Tus datos siguen guardados: vuelve a intentarlo.');
    setTimeout(() => location.reload(), 2500);
    return;
  }
  for (const k of Object.keys(localStorage)) if (k.includes(uid)) localStorage.removeItem(k);
  location.replace('#/');
  setTimeout(() => notice('Tu cuenta y todos tus datos se eliminaron. Gracias por usar Desdel.'), 300);
}

const formMsgOr = (f, text) => (f.querySelector('.form-msg') ? formMsg(f, text) : notice(text));

// Muestra un mensaje bajo un formulario (error en rojo o confirmación en verde)
function formMsg(f, text, ok = false) {
  const p = f.querySelector('.form-msg');
  p.textContent = text;
  p.classList.toggle('ok', ok);
  p.hidden = false;
}

// Algunas acciones necesitan internet; si no hay respuesta en 12 s se da por perdida
const withTimeout = p => Promise.race([p, new Promise((_, rej) =>
  setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'auth/network-request-failed' })), 12000))]);

async function busy(btn, text, fn) {
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = text;
  try { return await fn(); } finally { btn.disabled = false; btn.textContent = old; }
}

async function saveProfileData(f) {
  const name = f.elements.username.value.trim();
  const hText = f.elements.height.value.trim(), h = num(hText), sex = f.elements.sex.value;
  if (!name) return formMsg(f, 'Escribe un nombre de usuario.');
  if (hText && (h == null || h < 100 || h > 250)) return formMsg(f, 'Escribe tu estatura en cm (ej. 175) o déjala vacía.');
  const yText = f.elements.birth.value.trim(), year = num(yText), now = new Date().getFullYear();
  if (yText && (year == null || year < now - 100 || year > now - 10)) return formMsg(f, 'Escribe tu año de nacimiento (ej. 1998) o déjalo vacío.');
  if (hText) db.body.heightCm = Math.round(h); else delete db.body.heightCm;
  if (yText) db.body.birthYear = Math.round(year); else delete db.body.birthYear;
  if (sex) db.body.sex = sex;
  save();
  if (name !== user.username) {
    try {
      await busy(f.querySelector('.btn.primary'), 'Guardando…', () => withTimeout(cloud.updateUsername(user.uid, name)));
      user.username = name;
    } catch (e) {
      render();
      return formMsg($app.querySelector('[data-form="profile"]'), authError(e));
    }
  }
  render();
  formMsg($app.querySelector('[data-form="profile"]'), 'Datos guardados', true);
}

async function submitPassword(f) {
  const current = f.elements.current.value, next = f.elements.next.value;
  if (!current) return formMsg(f, 'Escribe tu contraseña actual.');
  if (next.length < 6) return formMsg(f, 'La nueva contraseña debe tener al menos 6 caracteres.');
  if (next === current) return formMsg(f, 'La nueva contraseña es igual a la actual.');
  try {
    await busy(f.querySelector('button'), 'Cambiando…', () => withTimeout(cloud.changePassword(current, next)));
    f.reset();
    formMsg(f, 'Contraseña cambiada. Úsala la próxima vez que inicies sesión.', true);
  } catch (e) {
    formMsg(f, e && (e.code === 'auth/invalid-credential' || e.code === 'auth/wrong-password')
      ? 'La contraseña actual no es correcta.' : authError(e));
  }
}

// ---------- Compartir rutinas ----------
// Códigos de 6 caracteres sin letras que se confunden (0/O, 1/I)
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from(crypto.getRandomValues(new Uint32Array(6)), n => CODE_CHARS[n % CODE_CHARS.length]).join('');
const fmtCode = c => `${c.slice(0, 3)}-${c.slice(3)}`;
const normCode = s => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
let importOpen = false;   // formulario "Importar con código" visible

// Link que abre Desdel y agrega la rutina (?r=CÓDIGO)
const PENDING_IMPORT = 'desdel-importar';
const shareLink = code => `${location.origin}${location.pathname}?r=${code}`;
const shareText = ({ name, code, kind }) => kind === 'program'
  ? `Te comparto el split "${name}" en Desdel 📅\n\nTócalo para usarlo:\n${shareLink(code)}\n\n` +
    `Si no se abre, copia este código, abre Desdel y en Rutinas toca "Pegar código": ${fmtCode(code)}`
  : kind === 'diet'
  ? `Te comparto la dieta "${name}" en Desdel 🥗\n\nTócalo para agregarla:\n${shareLink(code)}\n\n` +
    `Si no se abre, copia este código, abre Desdel y en Nutrición → Mis dietas toca "Pegar código": ${fmtCode(code)}`
  : `Te comparto mi rutina "${name}" en Desdel 💪\n\nTócalo para agregarla:\n${shareLink(code)}\n\n` +
    `Si no se abre, copia este código, abre Desdel y en Rutinas toca "Pegar código": ${fmtCode(code)}`;

// Sube lo compartido con un código nuevo (si el código ya existe se prueba otro)
const routinePayload = r => ({ name: r.name, exercises: r.exercises.map(ex => ({ name: ex.name, unit: ex.unit, rest: ex.rest || 0, rir: !!ex.rir, ...planFields(ex) })) });

// Se comparten las comidas con sus cantidades y los alimentos propios que usa (los de la base ya los tiene todo el mundo)
// Peso por unidad de un alimento (lo que hace que "1 marraqueta" sean 100 g)
const unitInfo = f => Object.fromEntries(['unitG', 'unitLabel', 'view', 'uw', 'unitName'].filter(k => f[k] != null).map(k => [k, f[k]]));
function dietPayload(d) {
  const foods = new Map();
  const meals = d.meals.map(m => ({
    name: m.name,
    items: m.items.filter(it => foodById(it.foodId)).map(it => {
      const f = foodById(it.foodId);
      if (!f.base) foods.set(f.id, { id: f.id, name: f.name, kcal: f.kcal, p: f.p, c: f.c, f: f.f, ...(isUnit(f) ? { per: 'unit' } : {}), ...unitInfo(f) });
      return it.n != null ? { foodId: it.foodId, n: it.n } : { foodId: it.foodId, g: it.g || 0 };
    }),
  }));
  return { name: d.name, meals, foods: [...foods.values()] };
}

// Formulario "Importar rutina con código"
async function importRoutine(f) {
  await busy(f.querySelector('button'), 'Buscando…',
    () => importByCode(normCode(f.elements.code.value), text => formMsg(f, text), f.dataset.kind));
}

// Se abrió un link de rutina compartida: se importa apenas haya sesión
async function importFromLink() {
  const code = localStorage.getItem(PENDING_IMPORT);
  if (!code) return;
  localStorage.removeItem(PENDING_IMPORT);
  await importByCode(code, text => notice(text));
}

async function importByCode(code, showError, kind = '') {
  if (code.length !== 6) return showError('El código tiene 6 caracteres (ej. K7P-9XQ).');
  let data;
  try {
    data = await withTimeout(cloud.getShared(code));
  } catch (e) {
    return showError(e.code === 'auth/network-request-failed' || !navigator.onLine
      ? 'Se necesita internet para importar.' : 'No se pudo buscar el código. Intenta de nuevo.');
  }
  if (!data || !(data.routine || data.diet || data.program)) {
    let inv = null;
    try { inv = await withTimeout(cloud.getInvite(code)); } catch (e) { /* sin internet: se avisa abajo */ }
    if (inv) return addGymbro(code, inv, showError);
    let cc = null;
    try { cc = await withTimeout(cloud.getCoachCode(code)); } catch (e) { /* sin internet: se avisa abajo */ }
    if (cc) return linkCoach(code, cc, showError);
    return showError(kind === 'gymbro' ? 'No existe ningún gymbro con ese código.'
      : kind === 'rutina' ? 'No existe ninguna rutina con ese código.'
      : kind === 'dieta' ? 'No existe ninguna dieta con ese código.'
      : 'No existe ninguna rutina, dieta, gymbro ni coach con ese código.');
  }
  if (data.diet) return importDiet(data);
  if (data.program) return useSharedProgram(data.program, data.ownerName);
  importRoutineData(data);
}

async function importRoutineData(data) {
  const r = data.routine;
  const repeated = db.routines.some(x => sameName(x.name, r.name))
    ? `\n\nYa tienes una rutina llamada "${r.name}"; se agregará otra.` : '';
  if (!await ask(`¿Agregar la rutina "${r.name}"${data.ownerName ? ` de ${data.ownerName}` : ''} (${plural(r.exercises.length, 'ejercicio')})?${repeated}`)) return;
  // Si ya tienes un ejercicio con el mismo nombre, se usa ese para mantener tu historial
  const used = new Set();
  const routine = {
    id: uid(),
    name: r.name,
    exercises: r.exercises.map(ex => {
      const found = findExercise(ex.name);
      const mine = found && !used.has(found.id) ? found : null;
      if (mine) used.add(mine.id);
      return { id: mine ? mine.id : uid(), name: mine ? mine.name : ex.name, unit: mine ? mine.unit : ex.unit, rest: ex.rest || 0, rir: !!ex.rir, ...planFields(ex) };
    }),
  };
  db.routines.push(routine);
  importOpen = false;
  save();
  go('#/rutina/' + routine.id);
}

// Calorías de una dieta compartida (con los alimentos que trae)
function sharedDietKcal(d) {
  const sharedFood = id => (d.foods || []).find(x => x.id === id) || BASE_BY_ID.get(id);
  return d.meals.reduce((sum, m) => sum + m.items.reduce((a, it) => {
    const f = sharedFood(it.foodId);
    if (!f) return a;
    const k = f.per === 'unit' ? (it.g || 0) : (it.n != null && f.unitG ? it.n * f.unitG : it.g || 0) / 100;
    return a + f.kcal * k;
  }, 0), 0);
}

async function importDiet(data) {
  const d = data.diet, from = data.ownerName || '';
  const kcal = sharedDietKcal(d);
  const repeated = N().diets.some(x => sameName(x.name, d.name)) ? `\n\nYa tienes una dieta llamada "${d.name}"; se agregará otra.` : '';
  if (!await ask(`¿Agregar la dieta "${d.name}"${from ? ` de ${from}` : ''} (${plural(d.meals.length, 'comida')}, ${fmtKcal(kcal)} kcal)?${repeated}`)) return;
  // Alimentos propios de quien la compartió: si ya tienes uno igual (mismo nombre y macros) se usa el tuyo; si no, se crea
  const ids = new Map();
  for (const f of d.foods || []) {
    const same = N().foods.find(x => sameName(x.name, f.name) && x.kcal === f.kcal && x.p === f.p && x.c === f.c && x.f === f.f && isUnit(x) === (f.per === 'unit'));
    if (same) { if (f.unitG && !same.unitG && !isUnit(same)) Object.assign(same, unitInfo(f)); ids.set(f.id, same.id); continue; }
    const taken = N().foods.some(x => sameName(x.name, f.name));
    const food = { id: uid(), name: taken ? `${f.name} (${from || 'compartido'})` : f.name, kcal: f.kcal, p: f.p, c: f.c, f: f.f, ...(f.per === 'unit' ? { per: 'unit' } : {}), ...unitInfo(f) };
    N().foods.push(food);
    ids.set(f.id, food.id);
  }
  const diet = {
    id: uid(),
    name: d.name,
    meals: d.meals.map(m => ({
      id: uid(),
      name: m.name,
      items: m.items.map(it => ({ ...it, foodId: ids.get(it.foodId) || it.foodId })).filter(it => foodById(it.foodId)).map(it => {
        const fd = foodById(it.foodId), src = (d.foods || []).find(x => (ids.get(x.id) || x.id) === it.foodId);
        if (it.n == null || fd.unitG || isUnit(fd) || !(src && src.unitG)) return it;
        const { n, ...rest } = it;
        return { ...rest, g: Math.round(n * src.unitG) };
      }),
    })),
  };
  N().diets.push(diet);
  if (!N().activeDietId) N().activeDietId = diet.id;
  importOpen = false;
  save();
  go('#/dieta/' + diet.id);
}

const logoImg = '<img class="auth-logo" src="icons/logo-full.png" alt="Desdel">';

// En iPhone los links siempre se abren en Safari (no en la app instalada), así que se copia el código para pegarlo en la app
let handoffCode = null, handoffGymbro = false, handoffCoach = false;
// Navegador dentro de otra app (no deja instalar): { app, url } mientras se muestra el aviso
let inApp = null;
function viewInApp() {
  const chrome = inApp.android ? 'Chrome' : 'Safari';
  const u = new URL(inApp.url);
  const intent = `intent://${u.host}${u.pathname}${u.search}#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(inApp.url)};end`;
  return `<div class="auth handoff">${logoImg}
    <p><strong>Estás viendo Desdel dentro de ${esc(inApp.app)}</strong></p>
    <p class="muted" style="margin:0">Desde aquí no se puede instalar. Ábrela en <strong>${chrome}</strong>:</p>
    ${inApp.android ? `<a class="btn primary block center" href="${esc(intent)}">Abrir en Chrome</a>` : ''}
    <ol class="handoff-steps">
      ${inApp.android
        ? `<li>Si no se abre, toca <strong>⋮</strong> arriba a la derecha.</li>
           <li>Elige <strong>Abrir en Chrome</strong>.</li>
           <li>En Chrome toca <strong>⋮</strong> → <strong>Instalar app</strong> (o <strong>Agregar a la pantalla principal</strong>).</li>`
        : `<li>Toca <strong>⋯</strong> arriba a la derecha.</li>
           <li>Elige <strong>Abrir en navegador externo</strong>.</li>
           <li>En Safari toca <strong>Compartir</strong> → <strong>Agregar a inicio</strong>.</li>`}
    </ol>
    <button class="btn block" data-action="inapp-copy">Copiar link</button>
    <p class="muted small" style="margin:0;text-align:center">Si no encuentras el botón, copia el link y pégalo en ${chrome}.</p>
    <button class="btn ghost block" data-action="inapp-stay">Seguir aquí igual</button>
  </div>`;
}
function viewHandoff() {
  return `<div class="auth handoff">${logoImg}
    <p><strong>${handoffCoach ? 'Tu coach te invitó a Desdel 💪' : handoffGymbro ? 'Te invitaron a ser gymbro en Desdel 💪' : 'Te compartieron una rutina o una dieta'}</strong></p>
    <div class="code">${fmtCode(handoffCode)}</div>
    <button class="btn primary block" data-action="handoff-copy">📋 Copiar código</button>
    <ol class="handoff-steps">
      <li>Toca <strong>Copiar código</strong>.</li>
      <li>Abre <strong>Desdel</strong> desde tu pantalla de inicio.</li>
      <li>${handoffCoach ? 'En <strong>Mensajes → Tengo coach</strong> (el ícono de arriba a la derecha en Inicio)' : handoffGymbro ? 'En <strong>Mensajes → Agregar gymbro</strong> (el ícono de arriba a la derecha en Inicio)' : 'En <strong>Rutinas</strong> o en <strong>Nutrición → Mis dietas</strong>'} toca <strong>📋 Pegar código</strong>.</li>
    </ol>
    <p class="muted small">¿Todavía no tienes Desdel instalada? En Safari toca Compartir <span aria-hidden="true">⬆️</span> → <strong>Agregar a pantalla de inicio</strong>, ábrela desde ahí y pega el código.</p>
    <button class="btn ghost block" data-action="handoff-here">Seguir aquí en Safari</button>
  </div>`;
}
function viewStatus() {
  if (status === 'booting') return `<div class="auth">${logoImg}<p class="muted">Cargando…</p></div>`;
  if (status === 'load-error') {
    return `<div class="auth">${logoImg}
      <p>No se pudieron descargar tus datos.</p>
      <p class="muted">La primera vez en este teléfono se necesita internet.</p>
      <button class="btn primary block" data-action="retry">Reintentar</button>
      <button class="btn ghost block" data-action="logout">Cerrar sesión</button></div>`;
  }
  return `<div class="auth">${logoImg}
    <p>No se pudo abrir Desdel.</p>
    <p class="muted">Revisa tu conexión a internet y vuelve a abrir la app.</p>
    <button class="btn primary block" data-action="reload">Reintentar</button></div>`;
}

function viewSession(id) {
  const k = db.workouts.findIndex(x => x.id === id);
  const w = db.workouts[k];
  if (!w) { location.replace('#/historial'); return ''; }

  // Cada serie comparada con la mejor serie de esa posición en los entrenamientos anteriores
  const blocks = w.exercises.map((ex, ei) => {
    const best = w.deload || w.comeback ? [] : bestSets(ex.exerciseId, k, ex.unit, w.routineId, gymOf(w), ex.machine || '');
    const count = { up: 0, eq: 0, down: 0 };
    const chips = ex.sets.map((s, j) => {
      const c = best[j] ? cmpSet({ ...s, unit: ex.unit, bw: bwFor(ex, w.date) }, best[j]) : null;
      if (c != null) count[c > 0 ? 'up' : c < 0 ? 'down' : 'eq']++;
      return `<span>${setText(s, ex.unit)} ${markSpan(c)}${setNoteChip(s)}${s.video ? `<button class="chip-video" data-action="video-open" data-wid="${w.id}" data-e="${ei}" data-j="${j}" aria-label="Ver video de la serie ${j + 1}">${PLAY_ICON}</button>` : ''}</span>`;
    }).join('');
    const tally = w.deload ? '<span class="muted">Descarga</span>' : w.comeback ? '<span class="muted">Volviendo de una pausa</span>' : !best.length ? '<span class="muted">Primera vez</span>'
      : ['up', 'eq', 'down'].filter(k => count[k]).map(k => `<span class="mark ${k}">${count[k]} ${TREND_ICON[k]}</span>`).join(' ')
        || '<span class="muted">Sin series para comparar</span>';
    return `<section class="card">
      <div class="ex-link">
        <a href="#/ejercicio/${encodeURIComponent(ex.exerciseId)}">${nameChev(ex.name)}</a>
        <span class="tally">${tally}</span>
      </div>
      <div class="sets-list">${chips}</div>
    </section>`;
  }).join('');

  const summary = sessionKg(w) ? sessionHero(w) : `
    <section class="card summary">
      ${justFinished === id ? '<strong class="saved">¡Entrenamiento guardado!</strong>' : ''}
      ${w.durationSec ? `<div>Duración total: <strong>${fmtDuration(w.durationSec)}</strong></div>` : ''}
    </section>`;

  // Entreno libre: se puede guardar como rutina (justo al terminar se ofrece; después, un botón chico)
  const asRoutine = !w.free || w.routineId || saveAsDone === w.id ? ''
    : justFinished === id || saveAsOpen === id ? `<form class="card stack" data-form="save-as-routine" data-id="${w.id}">
        <strong>¿Guardar estos ejercicios como rutina?</strong>
        <span class="muted small">La próxima vez la empiezas con un toque y te muestra lo que hiciste hoy.</span>
        <input name="title" value="" placeholder="Nombre (ej. Pecho y hombros)" autocomplete="off" required aria-label="Nombre de la rutina">
        <button class="btn primary block">Guardar como rutina</button>
        <button type="button" class="link small" data-action="saveas-no" data-id="${w.id}" style="justify-self:start">No, gracias</button>
      </form>`
    : `<button class="btn block" data-action="saveas-open" data-id="${w.id}" style="margin:0 0 10px">Guardar como rutina</button>`;
  return `${header(w.routineName, { back: true, sub: `${fmtLongDate(w.date)}${multiGym() ? ` · ${gymName(gymOf(w))}` : ''}` })}
    ${summary}
    ${coachCommentHtml(w)}
    ${asRoutine}
    ${(gs => (gs.length ? `<section class="card pr-card sum-recs"><strong class="rec-title">🔥 ${gs.length === 1 ? 'Récord en 1 ejercicio' : `Récords en ${gs.length} ejercicios`}</strong>
      ${gs.map(o => `<div class="rec-row"><span><b>${esc(o.name)}</b><small class="muted">${serieTxt(o.sns) || plural(o.n, 'serie récord', 'series récord')}</small></span><span>${prRight(o)}</span></div>`).join('')}
      <span class="muted small">Récord = superar tu mejor 1ª serie (en cualquier rutina), o tu mejor 2ª, 3ª… serie en esta rutina.${prsSent && prsSent.id === w.id ? ' Se lo avisamos a tus gymbros.' : ''}</span></section>` : ''))(prGroups(w))}
    ${viewing ? '' : `<div class="sum-share"><button class="btn primary" data-action="share-story" data-id="${w.id}">Compartir en historia</button><button class="btn" data-action="share-workout" data-id="${w.id}">Enviar a un gymbro</button></div>`}
    ${blocks ? `<p class="legend-line muted small sum-legend"><span class="mark up">${TREND_ICON.up}</span> superaste · <span class="mark eq">${TREND_ICON.eq}</span> igualaste · <span class="mark down">${TREND_ICON.down}</span> bajo tu récord</p>` : ''}
    ${blocks}
    ${viewing ? '' : `<a class="btn block center" href="#/editar/${w.id}">Editar entrenamiento</a>
    <button class="btn ghost block danger-text" data-action="del-session" data-id="${w.id}" style="margin-top:24px">Eliminar este entrenamiento</button>`}`;
}

// Mensaje para WhatsApp con el resumen de un entrenamiento guardado
function workoutShareText(w, forChat = false) {
  const k = db.workouts.indexOf(w);
  let ups = 0;
  const lines = w.exercises.map(ex => {
    const best = w.deload || w.comeback ? [] : bestSets(ex.exerciseId, k, ex.unit, w.routineId, gymOf(w), ex.machine || '');
    const sets = ex.sets.map((s, j) => {
      const c = best[j] ? cmpSet({ ...s, unit: ex.unit, bw: bwFor(ex, w.date) }, best[j]) : null;
      if (c > 0) ups++;
      const mark = c == null ? '' : c > 0 ? ' ▲' : c < 0 ? ' ▼' : ' =';
      return `${fmtNum(s.w)}×${repsText(s).replace(' / ', '/')}${s.rir != null ? ` RIR ${fmtNum(s.rir)}` : ''}${dropsText(s)}${mark}`;
    });
    return `• ${ex.name} (${ex.unit}):\n${sets.join('\n')}`;   // una serie por línea
  });
  const title = `💪 ${forChat ? w.routineName : `*${w.routineName}*`}${w.durationSec ? ` · ${fmtDuration(w.durationSec)}` : ''}`;
  const closing = w.deload ? '🧘 Semana de descarga' : w.comeback ? '💪 Volviendo de a poco' : ups ? `🔥 Superé mi récord en ${plural(ups, 'serie')}` : '✅ Entrenamiento completado';
  const text = `${title}\n${fmtLongDate(w.date)}\n\n${lines.join('\n')}\n\n${closing}`;
  return forChat ? text : `${text}\n\nDesdel · ${location.origin}${location.pathname}`;
}

// ---------- Estadísticas de Desdel (solo para la cuenta de Simón; las calcula el servidor) ----------
const adminKey = () => `desdel-admin-${user.uid}`;   // '1' = puede verlas; '0:<ms>' = no (se vuelve a preguntar en 7 días)
let adminProbing = false;
function probeAdmin() {
  const v = localStorage.getItem(adminKey());
  if (v === '1' || adminProbing || viewing || (v && Date.now() - +v.slice(2) < 7 * 864e5)) return;
  adminProbing = true;
  cloud.adminStats(true).then(() => { localStorage.setItem(adminKey(), '1'); refresh(); },
    e => { if (/permission-denied$/.test(e.code || '')) localStorage.setItem(adminKey(), `0:${Date.now()}`); })
    .finally(() => { adminProbing = false; });
}
let stats = { data: null, busy: false, error: '' };
function loadStats() {
  stats = { ...stats, busy: true, error: '' };
  cloud.adminStats().then(d => { stats = { data: d, busy: false, error: '' }; refresh(); }, e => {
    const c = e.code || '';
    stats = { ...stats, busy: false, error: /permission-denied$/.test(c) ? 'Esta pantalla es solo para el administrador de Desdel.'
      : /unavailable|network/.test(c) || !navigator.onLine ? 'Se necesita internet para ver las estadísticas.' : 'No se pudieron cargar. Intenta de nuevo en un rato.' };
    refresh();
  });
}
function viewStats() {
  if (!stats.data && !stats.busy && !stats.error) loadStats();
  const s = stats.data;
  const head = header('Estadísticas', { back: true, sub: s ? `Actualizado a las ${hhmm(s.at)}` : 'Solo tú ves esta pantalla' });
  if (!s) {
    return `${head}<p class="empty">${stats.error ? esc(stats.error) : 'Cargando…'}</p>
      ${stats.error ? '<button class="btn block" data-action="stats-reload">Reintentar</button>' : ''}`;
  }
  const t = s.totals, tile = (n, label) => `<div class="stat"><span class="muted">${label}</span><strong>${n}</strong></div>`;
  const max = Math.max(1, ...s.days.map(d => d.entrenaron)), last = s.days.length - 1;
  const bars = s.days.map((d, k) => `<div class="sbar" title="${fmtDMY(d.key)}: ${plural(d.entrenaron, 'persona')}">
      <i style="height:${(d.entrenaron / max) * 100}%"></i>
      <span class="sbar-d">${k === last ? 'Hoy' : (last - k) % 7 === 0 ? +d.key.slice(8) : ''}</span></div>`).join('');
  const avg = s.days.reduce((a, d) => a + d.entrenaron, 0) / s.days.length;
  const monthName = k => { const x = new Date(`${k}-15T12:00:00`).toLocaleDateString('es', { month: 'short', year: 'numeric' }).replace('.', ''); return x[0].toUpperCase() + x.slice(1); };
  const weekName = k => new Date(`${k}T12:00:00`).toLocaleDateString('es', { day: 'numeric', month: 'short' });
  const table = (rows, label, name) => `<table class="stats-table"><thead><tr><th>${label}</th><th>Nuevos</th><th>Entrenaron</th><th>Entrenos</th></tr></thead>
      <tbody>${rows.slice().reverse().map(r => `<tr><td>${name(r.key)}</td><td>${r.nuevos}</td><td>${r.entrenaron}</td><td>${r.entrenos}</td></tr>`).join('')}</tbody></table>`;
  // Cuántos vuelven, cuándo entrenan, qué usan y cómo crece (si el servidor ya lo manda)
  const pct = x => (x && x.base ? Math.round((x.hit / x.base) * 100) : null);
  const ret = (label, x, sub) => `<div class="ret-row"><span class="grow"><strong>${label}</strong>
      <span class="muted small">${x && x.base ? `${x.hit} de ${x.base}${sub ? ` ${sub}` : ''}` : 'Todavía no hay suficientes usuarios'}</span></span>
      <span class="ret-pct">${pct(x) == null ? '–' : `${pct(x)}%`}</span></div>`;
  const r = s.retention, nv = s.never;
  const retention = r ? `<h2>Cuántos vuelven</h2>
    <section class="card">
      ${ret('Entrenaron su 1.ª semana', r.semana1, 'de los que llevan 7 días o más')}
      ${ret('Volvieron la 2.ª semana', r.semana2, 'de los que llevan 14 días o más')}
      ${ret('Siguen al mes (5.ª semana)', r.semana5, 'de los que llevan 35 días o más')}
      ${ret('Entrenaron los últimos 30 días', r.siguen, 'de los que llevan más de un mes')}
      ${nv ? `<p class="muted small" style="margin:10px 0 2px">${nv.total ? `${plural(nv.total, 'cuenta')} nunca ${nv.total === 1 ? 'ha' : 'han'} guardado un entreno${nv.semana ? ` (${nv.semana} ${nv.semana === 1 ? 'se creó' : 'se crearon'} esta semana)` : ''}.` : 'Todas las cuentas han guardado al menos un entreno.'}</p>` : ''}
    </section>` : '';
  const hbars = (rows, max) => rows.map(([label, n]) => `<div class="hrow"><span>${label}</span><span class="htrack"><i style="width:${max ? (n / max) * 100 : 0}%"></i></span><span class="hn">${n}</span></div>`).join('');
  const DAY_NAMES_FULL = ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];
  const wn = s.when, slotName = ([a, b]) => `${a}:00 y las ${b === 24 ? '0' : b}:00`;
  const when = wn ? (() => {
    const tw = wn.weekdays.reduce((a, b) => a + b, 0), wmax = Math.max(...wn.weekdays), hmax = Math.max(...wn.hours);
    if (!tw) return '<h2>Cuándo entrenan</h2><section class="card"><p class="muted small" style="margin:0">Todavía no hay entrenos en los últimos 90 días.</p></section>';
    const topDay = DAY_NAMES_FULL[wn.weekdays.indexOf(wmax)], topSlot = wn.slots[wn.hours.indexOf(hmax)];
    return `<h2>Cuándo entrenan · ${wn.days} días</h2>
    <section class="card">
      <p style="margin:0 0 10px">Más entrenos el <strong>${topDay}</strong>, entre las <strong>${slotName(topSlot)}</strong>.</p>
      <span class="muted small">Día de la semana</span>
      ${hbars(wn.weekdays.map((n, k) => [DAY_NAMES_FULL[k][0].toUpperCase() + DAY_NAMES_FULL[k].slice(1, 3), n]), wmax)}
      <span class="muted small" style="display:block;margin-top:10px">Hora (Chile)</span>
      ${hbars(wn.slots.map((sl, k) => [`${sl[0]}–${sl[1] === 24 ? 24 : sl[1]} h`, wn.hours[k]]), hmax)}
    </section>`;
  })() : '';
  const u = s.usage, ofAll = n => (t.usuarios ? Math.round((n / t.usuarios) * 100) : 0);
  const usage = u ? `<h2>Qué usan</h2>
    <section class="card">
      ${hbars([['Dieta', u.dieta], ['Split activo', u.split], ['Chat', u.gymbros], ['Fotos', u.fotos], ['Coach', u.coaches]], t.usuarios)}
      <p class="muted small" style="margin:8px 0 0">De ${plural(t.usuarios, 'usuario')}: dieta ${ofAll(u.dieta)}% · split ${ofAll(u.split)}% · chat ${ofAll(u.gymbros)}% · fotos ${ofAll(u.fotos)}%.
        Chat: tienen al menos un gymbro o su coach. Coach: tienen al menos un atleta.</p>
    </section>` : '';
  const gmax = Math.max(1, ...s.months.map(m => m.total || 0));
  const growth = s.months[0] && s.months[0].total != null ? `<h2>Crecimiento</h2>
    <section class="card"><div class="gbars">${s.months.map(m => `<div class="gbar"><span class="gbar-n">${m.total}</span>
        <i style="height:${(m.total / gmax) * 100}%"></i><span class="gbar-d">${monthName(m.key).slice(0, 3)}</span></div>`).join('')}</div>
      <p class="muted small" style="margin:8px 0 0">Total de usuarios al final de cada mes${s.months.length > 1 ? ` · este mes +${s.months.at(-1).nuevos}` : ''}.</p></section>` : '';
  return `${head}
    <div class="stats stats-grid">${tile(t.usuarios, 'Usuarios')}${tile(t.activos7, 'Activos 7 días')}${tile(t.activos30, 'Activos 30 días')}
      ${tile(t.entrenaronAlgunaVez, 'Han entrenado')}${tile(t.entrenos, 'Entrenos')}${tile(t.atletas, 'Con coach')}</div>
    <h2>Personas que entrenaron · 30 días</h2>
    <section class="card"><div class="sbars">${bars}</div>
      <p class="muted small" style="margin:8px 0 0">Hoy: ${plural(s.days[last].entrenaron, 'persona')} · Promedio: ${fmtNum(round1(avg))} por día</p></section>
    ${retention}
    ${when}
    ${usage}
    ${growth}
    <h2>Por mes</h2>
    <section class="card stats-card">${table(s.months, 'Mes', monthName)}</section>
    <h2>Por semana</h2>
    <section class="card stats-card">${table(s.weeks, 'Semana del', weekName)}</section>
    <p class="muted small">Nuevos: cuentas creadas. Entrenaron: personas que guardaron al menos un entreno. Activos: abrieron Desdel con su sesión.</p>
    <button class="btn block" data-action="stats-reload">Actualizar</button>`;
}

// ---------- Videos de técnica (una serie grabada; la ve tu coach o se la mandas a un gymbro) ----------
// Se guardan en Storage (videos/{uid}/{id}); el servidor los borra a los 30 días y deja máximo 20 por persona
const VIDEO_MAX_S = 50, VIDEO_MAX_MB = 120, VIDEO_DAYS = 30, VIDEO_MAX_N = 20;
const videoUp = {};     // subidas en curso: 'i-j' → 0 a 1
let videoView = null;   // video abierto { path, title, at, mine, url, error }
function pickSetVideo(i, j) {
  const inp = document.createElement('input');   // fuera de la pantalla: aunque se redibuje, la elección llega igual
  inp.type = 'file'; inp.accept = 'video/*'; inp.hidden = true;
  document.body.appendChild(inp);
  inp.addEventListener('change', () => { const file = inp.files && inp.files[0]; inp.remove(); if (file) uploadSetVideo(file, i, j); });
  inp.click();
}
const videoDuration = file => new Promise(res => {
  const v = document.createElement('video'), url = URL.createObjectURL(file);
  let done = false;
  const end = d => { if (done) return; done = true; URL.revokeObjectURL(url); res(d); };
  v.preload = 'metadata'; v.muted = true;
  v.onloadedmetadata = () => end(Number.isFinite(v.duration) ? v.duration : null);
  v.onerror = () => end(null);
  setTimeout(() => end(null), 8000);
  v.src = url;
});
function paintVideoUp(key) {
  const el = $app.querySelector(`[data-video-up="${key}"]`);
  if (el && videoUp[key] != null) el.textContent = `Subiendo video… ${Math.round(videoUp[key] * 100)}%`;
  else render();
}
async function uploadSetVideo(file, i, j) {
  const d = cur(), ex = d && d.exercises[i], st = ex && ex.sets[j];
  if (!st) return;
  if (file.size > VIDEO_MAX_MB * 1048576) {
    notice(`El video pesa ${Math.round(file.size / 1048576)} MB y el máximo es ${VIDEO_MAX_MB} MB. Grábalo en menor calidad (por ejemplo 720p) o más corto.`);
    return;
  }
  const dur = await videoDuration(file);
  if (dur && dur > VIDEO_MAX_S + 0.9) {
    notice(`El video dura ${Math.round(dur)} segundos y el máximo es ${VIDEO_MAX_S}. Recórtalo en la galería de tu teléfono y vuelve a subirlo.`);
    return;
  }
  const key = `${i}-${j}`, id = uid();
  videoUp[key] = 0; paintVideoUp(key);
  try {
    const path = await cloud.uploadVideo(user.uid, id, file, p => { videoUp[key] = p; paintVideoUp(key); });
    const old = st.video;
    st.video = { path, at: Date.now(), title: `${ex.name} · serie ${j + 1}` };
    if (old) cloud.deleteVideo(old.path).catch(() => {});
    delete videoUp[key];
    trimVideos();
    save(); render();
    // Si tienes coach, le llega por el chat
    const chatId = myCoach && [user.uid, myCoach.coachUid].sort().join('_');
    if (chatId && chats.some(c => c.id === chatId)) {
      sendMsg(chatId, { type: 'video', video: { path, title: st.video.title } }, `🎬 Video: ${st.video.title}`);
      showNote('Video guardado. Tu coach ya lo puede ver en el chat.');
    } else showNote('Video guardado en esta serie. Desde "Ver video" puedes mandárselo a un gymbro.');
  } catch (e) {
    delete videoUp[key]; render();
    notice(navigator.onLine ? 'No se pudo subir el video. Intenta de nuevo.' : 'Se necesita internet para subir el video.');
  }
}
// Tus videos guardados (entreno en curso e historial), del más nuevo al más antiguo
function myVideos() {
  const out = [];
  const scan = (exs, ref) => exs.forEach((ex, e) => ex.sets.forEach((st, j) => { if (st.video) out.push({ st, ref: { ...ref, e, j } }); }));
  if (db.draft) scan(db.draft.exercises, { draft: true });
  db.workouts.forEach(w => scan(w.exercises, { wid: w.id }));
  return out.sort((a, b) => (b.st.video.at || 0) - (a.st.video.at || 0));
}
function trimVideos() {   // máximo 20: al subir el 21.º se borra el más antiguo
  for (const { st } of myVideos().slice(VIDEO_MAX_N)) { cloud.deleteVideo(st.video.path).catch(() => {}); delete st.video; }
}
function openVideo(v) {
  videoView = { ...v };
  if (v.mine && !v.review) { const f = videoSet(v.path); if (f && f.st.video.review) videoView.review = f.st.video.review; }
  paintVideo();
  if (v.at && Date.now() - v.at > VIDEO_DAYS * 864e5) return;
  cloud.videoUrl(v.path).then(url => { if (videoView && videoView.path === v.path) { videoView.url = url; paintVideo(); } },
    () => { if (videoView && videoView.path === v.path) { videoView.error = 'No se pudo abrir el video. Puede que ya se haya borrado (se guardan 30 días) o que no haya internet.'; paintVideo(); } });
}
// ---------- Revisar mi técnica (Gemini, en el servidor: Servidor/functions/tecnica.js) ----------
// En el video de una serie tuya: la IA lo mira con la técnica y los errores comunes de la guía de ese ejercicio.
// La revisión queda guardada en la serie (st.video.review) y, si tienes coach, le llega por el chat. Máximo 3 al día.
function videoSet(path) {   // tu serie con ese video: { st, ex }
  const scan = exs => { for (const ex of exs || []) for (const st of ex.sets || []) if (st.video && st.video.path === path) return { st, ex }; return null; };
  return (db.draft && scan(db.draft.exercises)) || db.workouts.reduce((f, w) => f || scan(w.exercises), null);
}
const tqText = (r, title) => `Revisión de técnica con IA · ${title || r.name || ''}: ${r.resumen}${r.corregir.length ? ` A corregir: ${r.corregir.map(c => c.que).join('; ')}.` : ''}`.slice(0, 1000);
async function runTechnique(path, title) {
  if (!navigator.onLine) return notice('Necesitas internet para revisar la técnica.');
  const f = videoSet(path), ex = f && f.ex, g = ex && guideFor(ex.name, ex.guide);
  const name = (ex && ex.name) || String(title || '').split(' · ')[0] || 'Ejercicio';
  const guide = g ? { name: g.name, musc: g.musc, cues: g.cues, errs: g.errs } : { name };
  const here = () => videoView && videoView.path === path;
  if (here()) { videoView.tq = { state: 'busy' }; paintVideo(); }
  try {
    const res = await cloud.aiTechnique({ path, guide });
    const review = { ...res.review, name };
    const chatId = myCoach && [user.uid, myCoach.coachUid].sort().join('_');
    if (chatId && chats.some(c => c.id === chatId)) { sendMsg(chatId, { type: 'text', text: tqText(review, title) }, tqText(review, title)); review.coach = true; }
    const f2 = videoSet(path);
    if (f2) { f2.st.video.review = review; save(); }
    if (here()) Object.assign(videoView, { review, left: res.left, tq: null, showReview: true }), paintVideo();
    else showNote('Tu revisión de técnica está lista: ábrela desde el video de la serie.');
  } catch (e) {
    if (here()) { videoView.tq = { state: 'error', ...aiErr(e) }; paintVideo(); }
  }
}
function tqHtml(v) {
  const head = `<div class="guide-head"><h2>${v.tq ? 'Revisar mi técnica' : 'Revisión de técnica'}</h2><button class="icon small" data-vact="close" aria-label="Cerrar">✕</button></div>`;
  if (v.tq && v.tq.state === 'busy') return `${head}<div class="ph-busy" style="padding-top:12px"><span class="ph-spin"></span>Mirando tus repeticiones…</div>
    <p class="muted small ph-center">Tarda entre 15 segundos y un minuto. Si cierras esto, la revisión igual queda guardada en la serie.</p>`;
  if (v.tq) return `${head}<p class="ph-msg">${esc(v.tq.msg)}</p>
    ${v.tq.stop ? '' : '<button class="btn primary block" data-vact="tq">Intentar de nuevo</button>'}<button class="btn ghost block" data-vact="back">Volver al video</button>`;
  const r = v.review, url = v.url && !v.error ? v.url : '';
  const fix = c => `<div class="tq-fix">${url && c.s != null ? `<video class="tq-frame" src="${esc(url)}#t=${c.s}" muted playsinline preload="metadata"></video>` : ''}
    <div><b>${esc(c.que)}</b><p>${esc(c.como)}</p>${url && c.s != null ? `<button class="chip" data-vact="seek" data-s="${c.s}">${PLAY_ICON}Ver en el segundo ${fmtNum(c.s)}</button>` : ''}</div></div>`;
  return `${head}<div class="tq-top"><b>${esc(r.name || v.title || '')}</b><span class="muted small">${r.reps != null ? `${plural(r.reps, 'repetición', 'repeticiones')} · ` : ''}${esc(String(v.title || '').split(' · ')[1] || '')}</span></div>
    ${r.ok ? '' : `<p class="ph-msg">No parece ser ${esc(r.name || 'este ejercicio')}.</p>`}
    ${r.resumen ? `<p class="tq-sum">${esc(r.resumen)}</p>` : ''}
    ${r.bien.length ? `<h3 class="tq-h">Lo que haces bien</h3><ul class="tq-ok">${r.bien.map(b => `<li>${esc(b)}</li>`).join('')}</ul>` : ''}
    ${r.corregir.length ? `<h3 class="tq-h">A corregir</h3>${r.corregir.map(fix).join('')}` : ''}
    ${r.noSeVe ? `<p class="tq-nosee"><b>No se alcanza a ver:</b> ${esc(r.noSeVe)}</p>` : ''}
    <p class="ph-note">Revisión hecha con inteligencia artificial: ve bien los errores grandes, pero no reemplaza a un coach. Graba de lado y que se vea todo el cuerpo.</p>
    ${r.coach ? '<p class="tq-coach">Le llegó a tu coach por el chat</p>' : ''}
    <button class="btn block" data-vact="back" style="margin-top:0">Volver al video</button>
    <div class="ph-foot"><span class="muted small">${v.left != null ? `Te ${v.left === 1 ? 'queda' : 'quedan'} ${plural(v.left, 'revisión', 'revisiones')} hoy` : ''}</span>${v.mine ? '<button class="link small" data-vact="tq-report">Reportar un error</button>' : ''}</div>`;
}
// El video va en su propia capa, fuera de la pantalla: así no se corta cuando la app se redibuja
const $videoLayer = document.createElement('div');
$videoLayer.id = 'video-layer';
document.body.appendChild($videoLayer);
function paintVideo() {
  const v = videoView;
  if (!v) { $videoLayer.innerHTML = ''; return; }
  if (v.tq || (v.showReview && v.review)) {
    $videoLayer.innerHTML = `<div class="modal-wrap video-modal"><div class="modal-back" data-vact="close"></div>
      <section class="modal card tq-modal" role="dialog" aria-modal="true" aria-label="Revisión de técnica">${tqHtml(v)}</section></div>`;
    return;
  }
  const expired = v.at && Date.now() - v.at > VIDEO_DAYS * 864e5;
  $videoLayer.innerHTML = `<div class="modal-wrap video-modal">
    <div class="modal-back" data-vact="close"></div>
    <section class="modal card" role="dialog" aria-modal="true" aria-label="Video de técnica">
      <div class="guide-head"><h2>${esc(v.title || 'Video')}</h2><button class="icon small" data-vact="close" aria-label="Cerrar">✕</button></div>
      ${expired ? '<p class="muted" style="margin:0">Este video ya se borró: los videos se guardan 30 días.</p>'
        : v.error ? `<p class="muted" style="margin:0">${esc(v.error)}</p>`
        : v.url ? `<video class="video-player" src="${esc(v.url)}" controls playsinline autoplay></video>` : '<p class="muted" style="margin:0">Cargando video…</p>'}
      ${v.review ? '<button class="btn block tq-btn" data-vact="review" style="margin-top:0">Ver revisión de técnica</button>'
        : v.mine && !viewing && !expired && !v.error ? '<button class="btn primary block tq-btn" data-vact="tq" style="margin-top:0">Revisar mi técnica</button>' : ''}
      ${v.mine && !viewing && !expired ? `<div class="video-actions">
        <button class="btn" data-vact="share">Mandar a un gymbro</button>
        <button class="btn danger-text" data-vact="del">Eliminar video</button></div>` : ''}
      ${!expired && v.at ? `<p class="muted small" style="margin:0">Se borra solo el ${fmtDate(new Date(v.at + VIDEO_DAYS * 864e5).toISOString())} (se guardan 30 días).</p>` : ''}
    </section>
  </div>`;
  // "Ver en el segundo N" de la revisión: el video parte justo ahí
  const vid = $videoLayer.querySelector('video.video-player');
  if (vid && v.seek != null) {
    const s = v.seek, go = () => { vid.currentTime = s; vid.play().catch(() => {}); };
    v.seek = null;
    if (vid.readyState >= 1) go(); else vid.addEventListener('loadedmetadata', go, { once: true });
  }
}
$videoLayer.addEventListener('click', async e => {
  const b = e.target.closest('[data-vact]'), v = videoView;
  if (!b || !v) return;
  const act = b.dataset.vact;
  if (act === 'close') { videoView = null; paintVideo(); return; }
  if (act === 'tq') { runTechnique(v.path, v.title); return; }
  if (act === 'review') { v.showReview = true; paintVideo(); return; }
  if (act === 'back') { v.showReview = false; v.tq = null; paintVideo(); return; }
  if (act === 'seek') { v.showReview = false; v.seek = Number(b.dataset.s) || 0; paintVideo(); return; }
  if (act === 'tq-report') {
    cloud.aiTechnique({ report: { path: v.path, review: v.review } }).catch(() => {});
    b.outerHTML = '<span class="muted small">Gracias, lo vamos a revisar</span>';
    return;
  }
  if (act === 'share') { videoView = null; paintVideo(); openShare('video', v.path, v.title); return; }
  if (act === 'del') {
    if (!await ask('¿Eliminar este video? Se borra también para tu coach y tus gymbros.', 'Eliminar')) return;
    cloud.deleteVideo(v.path).catch(() => {});
    for (const { st } of myVideos()) if (st.video.path === v.path) delete st.video;
    videoView = null; paintVideo();
    save(); render();
    showNote('Video eliminado.');
  }
});

// ---------- Descargar tus datos ----------
const csvCell = v => { const t = v == null ? '' : typeof v === 'number' ? String(v).replace('.', ',') : String(v);
  return /[;"\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
function downloadCsv(name, rows) {
  const file = new File(['\ufeff' + rows.map(r => r.map(csvCell).join(';')).join('\r\n')], name, { type: 'text/csv' });
  // iPhone con la app instalada: no descarga, así que se abre el menú para guardarlo (Archivos, Drive, WhatsApp…)
  if (navigator.standalone && navigator.canShare && navigator.canShare({ files: [file] })) { navigator.share({ files: [file] }).catch(() => {}); return; }
  const url = URL.createObjectURL(file), a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  showNote(`Descargado: ${name}`);
}
// ---------- Excel (.xlsx) ----------
// Un .xlsx es un zip de archivos XML. Aquí se arma sin librerías: zip sin comprimir (STORE), hojas con estilos y gráficos.
// sheets: [{ name, cols: [ancho], rows: [[celda]], merges: ['A5:D5'], heights: { fila: alto }, charts: [gráfico] }]
// celda = texto | número | null | { v, s } (s = estilo de XS) | { d: 'aaaa-mm-dd', s }
// gráfico = { title, r1, r2 (filas de los datos, desde 0), catCol, valCol, cats: [fechas Excel], vals: [números | null], at: [col, fila, colFin, filaFin] }
const XS = { head: 1, date: 2, dec: 3, pct: 4, int: 5, bold: 6, up: 7, down: 8, muted: 9, title: 10, sub: 11, block: 12, sumUp: 13, sumDown: 14, text: 15, delta: 16, intC: 17, textC: 18, headC: 19 };
const crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = b => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function zipStore(files) {   // [{ name, text }] → Blob
  const enc = new TextEncoder(), parts = [], central = [];
  let off = 0;
  for (const f of files) {
    const name = enc.encode(f.name), data = enc.encode(f.text), crc = crc32(data);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
    h.setUint16(10, 0, true); h.setUint16(12, 0x21, true); h.setUint32(14, crc, true); h.setUint32(18, data.length, true);
    h.setUint32(22, data.length, true); h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
    parts.push(h, name, data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
    c.setUint16(10, 0, true); c.setUint16(12, 0, true); c.setUint16(14, 0x21, true); c.setUint32(16, crc, true);
    c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, name.length, true);
    c.setUint32(42, off, true);
    central.push(c, name);
    off += 30 + name.length + data.length;
  }
  const size = central.reduce((a, x) => a + x.byteLength, 0), end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, size, true); end.setUint32(16, off, true);
  return new Blob([...parts, ...central, end], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}
const xmlEsc = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
const colName = n => { let s = ''; for (n++; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
const excelDate = key => { const [y, m, d] = key.split('-').map(Number); return (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 864e5; };
function sheetXml(sh) {
  const H = sh.heights || {};
  const rows = sh.rows.map((row, r) => `<row r="${r + 1}"${H[r] ? ` ht="${H[r]}" customHeight="1"` : ''}>${row.map((cell, c) => {
    if (cell == null || cell === '') return '';
    const ref = `${colName(c)}${r + 1}`, o = typeof cell === 'object' ? cell : { v: cell }, st = o.s || 0;
    if (o.d) return `<c r="${ref}" s="${o.s || XS.date}"><v>${excelDate(o.d)}</v></c>`;
    if (o.v == null || o.v === '') return `<c r="${ref}" s="${st}"/>`;
    if (typeof o.v === 'number' && Number.isFinite(o.v)) return `<c r="${ref}" s="${st}"><v>${o.v}</v></c>`;
    return `<c r="${ref}" t="inlineStr" s="${st}"><is><t xml:space="preserve">${xmlEsc(o.v)}</t></is></c>`;
  }).join('')}</row>`).join('');
  const merges = sh.merges || [];
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>
<sheetViews><sheetView workbookViewId="0" showGridLines="0"/></sheetViews>
<sheetFormatPr defaultRowHeight="18"/>
<cols>${sh.cols.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>
<sheetData>${rows}</sheetData>${merges.length ? `<mergeCells count="${merges.length}">${merges.map(m => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>` : ''}
<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/><pageSetup paperSize="9" orientation="portrait" fitToWidth="1" fitToHeight="0"/>${(sh.charts || []).length ? '<drawing r:id="rId1"/>' : ''}${(sh.tables || []).length ? `<tableParts count="${sh.tables.length}">${sh.tables.map((_, j) => `<tablePart r:id="rIdT${j + 1}"/>`).join('')}</tableParts>` : ''}
</worksheet>`;
}
// Gráfico de línea (verde, con puntos y el valor arriba de cada punto si son pocos)
function chartXml(sheet, ch) {
  const ref = c => `'${sheet.replace(/'/g, "''")}'!$${colName(c)}$${ch.r1 + 1}:$${colName(c)}$${ch.r2 + 1}`;
  const cache = (vals, fmt) => `<c:numCache><c:formatCode>${fmt}</c:formatCode><c:ptCount val="${vals.length}"/>${vals.map((v, i) => (v == null ? '' : `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`)).join('')}</c:numCache>`;
  const txt = (sz, color, b) => `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="${sz}"${b ? ' b="1"' : ''}><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:defRPr></a:pPr><a:endParaRPr lang="es-CL"/></a:p></c:txPr>`;
  // Eje vertical con saltos redondos (1, 2, 2,5, 5, 10…) y unas 5 líneas; eje de fechas con ~6 fechas
  const ys = ch.vals.filter(v => v != null), lo = Math.min(...ys), hi = Math.max(...ys), pad = Math.max((hi - lo) * 0.25, hi * 0.03, 1);
  const raw = (hi - lo + 2 * pad) / 5, mag = 10 ** Math.floor(Math.log10(raw));
  const step = Math.max(ch.fmt === '0' ? 1 : 0, [1, 2, 2.5, 5, 10].map(x => x * mag).find(x => x >= raw));
  const yMin = Math.max(0, Math.floor((lo - pad) / step) * step), yMax = Math.ceil((hi + pad) / step) * step;
  const days = Math.max(...ch.cats) - Math.min(...ch.cats), xStep = Math.max(1, Math.ceil(days / 6));
  const G = '3E8E2A', noLine = '<c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><c:roundedCorners val="0"/>
<c:chart><c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1100" b="1"/></a:pPr><a:r><a:rPr lang="es-CL" sz="1100" b="1"><a:solidFill><a:srgbClr val="333333"/></a:solidFill></a:rPr><a:t>${xmlEsc(ch.title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title><c:autoTitleDeleted val="0"/>
<c:plotArea><c:layout/><c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>
<c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:v>${xmlEsc(ch.title)}</c:v></c:tx>
<c:spPr><a:ln w="28575" cap="rnd"><a:solidFill><a:srgbClr val="${G}"/></a:solidFill><a:round/></a:ln></c:spPr>
<c:marker><c:symbol val="circle"/><c:size val="6"/><c:spPr><a:solidFill><a:srgbClr val="${G}"/></a:solidFill><a:ln w="9525"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:ln></c:spPr></c:marker>
${ys.length <= 12 ? `<c:dLbls><c:numFmt formatCode="${ch.fmt || '#,##0.0'}" sourceLinked="0"/>${noLine}${txt(800, '2E7D32', true)}<c:dLblPos val="t"/><c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls>` : ''}
<c:cat><c:numRef><c:f>${xmlEsc(ref(ch.catCol))}</c:f>${cache(ch.cats, 'dd-mm')}</c:numRef></c:cat>
<c:val><c:numRef><c:f>${xmlEsc(ref(ch.valCol))}</c:f>${cache(ch.vals, 'General')}</c:numRef></c:val><c:smooth val="0"/></c:ser>
<c:marker val="1"/><c:axId val="501"/><c:axId val="502"/></c:lineChart>
<c:dateAx><c:axId val="501"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:numFmt formatCode="dd-mm" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="low"/>
<c:spPr><a:ln w="9525"><a:solidFill><a:srgbClr val="CCCCCC"/></a:solidFill></a:ln></c:spPr>${txt(800, '666666')}<c:crossAx val="502"/><c:crosses val="autoZero"/><c:auto val="0"/><c:lblOffset val="100"/><c:baseTimeUnit val="days"/><c:majorUnit val="${xStep}"/><c:majorTimeUnit val="days"/></c:dateAx>
<c:valAx><c:axId val="502"/><c:scaling><c:orientation val="minMax"/><c:max val="${yMax}"/><c:min val="${yMin}"/></c:scaling><c:delete val="0"/><c:axPos val="l"/>
<c:majorGridlines><c:spPr><a:ln w="6350"><a:solidFill><a:srgbClr val="E6E6E6"/></a:solidFill></a:ln></c:spPr></c:majorGridlines><c:numFmt formatCode="${step < 1 || step % 1 ? '#,##0.0' : '0'}" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/>
<c:spPr><a:ln><a:noFill/></a:ln></c:spPr>${txt(800, '666666')}<c:crossAx val="501"/><c:crosses val="autoZero"/><c:crossBetween val="between"/><c:majorUnit val="${step}"/></c:valAx>${noLine}</c:plotArea>
<c:plotVisOnly val="1"/><c:dispBlanksAs val="span"/></c:chart>
<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln w="9525"><a:solidFill><a:srgbClr val="DDDDDD"/></a:solidFill></a:ln></c:spPr></c:chartSpace>`;
}
function drawingXml(charts) {
  const pos = (c, r) => `<xdr:col>${c}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${r}</xdr:row><xdr:rowOff>0</xdr:rowOff>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">${charts.map((ch, j) => `
<xdr:twoCellAnchor editAs="oneCell"><xdr:from>${pos(ch.at[0], ch.at[1])}</xdr:from><xdr:to>${pos(ch.at[2], ch.at[3])}</xdr:to>
<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${j + 2}" name="Gráfico ${j + 1}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>
<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId${j + 1}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>`).join('')}
</xdr:wsDr>`;
}
function buildXlsx(sheets) {
  const W = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main', R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const PR = 'http://schemas.openxmlformats.org/package/2006/relationships', CT = 'application/vnd.openxmlformats-officedocument';
  const font = (o = {}) => `<font>${o.b ? '<b/>' : ''}<sz val="${o.sz || 11}"/>${o.color ? `<color rgb="FF${o.color}"/>` : ''}<name val="Calibri"/></font>`;
  const fonts = [font(), font({ b: 1, color: '1F5E14' }), font({ b: 1 }), font({ b: 1, color: '2E7D32' }), font({ b: 1, color: 'C62828' }), font({ color: '777777' }), font({ b: 1, sz: 18, color: '3E8E2A' }), font({ b: 1, sz: 13, color: 'FFFFFF' })];
  // estilo: [formato de número, letra, relleno, borde, alineación]
  const xf = ([num, f, fill, b, al]) => `<xf numFmtId="${num}" fontId="${f}" fillId="${fill}" borderId="${b}" xfId="0"${num ? ' applyNumberFormat="1"' : ''}${f ? ' applyFont="1"' : ''}${fill ? ' applyFill="1"' : ''}${b ? ' applyBorder="1"' : ''}${al ? ` applyAlignment="1"><alignment ${al}/></xf>` : '/>'}`;
  const xfs = [[0, 0, 0, 0], [0, 1, 3, 1, 'vertical="center"'], [164, 0, 0, 1, 'horizontal="left"'], [165, 0, 0, 1], [166, 0, 0, 1], [1, 0, 0, 1], [0, 2, 0, 1], [0, 3, 0, 1], [0, 4, 0, 1], [0, 5, 0, 1],
    [0, 6, 0, 0, 'vertical="center"'], [0, 5, 0, 0], [0, 7, 2, 0, 'vertical="center" indent="1"'], [0, 3, 0, 0], [0, 4, 0, 0], [0, 0, 0, 1], [167, 5, 0, 1],
    [1, 0, 0, 1, 'horizontal="center"'], [0, 0, 0, 1, 'horizontal="center"'], [0, 1, 3, 1, 'vertical="center" horizontal="center"']];
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="${W}">
<numFmts count="4"><numFmt numFmtId="164" formatCode="dd-mm-yyyy"/><numFmt numFmtId="165" formatCode="#,##0.0"/><numFmt numFmtId="166" formatCode="+0.0%;-0.0%;0.0%"/><numFmt numFmtId="167" formatCode="+#,##0.0;-#,##0.0;0"/></numFmts>
<fonts count="${fonts.length}">${fonts.join('')}</fonts>
<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF3E8E2A"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE8F3E4"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top/><bottom style="thin"><color rgb="FFDDDDDD"/></bottom><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="${xfs.length}">${xfs.map(xf).join('')}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  const names = sheets.map(sh => sh.name.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31));
  const files = [], over = [];
  let k = 0, t = 0;   // gráficos y tablas numerados en todo el libro
  sheets.forEach((sh, i) => {
    files.push({ name: `xl/worksheets/sheet${i + 1}.xml`, text: sheetXml(sh) });
    over.push(`<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${CT}.spreadsheetml.worksheet+xml"/>`);
    const charts = sh.charts || [], tables = sh.tables || [], srels = [];
    if (charts.length) srels.push(`<Relationship Id="rId1" Type="${R}/drawing" Target="../drawings/drawing${i + 1}.xml"/>`);
    tables.forEach((tb, j) => {
      t++;
      files.push({ name: `xl/tables/table${t}.xml`, text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<table xmlns="${W}" id="${t}" name="Tabla${t}" displayName="Tabla${t}" ref="${tb.ref}" totalsRowShown="0"><autoFilter ref="${tb.ref}"/><tableColumns count="${tb.cols.length}">${tb.cols.map((c, n) => `<tableColumn id="${n + 1}" name="${xmlEsc(c)}"/>`).join('')}</tableColumns><tableStyleInfo showFirstColumn="0" showLastColumn="0" showRowStripes="0" showColumnStripes="0"/></table>` });
      over.push(`<Override PartName="/xl/tables/table${t}.xml" ContentType="${CT}.spreadsheetml.table+xml"/>`);
      srels.push(`<Relationship Id="rIdT${j + 1}" Type="${R}/table" Target="../tables/table${t}.xml"/>`);
    });
    if (srels.length) files.push({ name: `xl/worksheets/_rels/sheet${i + 1}.xml.rels`, text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${PR}">${srels.join('')}</Relationships>` });
    if (!charts.length) return;
    files.push({ name: `xl/drawings/drawing${i + 1}.xml`, text: drawingXml(charts) });
    over.push(`<Override PartName="/xl/drawings/drawing${i + 1}.xml" ContentType="${CT}.drawing+xml"/>`);
    const rels = [];
    charts.forEach((ch, j) => {
      k++;
      files.push({ name: `xl/charts/chart${k}.xml`, text: chartXml(names[i], ch) });
      over.push(`<Override PartName="/xl/charts/chart${k}.xml" ContentType="${CT}.drawingml.chart+xml"/>`);
      rels.push(`<Relationship Id="rId${j + 1}" Type="${R}/chart" Target="../charts/chart${k}.xml"/>`);
    });
    files.push({ name: `xl/drawings/_rels/drawing${i + 1}.xml.rels`, text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${PR}">${rels.join('')}</Relationships>` });
  });
  return zipStore([
    { name: '[Content_Types].xml', text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="${CT}.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${CT}.spreadsheetml.styles+xml"/>
${over.join('')}</Types>` },
    { name: '_rels/.rels', text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${PR}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: 'xl/workbook.xml', text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="${W}" xmlns:r="${R}"><sheets>${names.map((n, i) => `<sheet name="${xmlEsc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${PR}">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${R}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}
<Relationship Id="rId${sheets.length + 1}" Type="${R}/styles" Target="styles.xml"/></Relationships>` },
    { name: 'xl/styles.xml', text: styles },
    ...files,
  ]);
}
function downloadFile(name, blob) {
  const file = new File([blob], name, { type: blob.type });
  // iPhone con la app instalada: no descarga, así que se abre el menú para guardarlo (Archivos, Drive, WhatsApp…)
  if (navigator.standalone && navigator.canShare && navigator.canShare({ files: [file] })) { navigator.share({ files: [file] }).catch(() => {}); return; }
  const url = URL.createObjectURL(file), a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  showNote(`Descargado: ${name}`);
}
// Tu historial en un Excel con 2 hojas:
// "Mi progreso": un bloque por ejercicio (título, cuánto subió, gráfico del 1RM y la mejor serie de cada día)
// "Peso y medidas": tu peso con su gráfico y tus medidas
function exportExcel() {
  const ws = db.workouts.slice().sort((a, b) => (a.date < b.date ? -1 : 1));
  const bws = db.bodyweight.filter(e => e.kg != null).sort((a, b) => (a.date < b.date ? -1 : 1));
  const meas = db.measures.slice().sort((a, b) => (a.date < b.date ? -1 : 1));
  // Tus splits: el activo primero (o tu semana armada sin split guardado) y después los otros de Mis splits
  const act = activeProgram(), splitsAll = [];
  if (act) splitsAll.push({ name: act.name || 'Mi split', weeks: act.weeks, days: act.days, on: true });
  else if (planIsLoose()) splitsAll.push({ name: 'Mi semana', weeks: db.plan.weeks, days: db.plan.days, on: true });
  for (const p of db.programs) if (p !== act) splitsAll.push({ name: p.name || 'Mi split', weeks: p.weeks, days: p.days, on: false });
  const splitIdsOf = sp => [...new Set(sp.days.slice(0, sp.weeks).flatMap(w => w.r))].filter(id => id && db.routines.some(r => r.id === id));
  const splits = splitsAll.filter(sp => splitIdsOf(sp).length);
  if (!ws.length && !bws.length && !meas.length && !splits.length) { notice('Todavía no tienes datos para descargar.'); return; }
  const dd = key => key.split('-').reverse().join('-');
  const CH = 14;   // filas que ocupa cada gráfico (13 de gráfico + 1 de aire)
  const sheets = [];
  // Título de un bloque: barra verde que cubre las columnas de la tabla
  const block = (sh, text, cols) => { const r = sh.rows.length; sh.rows.push([{ v: text, s: XS.block }, ...Array.from({ length: cols - 1 }, () => ({ v: '', s: XS.block }))]); sh.merges.push(`A${r + 1}:${colName(cols - 1)}${r + 1}`); sh.heights[r] = 26; };
  if (ws.length) {
    const sh = { name: 'Mi progreso', cols: [13, 30, 13, 20], rows: [], merges: [], heights: { 0: 32 }, charts: [] };
    sh.rows.push([{ v: 'Mi progreso en Desdel', s: XS.title }]);
    sh.rows.push([{ v: `${plural(ws.length, 'entreno')} entre el ${dd(dayKeyOf(ws[0].date))} y el ${dd(dayKeyOf(ws[ws.length - 1].date))}`, s: XS.sub }]);
    sh.rows.push([{ v: 'De cada ejercicio: la mejor serie de cada día y tu 1RM estimado (lo máximo que podrías levantar 1 vez).', s: XS.sub }]);
    sh.rows.push([]);
    // Un bloque por ejercicio (y por máquina), primero los que más haces
    const byEx = new Map();
    for (const w of ws) for (const ex of w.exercises) {
      if (!ex.sets.some(st => st.w != null || st.r != null)) continue;
      const k = `${ex.exerciseId}|${ex.machine || ''}`;
      if (!byEx.has(k)) byEx.set(k, []);
      byEx.get(k).push({ w, ex });
    }
    const setText = b => `${b.w ? `${b.bw ? '+' : ''}${fmtNum(b.w)} ${b.unit} × ` : ''}${repsText(b)} reps${b.rir != null ? ` · RIR ${fmtNum(b.rir)}` : ''}`;
    // Sin peso (ni lastre ni peso corporal anotado) se compara por repeticiones
    const cmpB = (a, b) => (a.w || b.w || a.bw || b.bw ? cmpSet(a, b) : Math.sign((repsMin(a) || 0) - (repsMin(b) || 0)));
    for (const list of [...byEx.values()].sort((a, b) => b.length - a.length)) {
      const lastEx = list[list.length - 1].ex, u = lastEx.unit;
      const items = list.map(({ w, ex }) => {
        let best = null, rm = null;
        const withW = ex.sets.filter(st => st.w != null);
        for (const st of withW.length ? withW : ex.sets.filter(st => st.r != null).map(st => ({ ...st, w: 0 }))) {
          const c = { ...st, unit: ex.unit, bw: bwFor(ex, w.date) };
          if (!best || cmpB(c, best) > 0) best = c;
          if (st.w && repsMin(st)) { const y = e1rmEx(ex, st, w.date); if (Number.isFinite(y) && (rm == null || y > rm)) rm = y; }
        }
        return { w, best, rm: rm == null ? null : round1(convertWeight(rm, ex.unit, u)) };
      }).filter(x => x.best);
      if (!items.length) continue;
      // Sin ningún 1RM (ejercicio sin peso): la columna y el gráfico son de repeticiones
      const repsMode = !items.some(x => x.rm != null);
      if (repsMode) for (const x of items) x.reps = repsMin(x.best);
      const valOf = x => (repsMode ? x.reps : x.rm), vu = repsMode ? 'reps' : u;
      // Resumen del bloque: cuánto subió el 1RM desde la primera vez (sin contar descargas ni vueltas de pausa)
      const real = items.filter(x => x.rm != null && !x.w.deload && !x.w.comeback);
      const veces = plural(items.length, 'vez', 'veces');
      let sum = `${veces} · mejor serie: ${setText(items.reduce((a, x) => (cmpB(x.best, a.best) > 0 ? x : a)).best)}`, sumS = XS.sub;
      const realR = repsMode ? items.filter(x => x.reps != null && !x.w.deload && !x.w.comeback) : [];
      if (realR.length >= 2) {
        const d = realR[realR.length - 1].reps - realR[0].reps;
        sum = d > 0 ? `Subiste ${plural(d, 'rep')}: de ${realR[0].reps} a ${realR[realR.length - 1].reps} reps · ${veces}` : d < 0 ? `Bajaste ${plural(-d, 'rep')}: de ${realR[0].reps} a ${realR[realR.length - 1].reps} reps · ${veces}` : `Te mantienes en ${realR[0].reps} reps · ${veces}`;
        sumS = d > 0 ? XS.sumUp : d < 0 ? XS.sumDown : XS.sub;
      }
      if (real.length >= 2) {
        const a = real[0].rm, z = real[real.length - 1].rm, top = Math.max(...real.map(x => x.rm)), d = round1(z - a), pc = a ? fmtNum(Math.round(Math.abs(z - a) / a * 1000) / 10) : '0';
        sum = d > 0 ? `Tu 1RM subió ${fmtNum(d)} ${u} (+${pc}%): de ${fmtNum(a)} a ${fmtNum(z)} ${u} · récord ${fmtNum(top)} ${u} · ${veces}`
          : d < 0 ? `Tu 1RM bajó ${fmtNum(-d)} ${u} (-${pc}%): de ${fmtNum(a)} a ${fmtNum(z)} ${u} · récord ${fmtNum(top)} ${u} · ${veces}`
          : `Tu 1RM se mantiene en ${fmtNum(z)} ${u} · récord ${fmtNum(top)} ${u} · ${veces}`;
        sumS = d > 0 ? XS.sumUp : d < 0 ? XS.sumDown : XS.sub;
      }
      block(sh, `${lastEx.name}${lastEx.machine ? ` (${machineName(lastEx.exerciseId, lastEx.machine)})` : ''}`, 4);
      sh.rows.push([{ v: sum, s: sumS }]);
      const pts = items.filter(x => valOf(x) != null).length, chartAt = sh.rows.length;
      if (pts >= 2) for (let i = 0; i < CH; i++) sh.rows.push([]);
      sh.rows.push([{ v: 'Fecha', s: XS.head }, { v: 'Mejor serie', s: XS.head }, { v: repsMode ? 'Reps' : `1RM (${u})`, s: XS.head }, { v: 'vs la vez anterior', s: XS.head }]);
      const r1 = sh.rows.length;
      let prev = null, prevBest = null;
      for (const it of items) {
        let cmp = { v: '', s: XS.text };
        const y = valOf(it);
        if (it.w.deload) cmp = { v: 'Descarga', s: XS.muted };
        else if (it.w.comeback) cmp = { v: 'Vuelta de pausa', s: XS.muted };
        else if (y != null && prev != null) {
          const d = round1(y - prev), tol = repsMode ? 0 : prev * 0.005;
          cmp = y > prev + tol ? { v: `▲ +${fmtNum(d)} ${vu}`, s: XS.up } : y < prev - tol ? { v: `▼ ${fmtNum(d)} ${vu}`, s: XS.down } : { v: '= igual', s: XS.muted };
        } else if (y == null && prevBest) {
          const c = cmpB(it.best, prevBest);
          cmp = c > 0 ? { v: '▲ subiste', s: XS.up } : c < 0 ? { v: '▼ bajaste', s: XS.down } : { v: '= igual', s: XS.muted };
        }
        if (!it.w.deload && !it.w.comeback) { if (y != null) prev = y; prevBest = it.best; }
        sh.rows.push([{ d: dayKeyOf(it.w.date) }, { v: setText(it.best), s: XS.text }, y != null ? { v: y, s: repsMode ? XS.int : XS.dec } : { v: '', s: XS.text }, cmp]);
      }
      if (pts >= 2) sh.charts.push({ title: repsMode ? 'Repeticiones (mejor serie)' : `1RM estimado (${u})`, r1, r2: sh.rows.length - 1, catCol: 0, valCol: 2, fmt: repsMode ? '0' : '',
        cats: items.map(x => excelDate(dayKeyOf(x.w.date))), vals: items.map(valOf), at: [0, chartAt, 4, chartAt + CH - 1] });
      sh.rows.push([], []);
    }
    sheets.push(sh);
  }
  // Mi split: de cada split, la semana (qué rutina toca cada día), las series por semana y el rango de repeticiones
  // de cada músculo, y cada rutina con sus ejercicios, series, reps, RIR y descanso
  if (splits.length) {
    const sh = { name: splits.length > 1 ? 'Mis splits' : 'Mi split', cols: [11, 30, 10, 12, 12, 16, 22], rows: [], merges: [], heights: {}, charts: [], tables: [] };
    const rName = id => (db.routines.find(r => r.id === id) || {}).name || '(sin nombre)';
    splits.forEach((split, si) => {
      if (si) sh.rows.push([], []);
      sh.heights[sh.rows.length] = 32;
      sh.rows.push([{ v: split.name, s: XS.title }]);
      const days = split.days.slice(0, split.weeks);
      sh.rows.push([{ v: `${split.on ? 'Tu split activo' : 'Split guardado (no es el activo)'} · ${plural(days[0].r.filter(Boolean).length, 'día')} de entreno por semana${split.weeks > 1 ? ` · se repite cada ${split.weeks} semanas` : ''}`, s: XS.sub }]);
      sh.rows.push([]);
      days.forEach((w, i) => {
        block(sh, split.weeks > 1 ? `Semana ${i + 1}` : 'Tu semana', 2);
        sh.rows.push([{ v: 'Día', s: XS.head }, { v: 'Rutina', s: XS.head }]);
        DAY_NAMES.forEach((d, k) => { const id = w.r[k] && db.routines.some(r => r.id === w.r[k]) ? w.r[k] : null;
          sh.rows.push([{ v: d, s: XS.text }, id ? { v: rName(id), s: XS.bold } : { v: 'Descanso', s: XS.muted }]); });
        sh.rows.push([]);
      });
      // Series por semana y rango de repeticiones de cada músculo (cada ejercicio cuenta para su músculo principal)
      const { planned, missing } = myProgVolume(split), reps = new Map();
      for (const w of days) for (const rid of w.r) {
        const r = rid && db.routines.find(x => x.id === rid);
        for (const e of r ? r.exercises : []) {
          const nums = (hasRepsBy(e) ? e.goalRepsBy.slice(0, e.goalSets) : [e.goalReps]).join(' ').match(/\d+/g);
          if (!nums) continue;
          const z = zoneOfEx(e.name, e.guide), o = reps.get(z) || [Infinity, -Infinity];
          reps.set(z, [Math.min(o[0], ...nums.map(Number)), Math.max(o[1], ...nums.map(Number))]);
        }
      }
      // De más series a menos (sin músculo, al final). Va como tabla de Excel: con las flechas del título se ordena por músculo, series o repeticiones
      const zones = [...Object.keys(GUIDE_ZONES), ''].filter(z => planned.get(z) || reps.has(z))
        .sort((x, y) => (!x) - (!y) || (planned.get(y) || 0) - (planned.get(x) || 0) || (GUIDE_ZONES[x] || '').localeCompare(GUIDE_ZONES[y] || '', 'es'));
      if (zones.length) {
        block(sh, 'Series por semana de cada músculo', 7);
        const cols = ['Músculo', 'Series', 'Reps desde', 'Reps hasta', 'Volumen'], r1 = sh.rows.length + 1;
        sh.rows.push([{ v: '', s: XS.head }, ...cols.map((v, c) => ({ v, s: c === 0 || c === 4 ? XS.head : XS.headC })), { v: '', s: XS.head }]);
        for (const z of zones) {
          const n = round1(planned.get(z) || 0), rg = reps.get(z);
          const st = !z ? ['Sin guía de técnica', XS.muted] : !n ? ['Sin series objetivo', XS.muted] : n < VOL_RANGE[0] ? ['Pocas series', XS.down] : n > VOL_RANGE[1] ? ['Muchas series', XS.down] : ['En rango', XS.up];
          sh.rows.push([{ v: '', s: XS.text }, { v: z ? GUIDE_ZONES[z] : 'Sin músculo', s: XS.bold }, { v: n, s: XS.textC },
            rg ? { v: rg[0], s: XS.textC } : { v: '', s: XS.textC }, rg ? { v: rg[1], s: XS.textC } : { v: '', s: XS.textC }, { v: st[0], s: st[1] }, { v: '', s: XS.text }]);
        }
        sh.tables.push({ ref: `B${r1}:F${sh.rows.length}`, cols });
        sh.rows.push([{ v: 'Toca las flechas de los títulos (Músculo, Series, Reps) para ordenar la tabla como quieras.', s: XS.muted }]);
        sh.rows.push([{ v: `Para crecer, lo típico es de ${VOL_RANGE[0]} a ${VOL_RANGE[1]} series por semana de cada músculo.`, s: XS.muted }]);
        sh.rows.push([{ v: `Cada ejercicio cuenta para su músculo principal (el press banca, para pecho).${missing ? ` ${plural(missing, 'ejercicio')} sin series objetivo no ${missing === 1 ? 'se cuenta' : 'se cuentan'}.` : ''}`, s: XS.muted }]);
        if (split.weeks > 1) sh.rows.push([{ v: `Como se repite cada ${split.weeks} semanas, las series son el promedio por semana.`, s: XS.muted }]);
      }
      for (const id of splitIdsOf(split)) {
        const r = db.routines.find(x => x.id === id);
        sh.rows.push([]);
        block(sh, r.name || '(sin nombre)', 7);
        sh.rows.push(['#', 'Ejercicio', 'Series', 'Reps', 'RIR', 'Descanso', 'Detalles'].map((v, c) => ({ v, s: c === 1 || c === 6 ? XS.head : XS.headC })));
        if (!r.exercises.length) sh.rows.push([{ v: '', s: XS.text }, { v: 'Sin ejercicios', s: XS.muted }]);
        r.exercises.forEach((ex, j) => {
          const reps = hasRepsBy(ex) ? ex.goalRepsBy.slice(0, ex.goalSets).map(x => x || '–').join(' / ') : ex.goalReps || '';
          const extra = [(ex.ssNext || (j && r.exercises[j - 1].ssNext)) && 'Superserie', ex.dropset && 'Dropset', ex.side && 'Unilateral', ex.bw && 'Peso corporal'].filter(Boolean).join(' · ');
          sh.rows.push([{ v: j + 1, s: XS.intC }, { v: ex.name, s: XS.bold }, ex.goalSets ? { v: ex.goalSets, s: XS.intC } : { v: '', s: XS.text },
            { v: String(reps), s: XS.textC }, { v: ex.rir ? String(rirText(ex)) : '', s: XS.textC }, { v: ex.rest ? fmtRest(ex.rest) : '', s: XS.textC }, { v: extra, s: XS.muted }]);
        });
      }
    });
    sheets.push(sh);
  }
  if (bws.length || meas.length) {
    const sites = MEASURE_SITES.filter(([k]) => meas.some(e => e.m[k] != null));
    const hasBf = bws.some(e => e.bf != null), n = hasBf ? 4 : 3;
    const sh = { name: 'Peso y medidas', cols: [13, 13, ...Array.from({ length: Math.max(2, sites.length - 1) }, () => 14)], rows: [], merges: [], heights: { 0: 32 }, charts: [] };
    sh.rows.push([{ v: 'Mi peso y medidas', s: XS.title }]);
    if (bws.length) {
      const a = bws[0].kg, z = bws[bws.length - 1].kg, d = round1(z - a);
      sh.rows.push([{ v: bws.length > 1 ? `Empezaste en ${fmtNum(a)} kg y ahora pesas ${fmtNum(z)} kg (${d > 0 ? '+' : ''}${fmtNum(d)} kg)` : `Pesas ${fmtNum(z)} kg`, s: XS.sub }]);
      sh.rows.push([]);
      block(sh, 'Peso corporal', n);
      const chartAt = sh.rows.length;
      if (bws.length >= 2) for (let i = 0; i < CH; i++) sh.rows.push([]);
      sh.rows.push([{ v: 'Fecha', s: XS.head }, { v: 'Peso (kg)', s: XS.head }, { v: 'Cambio', s: XS.head }, ...(hasBf ? [{ v: '% de grasa', s: XS.head }] : [])]);
      const r1 = sh.rows.length;
      bws.forEach((e, i) => sh.rows.push([{ d: e.date }, { v: e.kg, s: XS.dec }, i ? { v: round1(e.kg - bws[i - 1].kg), s: XS.delta } : { v: '', s: XS.text },
        ...(hasBf ? [e.bf != null ? { v: e.bf, s: XS.dec } : { v: '', s: XS.text }] : [])]));
      if (bws.length >= 2) sh.charts.push({ title: 'Peso (kg)', r1, r2: sh.rows.length - 1, catCol: 0, valCol: 1,
        cats: bws.map(e => excelDate(e.date)), vals: bws.map(e => e.kg), at: [0, chartAt, n, chartAt + CH - 1] });
      sh.rows.push([], []);
    } else sh.rows.push([]);
    if (meas.length && sites.length) {
      block(sh, 'Medidas (cm)', sites.length + 1);
      sh.rows.push([{ v: 'Fecha', s: XS.head }, ...sites.map(([, label]) => ({ v: label, s: XS.head }))]);
      for (const e of meas) sh.rows.push([{ d: e.date }, ...sites.map(([k]) => (e.m[k] != null ? { v: e.m[k], s: XS.dec } : { v: '', s: XS.text }))]);
    }
    sheets.push(sh);
  }
  downloadFile(`desdel-historial-${todayKey()}.xlsx`, buildXlsx(sheets));
}

function exportWorkouts() {
  if (!db.workouts.length) { notice('Todavía no tienes entrenamientos para descargar.'); return; }
  const rows = [['Fecha', 'Rutina', 'Ejercicio', 'Serie', 'Peso', 'Unidad', 'Repeticiones', 'Repeticiones derecha (unilateral)', 'RIR', 'Nota']];
  for (const w of db.workouts.slice().sort((a, b) => (a.date < b.date ? -1 : 1))) {
    const day = dayKeyOf(w.date);
    for (const ex of w.exercises) {
      const unit = `${ex.unit}${ex.bw && ex.unit !== 'placas' ? ' (lastre)' : ''}`;
      ex.sets.forEach((st, j) => {
        rows.push([day, w.routineName || '', ex.name, j + 1, st.w, unit, st.r, ex.side ? st.r2 : null, st.rir, st.note || '']);
        for (const dr of st.drops || []) rows.push([day, w.routineName || '', ex.name, `${j + 1} (${dr.rp ? 'rest pause' : 'dropset'})`, dr.w, unit, dr.r, ex.side ? dr.r2 ?? null : null, null, '']);
      });
    }
  }
  downloadCsv(`desdel-entrenamientos-${todayKey()}.csv`, rows);
}
function exportBody() {
  const byDay = new Map(), at = d => byDay.get(d) || byDay.set(d, {}).get(d);
  for (const e of db.bodyweight) Object.assign(at(e.date), { kg: e.kg, bf: e.bf });
  for (const e of db.measures) Object.assign(at(e.date), e.m);
  if (!byDay.size) { notice('Todavía no tienes peso ni medidas para descargar.'); return; }
  const sites = MEASURE_SITES.filter(([k]) => db.measures.some(e => e.m[k] != null));
  const rows = [['Fecha', 'Peso (kg)', '% de grasa', ...sites.map(([, label]) => `${label} (cm)`)]];
  for (const d of [...byDay.keys()].sort()) { const e = byDay.get(d); rows.push([d, e.kg, e.bf, ...sites.map(([k]) => e[k])]); }
  downloadCsv(`desdel-peso-y-medidas-${todayKey()}.csv`, rows);
}

// ---------- Modo coach ----------
// El atleta se vincula con el código de coach (coachLinks/{atleta}). El coach ve sus datos (solo mirar) y le cambia
// las rutinas: los cambios quedan en coachLinks/{atleta}/edits y la app del atleta los aplica sola.
let myCoach = null;                 // tu vínculo como atleta (null = sin coach)
let stopMyCoach = () => {}, stopCoachEdits = () => {};
let students = [], studentsLoaded = false, stopStudents = () => {};
// Plan del coach: gratis ve a sus 5 primeros atletas; Coach hasta 20; Coach Pro sin límite.
// El servidor le da a cada atleta su puesto (slot: 1, 2, 3… por orden de llegada) y las reglas de Firestore lo hacen cumplir.
let coachPlan = null, coachPlanLoaded = false, stopPlan = () => {}, slotSyncBusy = false, slotSyncAt = 0, slotSyncTimer = null;
let planPeriod = 'mes', planBusy = null, payResult = null;
const FREE_STUDENTS = 5;
const PLAN_INFO = {
  coach: { name: 'Coach', max: 20, mes: 4990, anual: 49990 },
  pro: { name: 'Coach Pro', max: 0, mes: 9990, anual: 99990 },
};
const fmtCLP = n => `$${Math.round(n).toLocaleString('es-CL')}`;
const planActive = () => !!coachPlan && coachPlan.until > Date.now();
const studentLimit = () => (planActive() ? coachPlan.max || Infinity : FREE_STUDENTS);
// Sin puesto todavía (recién vinculado) o sin poder leer el plan: se muestra normal (las reglas deciden igual)
const canSeeStudent = l => !coachPlanLoaded || !l.slot || l.slot <= FREE_STUDENTS || (planActive() && (!coachPlan.max || l.slot <= coachPlan.max));
const planDaysLeft = () => (coachPlan ? Math.ceil((coachPlan.until - Date.now()) / 864e5) : 0);
// Puestos 1, 2, 3… sin huecos; si falta alguno (atleta nuevo o uno que se fue), el servidor los ordena
const slotsOk = list => list.map(l => l.slot || 0).sort((x, y) => x - y).every((v, k) => v === k + 1);
// Como máximo una vez cada 10 segundos; si toca antes, queda programada (así un atleta nuevo siempre recibe su puesto)
function syncSlots(force = false) {
  if (slotSyncBusy || slotSyncTimer || viewing || !cloud.coachSync) return;
  const wait = force ? 0 : slotSyncAt + 10000 - Date.now();
  if (wait > 0) { slotSyncTimer = setTimeout(() => { slotSyncTimer = null; if (!slotsOk(students)) syncSlots(true); }, wait); return; }
  slotSyncBusy = true; slotSyncAt = Date.now();
  cloud.coachSync().catch(e => console.warn('coachSync', e)).finally(() => { slotSyncBusy = false; });
}
let myCoachLoaded = false;
let coachComments = {}, stopComments = () => {};   // atleta: comentarios de tu coach por entreno
let viewing = null;                 // atleta que estás viendo: { uid, name, own (tus datos), base (sus rutinas), queued }
let coachCodeBusy = false, coachCodeError = false;
const me = () => (viewing ? viewing.own : db);   // tus propios datos, aunque estés viendo a un atleta
const dataUid = () => (viewing ? viewing.uid : user.uid);
const coachOn = () => !!me().body.coach;
const coachLink = code => `${location.origin}${location.pathname}?k=${code}`;
const coachInviteText = code => `Vincúlate conmigo como tu coach en Desdel 💪\n\nToca el link:\n${coachLink(code)}\n\n` +
  `Si no se abre, abre Desdel, toca el ícono de mensajes (arriba a la derecha en Inicio) → Tengo coach y pega este código: ${fmtCode(code)}`;

// Pantallas que se pueden mirar de un atleta; las de VIEW_EXIT te devuelven a tus datos
const VIEW_OK = ['', 'chat', 'rutinas', 'rutina', 'programas', 'miprograma', 'listos', 'programa', 'dieta', 'objetivo', 'historial', 'sesion', 'progreso', 'ejercicio', 'peso', 'grasa', 'medidas', 'fotos', 'nutricion', 'sueno', 'agua'];
const VIEW_EXIT = ['social', 'gymbro', 'perfil', 'privacidad', 'cuenta', 'alumnos', 'coach', 'asignar', 'estadisticas'];
// Lo que se puede tocar mirando a un atleta, y lo extra en el editor de rutinas
const VIEW_SAFE = new Set(['back', 'view-exit', 'view-train', 'rm-calc', 'rm-unit', 'conv', 'prog-gym', 'prog-mach', 'routine-new', 'video-open', 'vid-toggle', 'info', 'toggle-sec', 'range', 'toggle-history', 'hist-month', 'hist-day', 'skin-view', 'measure-view',
  'prog-open', 'prog-close', 'prog-filter', 'prog-retry', 'week-sum', 'week-day', 'guide-view', 'guide-close', 'explore-zone', 'explore-open', 'explore-back', 'explore-close', 'go-ex', 'prev-ex', 'next-ex', 'prog-rid', 'thumb-play']);
const VIEW_ROUTINE = new Set(['exprog-add', 'exprog-rm', 'exprog-pos', 'exprog-del', 'reps-by', 'toggle-drop', 'toggle-bw', 'toggle-ss', 'toggle-rir', 'toggle-unit', 'move', 'ex-open', 'ex-close', 'del-ex', 'dup-routine', 'del-routine',
  'guide-pick', 'guide-change', 'guide-set', 'guide-pick-close', 'explore-list', 'explore-add', 'explore-add-custom']);
const VIEW_PROGRAM = new Set(['myprog-new', 'myprog-weeks', 'myprog-stop', 'myprog-use', 'myprog-del', 'prog-level', 'prog-days', 'prog-add', 'prog-add-one']);
const VIEW_NUTRI = new Set(['item-swap', 'swap-pick', 'swap-by', 'swap-again', 'swap-cancel', 'swap-ok', 'diet-new', 'nutri-use', 'diet-link', 'diet-done', 'diet-del', 'meal-add', 'meal-dup', 'meal-del', 'item-del', 'item-mode', 'add-mode', 'pick-food', 'pace-dir', 'set-activity']);
const CHAT_BLOCK = new Set(['attach', 'attach-pick', 'attach-send', 'msg-add', 'gymbro-del']);   // usan tus datos: no mientras ves a un atleta
const viewAllowed = action => VIEW_SAFE.has(action) || action === 'student-del'
  || (routeParts()[0] === 'chat' && !CHAT_BLOCK.has(action)) || (routeParts()[0] === 'rutina' && VIEW_ROUTINE.has(action))
  || (['programas', 'miprograma', 'listos', 'programa'].includes(routeParts()[0]) && VIEW_PROGRAM.has(action))
  || (['nutricion', 'dieta', 'objetivo'].includes(routeParts()[0]) && VIEW_NUTRI.has(action))
  || (routeParts()[0] === '' && (action === 'deload-on' || action === 'deload-off'));
const viewOnlyMsg = () => `Estás viendo los datos de ${viewing.name}. Puedes ver todo y cambiar sus rutinas, splits y dieta, pero no anotar ni borrar sus registros.`;
const viewBarHtml = () => `<div class="view-top"><div class="view-bar"><span class="grow"><span class="muted small">Modo coach</span><strong>${esc(viewing.name)}</strong></span>
  ${chats.some(c => c.id === [user.uid, viewing.uid].sort().join('_')) ? `<a class="btn small-btn" href="#/chat/${[user.uid, viewing.uid].sort().join('_')}">Chat</a>` : ''}
  <button class="btn small-btn" data-action="view-exit">Salir</button></div>
  ${viewing.own.draft ? `<button class="view-train" data-action="view-train"><span class="grow"><span class="muted small">Tu entreno en curso</span>
    <strong class="vt-text">${esc(viewTrainText())}</strong></span><span class="btn small-btn">Volver</span></button>` : ''}</div>`;
// "Pecho espalda · 34:43 · Descanso 1:20": tu entreno mientras ves a un atleta
function viewTrainText() {
  const d = viewing && viewing.own.draft;
  if (!d) return '';
  const t = d.timer, left = t ? Math.ceil((t.endsAt - Date.now()) / 1000) : 0;
  return `${d.routineName || 'Entreno'} · ${elapsedClock(d.start)}${t ? (left > 0 ? ` · Descanso ${fmtRest(left)}` : ' · ¡A darle!') : ''}`;
}

function startCoach(uid) {
  stopMyCoach = cloud.listenCoachLink(uid, link => {
    const had = myCoach;
    myCoach = link;
    myCoachLoaded = true;
    if (link && link.summary && Array.isArray(link.summary.log)) coachLog = link.summary.log;
    if (!link) coachLog = [];
    if (link && !had) {
      stopCoachEdits = cloud.listenCoachEdits(uid, onCoachEdits);
      stopComments = cloud.listenCoachComments(uid, list => {
        coachComments = Object.fromEntries(list.map(c => [c.id, c]));
        if (['sesion', 'historial'].includes(routeParts()[0])) refresh();
      });
      scheduleCoachSummary();
    }
    if (!link && had) { stopCoachEdits(); stopCoachEdits = () => {}; stopComments(); stopComments = () => {}; coachComments = {}; }
    if (['social', 'coach', '', 'checkin'].includes(routeParts()[0])) refresh();
  });
  if (coachOn()) startStudents(uid);
}
function startStudents(uid) {
  stopStudents();
  studentsLoaded = false;
  stopStudents = cloud.listenStudents(uid, list => {
    students = list; studentsLoaded = true;
    if (!slotsOk(list)) syncSlots();
    if (['social', 'alumnos', 'planes', 'asignar'].includes(routeParts()[0])) refresh();
  }, () => { studentsLoaded = true; });
  stopPlan();
  coachPlanLoaded = false;
  stopPlan = cloud.listenPlan ? cloud.listenPlan(uid, p => {
    coachPlan = p; coachPlanLoaded = true;
    if (['social', 'alumnos', 'planes', 'asignar'].includes(routeParts()[0])) refresh();
  }, e => console.warn('plan', e)) : () => {};   // sin poder leerlo, no se muestra la barra ni se bloquea a nadie
  syncSlots(true);   // la primera vez crea la prueba gratis de 1 mes
}
function stopCoach() {
  stopMyCoach(); stopMyCoach = () => {};
  stopCoachEdits(); stopCoachEdits = () => {};
  stopComments(); stopComments = () => {}; coachComments = {};
  stopStudents(); stopStudents = () => {};
  stopPlan(); stopPlan = () => {}; coachPlan = null; coachPlanLoaded = false;
  myCoach = null; myCoachLoaded = false; students = []; studentsLoaded = false;
  if (viewing) { viewing = null; document.body.classList.remove('viewing'); }
}
function setCoachMode(on) {
  db.body.coach = on || undefined;
  if (!on) delete db.body.coach;
  save();
  if (on) startStudents(user.uid); else { stopStudents(); stopStudents = () => {}; students = []; stopPlan(); stopPlan = () => {}; coachPlan = null; }
  if (on && routeParts()[0] !== 'alumnos') go('#/alumnos'); else render();
}

// Tu código de coach (se guarda en tu cuenta para que sea el mismo en todos tus teléfonos)
async function ensureCoachCode() {
  if (me().body.coachCode || coachCodeBusy || coachCodeError || viewing) return;
  coachCodeBusy = true;
  for (let attempt = 0; attempt < 3; attempt++) {
    const code = newCode();
    try {
      await withTimeout(cloud.createCoachCode(code, { ownerUid: user.uid, ownerName: user.username || '' }));
      db.body.coachCode = code;
      save();
      break;
    } catch (e) {
      if (e.code === 'permission-denied' && attempt < 2) continue;
      coachCodeError = true;
      break;
    }
  }
  coachCodeBusy = false;
  if (routeParts()[0] === 'alumnos') refresh();
}

// Resumen para el panel del coach (lo escribe tu teléfono, así el coach lee un solo documento por atleta)
function coachSummary() {
  const last = db.workouts[db.workouts.length - 1], bw = db.bodyweight[db.bodyweight.length - 1], wk = weekSummary(0);
  const since = Date.now() - 30 * 864e5;
  return {
    last: last ? { date: last.date, name: last.routineName || '' } : null,
    week: wk.done, planned: wk.planned ?? null,
    month: db.workouts.filter(w => Date.parse(w.date) >= since).length,
    kg: bw ? bw.kg : null, kgDate: bw ? bw.date : null, kgN: db.bodyweight.length,
    log: coachLog,
    lastCheckin: lastCheckin || lastCheckinAt() || null,
  };
}
// Rutinas que te cambió tu coach (las últimas 15)
let coachLog = [];
let summaryTimer = null;
function scheduleCoachSummary() {
  if (!myCoach || viewing) return;
  clearTimeout(summaryTimer);
  summaryTimer = setTimeout(pushCoachSummary, 3000);
}
async function pushCoachSummary() {
  if (!myCoach || viewing || !user || status !== 'ready') return;
  const data = { summary: coachSummary(), studentName: user.username || '' }, json = stable(data), key = `desdel-coach-resumen-${user.uid}`;
  if (localStorage.getItem(key) === json) return;
  try { await cloud.updateCoachLink(user.uid, data); localStorage.setItem(key, json); } catch (e) { /* se intenta en el próximo cambio */ }
}

// Qué cambió tu coach en una rutina, en palabras ("Sentadilla: series 3 → 4")
function routineChanges(o, n) {
  if (!o) return [];
  const out = [], reps = ex => (hasRepsBy(ex) ? ex.goalRepsBy.slice(0, ex.goalSets).map(x => x || '–').join(' / ') : ex.goalReps || '');
  const rest = ex => (ex.rest ? fmtRest(ex.rest) : '');
  const ch = (label, a, b) => (String(a ?? '') !== String(b ?? '') ? `${label} ${a || '–'} → ${b || '–'}` : null);
  const onOff = (label, a, b) => (!!a !== !!b ? `${label} ${b ? 'activado' : 'desactivado'}` : null);
  if (o.name !== n.name) out.push(`Nombre: ${o.name} → ${n.name}`);
  const old = new Map(o.exercises.map(x => [x.id, x]));
  for (const ex of n.exercises) {
    const a = old.get(ex.id);
    if (!a) { out.push(`Agregó ${ex.name}${ex.goalSets ? ` (${plural(ex.goalSets, 'serie')}${reps(ex) ? ` × ${reps(ex)}` : ''})` : ''}`); continue; }
    const parts = [ch('series', a.goalSets, ex.goalSets), ch('repeticiones', reps(a), reps(ex)),
      !!a.rir !== !!ex.rir ? `RIR ${ex.rir ? `activado${rirText(ex) ? ` (${rirText(ex)})` : ''}` : 'desactivado'}` : ex.rir ? ch('RIR', rirText(a), rirText(ex)) : null,
      ch('descanso', rest(a), rest(ex)), onOff('dropset', a.dropset, ex.dropset), onOff('peso corporal', a.bw, ex.bw),
      ch('unidad', a.unit, ex.unit), a.guide !== ex.guide ? 'cambió la técnica' : null].filter(Boolean);
    if (a.name !== ex.name) out.push(`Cambió ${a.name} por ${ex.name}${parts.length ? ` (${parts.join(', ')})` : ''}`);
    else if (parts.length) out.push(`${ex.name}: ${parts.join(', ')}`);
  }
  for (const a of o.exercises) if (!n.exercises.some(x => x.id === a.id)) out.push(`Quitó ${a.name}`);
  const same = o.exercises.filter(x => n.exercises.some(y => y.id === x.id)).map(x => x.id).join(), now = n.exercises.filter(x => old.has(x.id)).map(x => x.id).join();
  if (same !== now) out.push('Cambió el orden de los ejercicios');
  // Superseries: qué ejercicio va unido al siguiente (solo entre los que estaban y siguen)
  const pairs = r => { const ids = r.exercises.filter(x => old.has(x.id) && n.exercises.some(y => y.id === x.id)).map(x => x.id);
    return r.exercises.filter((x, k) => x.ssNext && r.exercises[k + 1]).map((x, k, arr) => x.id).filter(id => ids.includes(id)).join(); };
  if (same === now && pairs(o) !== pairs(n)) out.push('Cambió las superseries');
  return out;
}

// Rutinas que te cambió tu coach: se aplican y se borran de la nube
// Un cambio del coach: { routine } | { program } | { plan } | { deleted, kind }.
// Se guarda con el id de la rutina, 'prog_' + id del programa, o 'plan' (el programa activo)
const editKind = ed => ed.kind || ['program', 'plan', 'diet', 'nutri', 'target', 'deload'].find(k => k in ed) || 'routine';
const KIND_ORDER = { routine: 0, program: 1, plan: 2, diet: 3, nutri: 4, target: 5, deload: 6 };   // primero las rutinas, que el split usa
// Objetivo de calorías (Nutrición → Objetivo): ritmo y actividad
const targetOf = b => ({ paceMonth: b.paceMonth ?? null, pace: b.pace ?? null, paceAmt: b.paceAmt ?? null, activity: b.activity ?? null });
const dietFood = (d, id) => (d.nutrition.foods.find(f => f.id === id) || BASE_BY_ID.get(id) || {}).name || 'un alimento';
const itemQty = (d, it) => { const f = d.nutrition.foods.find(x => x.id === it.foodId) || BASE_BY_ID.get(it.foodId);
  return it.n != null ? `${fmtNum(it.n)} u` : `${fmtNum(it.g)}${isUnit(f) ? ' u' : ' g'}`; };
function dietChanges(d, o, n) {
  if (!o) return [];
  const out = [], om = new Map(o.meals.map(m => [m.id, m]));
  if (o.name !== n.name) out.push(`Nombre: ${o.name} → ${n.name}`);
  for (const m of n.meals) {
    const a = om.get(m.id);
    if (!a) { out.push(`Agregó ${m.name}${m.items.length ? `: ${m.items.map(it => dietFood(d, it.foodId)).join(', ')}` : ''}`); continue; }
    const before = new Map(a.items.map(it => [it.foodId, it]));
    for (const it of m.items) {
      const b = before.get(it.foodId);
      if (!b) out.push(`${m.name}: agregó ${dietFood(d, it.foodId)} (${itemQty(d, it)})`);
      else if (itemQty(d, b) !== itemQty(d, it)) out.push(`${m.name}: ${dietFood(d, it.foodId)} ${itemQty(d, b)} → ${itemQty(d, it)}`);
    }
    for (const it of a.items) if (!m.items.some(x => x.foodId === it.foodId)) out.push(`${m.name}: quitó ${dietFood(d, it.foodId)}`);
    if (a.name !== m.name) out.push(`${a.name} ahora se llama ${m.name}`);
  }
  for (const a of o.meals) if (!n.meals.some(m => m.id === a.id)) out.push(`Quitó ${a.name}`);
  return out;
}
// Ejercicios de una rutina del coach: si ya tienes uno con el mismo nombre, se usa el tuyo (así sigue tu historial)
function remapExercises(d, old, r) {
  const keyOf = n => String(n || '').trim().toLowerCase(), mine = new Map(), oldIds = new Set((old ? old.exercises : []).map(e => e.id));
  for (const x of d.routines) for (const e of x.exercises) if (!mine.has(keyOf(e.name))) mine.set(keyOf(e.name), e.id);
  for (const w of d.workouts) for (const e of w.exercises) if (!mine.has(keyOf(e.name))) mine.set(keyOf(e.name), e.exerciseId);
  const used = new Set();
  return { ...r, exercises: r.exercises.map(e => {
    let id = e.id;
    if (!oldIds.has(id) && mine.has(keyOf(e.name))) id = mine.get(keyOf(e.name));
    if (used.has(id)) id = uid();
    used.add(id);
    return id === e.id ? e : { ...e, id };
  }) };
}
const byKind = (a, b) => KIND_ORDER[editKind(a)] - KIND_ORDER[editKind(b)] || (a.at || 0) - (b.at || 0);
const progName = (d, id) => ((d.programs.find(x => x.id === id) || {}).name || 'un split');
function programChanges(d, o, n) {
  if (!o) return [];
  const rn = id => (id ? (d.routines.find(r => r.id === id) || {}).name || 'una rutina' : 'Descanso');
  const out = [];
  if (o.name !== n.name) out.push(`Nombre: ${o.name} → ${n.name}`);
  if (o.weeks !== n.weeks) out.push(`Ahora se repite cada ${plural(n.weeks, 'semana')}`);
  n.days.slice(0, n.weeks).forEach((wk, w) => wk.r.forEach((id, k) => {
    const was = ((o.days[w] || {}).r || [])[k] || null;
    if (was !== (id || null)) out.push(`${n.weeks > 1 ? `Semana ${w + 1}, ` : ''}${DAY_NAMES[k]}: ${rn(was)} → ${rn(id)}`);
  }));
  return out;
}
function applyEditTo(d, ed) {
  const kind = editKind(ed), n = d.nutrition;
  if (kind === 'diet') {
    const did = ed.id.replace(/^diet_/, ''), k = n.diets.findIndex(x => x.id === did);
    if (ed.deleted) {
      if (k < 0) return null;
      const name = n.diets[k].name;
      n.diets.splice(k, 1);
      if (n.activeDietId === did) n.activeDietId = n.diets[0] ? n.diets[0].id : null;
      return { text: `Eliminó la dieta ${name}` };
    }
    if (!ed.diet || (k >= 0 && stable(n.diets[k]) === stable(ed.diet))) return null;
    const changes = dietChanges(d, k < 0 ? null : n.diets[k], ed.diet);
    if (k < 0) n.diets.push(ed.diet); else n.diets[k] = ed.diet;
    return { text: k < 0 ? `Te creó la dieta ${ed.diet.name || ''} (${plural(ed.diet.meals.length, 'comida')})` : `Cambió la dieta ${ed.diet.name || ''}`, changes };
  }
  if (kind === 'nutri') {
    const x = ed.nutri || {}, out = [];
    if ((x.activeDietId || null) !== (n.activeDietId || null)) {
      n.activeDietId = x.activeDietId || null;
      if (n.activeDietId) out.push(`Tu dieta ahora es ${(n.diets.find(y => y.id === n.activeDietId) || {}).name || 'otra'}`);
    }
    if (stable(x.dietLinks || null) !== stable(n.dietLinks || null)) {
      if (x.dietLinks) n.dietLinks = x.dietLinks; else delete n.dietLinks;
      out.push('Cambió qué dieta va cada día');
    }
    return out.length ? { text: 'Cambió tu dieta', changes: out } : null;
  }
  if (kind === 'target') {
    const b = d.body, before = targetOf(b), t = ed.target || {};
    if (stable(before) === stable(targetOf({ ...b, ...t }))) return null;
    for (const [k2, v] of Object.entries(t)) { if (v == null) delete b[k2]; else b[k2] = v; }
    const out = [], act = v => (ACTIVITY.find(a => a[0] === v) || [])[1] || '–';
    if (paceMonth(before) !== paceMonth(b)) out.push(`Ritmo: ${paceLabel(paceMonth(before))} → ${paceLabel(paceMonth(b))} al mes`);
    if ((before.activity || null) !== (b.activity || null)) out.push(`Actividad: ${act(before.activity)} → ${act(b.activity)}`);
    return { text: 'Cambió tu objetivo de calorías', changes: out };
  }
  if (kind === 'deload') {
    if ((d.body.deload || null) === (ed.deload || null)) return null;
    if (ed.deload) { d.body.deload = ed.deload; delete d.body.deloadAsk; } else { delete d.body.deload; if (ed.deloadAsk) d.body.deloadAsk = ed.deloadAsk; }
    return { text: ed.deload ? 'Te activó una semana de descarga: esta semana, la mitad de las series y 10% menos de peso' : 'Quitó tu semana de descarga' };
  }
  if (kind === 'plan') {
    const before = d.plan && d.plan.prog;
    if (stable(d.plan || null) === stable(ed.plan || null)) return null;
    d.plan = ed.plan || null;
    if (!d.plan) return before ? { text: 'Dejó de usar tu split activo' } : null;
    return d.plan.prog && d.plan.prog !== before ? { text: `Activó el split ${progName(d, d.plan.prog)}` } : null;   // los días ya se avisan en el split
  }
  if (kind === 'program') {
    const pid = ed.id.replace(/^prog_/, ''), k = d.programs.findIndex(x => x.id === pid);
    if (ed.deleted) {
      if (k < 0) return null;
      const name = d.programs[k].name;
      d.programs.splice(k, 1);
      return { text: `Eliminó el split ${name}` };
    }
    if (!ed.program) return null;
    if (k >= 0 && stable(d.programs[k]) === stable(ed.program)) return null;   // ya estaba así
    const changes = programChanges(d, k < 0 ? null : d.programs[k], ed.program);
    if (k < 0) d.programs.push(ed.program); else d.programs[k] = ed.program;
    return { text: k < 0 ? `Te creó el split ${ed.program.name || ''} (${plural(myProgDays(ed.program.days), 'día')} por semana)` : `Cambió el split ${ed.program.name || ''}`, changes };
  }
  const k = d.routines.findIndex(r => r.id === ed.id);
  if (ed.deleted) {
    if (k < 0) return null;
    const name = d.routines[k].name;
    d.routines.splice(k, 1);
    return { text: `Eliminó la rutina ${name}` };
  }
  if (!ed.routine) return null;
  const r = remapExercises(d, k < 0 ? null : d.routines[k], ed.routine);
  if (k >= 0 && stable(d.routines[k]) === stable(r)) return null;   // ya estaba así
  const changes = routineChanges(k < 0 ? null : d.routines[k], r);
  if (k < 0) d.routines.push(r); else d.routines[k] = r;
  return { text: k < 0 ? `Te creó la rutina ${r.name || ''} (${plural(r.exercises.length, 'ejercicio')})` : `Cambió la rutina ${r.name || ''}`, changes };
}
const appliedEdits = new Set();   // cambios del coach ya aplicados en esta sesión
function onCoachEdits(list) {
  if (!list.length || status !== 'ready' || !user) return;
  if (viewing) { viewing.queued.push(() => onCoachEdits(list)); return; }
  const done = [];
  for (const ed of list.sort(byKind)) {
    const key = `${ed.id}:${ed.at}`;
    if (appliedEdits.has(key)) continue;
    appliedEdits.add(key);
    const r = applyEditTo(db, ed);
    if (r) done.push(r);
    cloud.deleteCoachEdit(user.uid, ed.id).catch(() => {});
  }
  save();
  refresh();
  if (!done.length) return;
  // Queda anotado en el resumen (se ve en Mi coach, en todos tus teléfonos)
  const now = Date.now();
  coachLog = [...done.map(r => ({ text: r.text, at: now, ...(r.changes && r.changes.length ? { changes: r.changes.slice(0, 8) } : {}) })), ...coachLog].slice(0, 15);
  if (myCoach) cloud.updateCoachLink(user.uid, { summary: coachSummary() }).catch(() => {});
  // Aviso con el detalle de lo que cambió
  const who = (myCoach && myCoach.coachName) || 'Tu coach';
  const lines = done.map(r => {
    const ch = (r.changes || []).slice(0, 6), more = (r.changes || []).length - ch.length;
    return [r.text + (ch.length ? ':' : '.'), ...ch.map(x => `• ${x}`), ...(more > 0 ? [`• y ${plural(more, 'cambio')} más`] : [])].join('\n');
  });
  notice(`${who} cambió tu entrenamiento\n\n${lines.join('\n\n')}\n\nLo ves también en Mensajes → Tu coach.`);
}

// Copia de los entrenos de cada atleta en este teléfono (IndexedDB), para bajar solo lo que cambió
const idb = (() => {
  let conn = null;
  const open = () => conn || (conn = new Promise((res, rej) => {
    const r = indexedDB.open('desdel-coach', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('alumnos');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const run = async (mode, fn) => {
    const c = await open();
    return new Promise((res, rej) => {
      const t = c.transaction('alumnos', mode), q = fn(t.objectStore('alumnos'));
      t.oncomplete = () => res(q && q.result);
      t.onerror = () => rej(t.error);
    });
  };
  return { get: k => run('readonly', st => st.get(k)).catch(() => null), set: (k, v) => run('readwrite', st => st.put(v, k)).catch(() => {}) };
})();
async function loadStudentData(sUid) {
  const key = `${user.uid}:${sUid}`, cached = (await idb.get(key)) || { workouts: [], wAt: 0 };
  const [main, ws, edits, comments, checkins] = await withTimeout(Promise.all([cloud.fetchMain(sUid), cloud.fetchWorkoutsSince(sUid, cached.wAt),
    cloud.listCoachEdits(sUid), cloud.listCoachComments(sUid), cloud.listCheckins(sUid)]));
  const byId = new Map(cached.workouts.map(w => [w.id, w]));
  for (const c of ws.changes) { if (c.removed) byId.delete(c.id); else byId.set(c.id, c.data); }
  const workouts = [...byId.values()];
  idb.set(key, { workouts, wAt: ws.wAt });
  return { main, workouts, edits, comments, checkins };
}
// Coach: mirar los datos de un atleta (los tuyos quedan guardados aparte)
async function viewStudent(link, btn) {
  // Con un entreno en curso también se puede: queda en tus datos (viewing.own) y sigue contando; arriba sale "Volver"
  await busy(btn, 'Cargando…', async () => {
    while (syncing) await new Promise(r => setTimeout(r, 100));   // que termine de subir lo tuyo
    let data;
    try { data = await loadStudentData(link.studentUid); } catch (e) {
      return notice(`No se pudieron cargar los datos de ${link.studentName || 'tu atleta'}. Revisa tu internet e intenta de nuevo.`);
    }
    const sdb = dbFromCloud(data.main, data.workouts);
    for (const ed of data.edits.sort(byKind)) applyEditTo(sdb, ed);   // cambios que aún no le llegan
    viewing = { uid: link.studentUid, name: link.studentName || 'tu atleta', own: db, base: null, queued: [],
      comments: Object.fromEntries(data.comments.map(c => [c.id, c])), checkins: data.checkins };
    db = sdb;
    dietLinks();   // se arma igual que en su app, para que no cuente como un cambio tuyo
    viewing.base = coachMap(sdb);
    progList = null; progFull.clear(); progUid = null;
    markCheckinSeen(link);
    go('#/');
    render();
  });
}
// Lo que el coach puede cambiar del atleta, para saber qué enviarle
const coachMap = d => ({
  r: Object.fromEntries(d.routines.map(x => [x.id, stable(x)])),
  p: Object.fromEntries(d.programs.map(x => [x.id, stable(x)])),
  plan: stable(d.plan || null),
  d: Object.fromEntries(d.nutrition.diets.map(x => [x.id, stable(x)])),
  nutri: stable({ a: d.nutrition.activeDietId || null, l: d.nutrition.dietLinks || null }),
  target: stable(targetOf(d.body)),
  deload: d.body.deload || null,
});
function exitViewing() {
  if (!viewing) return;
  pushCoachEdits();
  const v = viewing;
  viewing = null;
  db = v.own;
  progList = null; progFull.clear(); progUid = null;
  openEx = null;
  document.body.classList.remove('viewing');
  for (const f of v.queued) f();
  if (routeParts()[0] === '' || VIEW_OK.includes(routeParts()[0])) location.replace('#/alumnos');
  else render();
}
// Envía al atleta las rutinas y programas que cambiaste (o borraste) y su programa activo
let editTimer = null;
function scheduleCoachEdits() { clearTimeout(editTimer); editTimer = setTimeout(pushCoachEdits, 700); }
function pushCoachEdits() {
  clearTimeout(editTimer);
  if (!viewing) return;
  const v = viewing, now = coachMap(db), at = Date.now(), by = user.uid, jobs = [];
  const put = (id, data) => jobs.push(cloud.putCoachEdit(v.uid, id, { ...data, at, by }));
  for (const [id, j] of Object.entries(now.r)) if (v.base.r[id] !== j) put(id, { routine: clone(db.routines.find(x => x.id === id)) });
  for (const id of Object.keys(v.base.r)) if (!(id in now.r)) put(id, { deleted: true, kind: 'routine' });
  for (const [id, j] of Object.entries(now.p)) if (v.base.p[id] !== j) put(`prog_${id}`, { program: clone(db.programs.find(x => x.id === id)) });
  for (const id of Object.keys(v.base.p)) if (!(id in now.p)) put(`prog_${id}`, { deleted: true, kind: 'program' });
  if (now.plan !== v.base.plan) put('plan', { plan: db.plan ? clone(db.plan) : null });
  for (const [id, j] of Object.entries(now.d)) if (v.base.d[id] !== j) put(`diet_${id}`, { diet: clone(db.nutrition.diets.find(x => x.id === id)) });
  for (const id of Object.keys(v.base.d)) if (!(id in now.d)) put(`diet_${id}`, { deleted: true, kind: 'diet' });
  if (now.nutri !== v.base.nutri) put('nutri', { nutri: { activeDietId: db.nutrition.activeDietId || null, dietLinks: db.nutrition.dietLinks ? clone(db.nutrition.dietLinks) : null } });
  if (now.target !== v.base.target) put('target', { target: targetOf(db.body) });
  if (now.deload !== v.base.deload) put('deload', { deload: db.body.deload || null, deloadAsk: db.body.deloadAsk || null });
  v.base = now;
  if (jobs.length) Promise.all(jobs).then(() => showNote(`Enviado a ${v.name} ✓`), () => notice(`No se pudo enviar el cambio a ${v.name}. Revisa tu internet.`));
}

// Mirando a un atleta, los textos de la app hablan de él ("Hoy a Juan le toca", "Programas de Juan")
const POV = n => [
  [/^Hoy te toca:/, `Hoy a ${n} le toca:`], [/^Hoy ya entrenaste /, `Hoy ya entrenó `], [/^Hoy: descanso$/, `Hoy ${n} descansa`],
  [/^Entrenaste$/, 'Entrenó'], [/^Te toca$/, 'Le toca'], [/^Tu semana$/, `Semana de ${n}`], [/^Tu peso de hoy · último (.*)$/, 'Último peso: $1'], [/^Tu peso de hoy$/, 'Todavía no anota su peso'],
  [/^Mis splits$/i, `Splits de ${n}`], [/^Mis dietas$/, 'Dietas'], [/^Mis alimentos$/, 'Alimentos'],
  [/^Es el que estás usando: lo que cambies aquí se aplica a tu semana\.$/, `Es el que ${n} está usando: lo que cambies aquí se aplica a su semana.`],
  [/^Tu dieta tiene/, 'Su dieta tiene'], [/que tu objetivo/, 'que su objetivo'], [/^Tus kcal objetivo$/, `Kcal objetivo de ${n}`],
  [/^Referencia para armar tu dieta$/, 'Referencia para armar su dieta'], [/^Para mantener tu peso$/, 'Para mantener su peso'],
  [/^¿Qué quieres\?$/i, `¿Qué quiere ${n}?`], [/^Horas que dormiste cada noche$/, 'Horas que durmió cada noche'], [/^Te faltan/, 'Le faltan'],
  [/^Fotos de progreso privadas: solo tú las ves\.$/, `Fotos de progreso de ${n}.`],
  [/^Todavía no tienes fotos\..*$/, `${n} todavía no tiene fotos de progreso.`],
  [/^Para ver tu FFMI falta tu % de grasa.*$/, 'Para ver su FFMI falta su % de grasa.'],
  [/^Todavía no agregas alimentos propios\..*$/, `${n} no tiene alimentos propios.`],
  [/^Cada día la app elige sola la dieta de la rutina que te toca en tu split activo \(o la que entrenaste\), o la de descanso\.$/,
    'Cada día la app elige sola la dieta de la rutina que le toca en su split activo (o la que entrenó), o la de descanso.'],
  [/^Aquí armas la rutina:.*$/, `Aquí armas la rutina de ${n}: ejercicios, series y repeticiones. Los pesos de cada serie los anota al entrenar.`],
  [/^Elige tu nivel y cuántos días puedes entrenar\..*$/, `Elige el nivel y los días. Lo que añadas queda en los splits de ${n}.`],
  [/^Añadir a mis splits$/, 'Añadir a sus splits'],
  [/^Queda en Mis splits:.*$/, `Queda en los splits de ${n}. Cada ejercicio trae sus series, repeticiones, RIR, descanso y guía de técnica.`],
  [/toca ✓ cuando comas/i, 'lo que marcó hoy'], [/^Lo que comas fuera de tu dieta se suma al día\.$/, 'Lo que comió fuera de su dieta.'],
  [/^Todavía no tienes dietas\..*$/, `${n} todavía no tiene dietas. Toca "+ Crear dieta" para armarle una.`],
  [/^Medidas de hoy con huincha.*$/, ''], [/^Hoy ya mediste con huincha.*$/, ''],
  [/^Toca para anotar hoy · /, ''], [/^superaste ·$/, 'superó ·'], [/^igualaste ·$/, 'igualó ·'], [/^bajo tu récord$/, 'bajo su récord'],
  [/la rutina que te toca en tu$/, 'la rutina que le toca en su'], [/^\(o la que entrenaste\), o la de descanso\./, '(o la que entrenó), o la de descanso.'],
  [/^Desdel incluye \d+ alimentos comunes.*$/, ''],
  [/según cómo cambie tu peso/, 'según cómo cambie su peso'],
  // Pantallas vacías y ayudas que le hablaban al atleta (ahora hablan de él)
  [/^Todavía no anotas tu (.+)\. Empieza hoy arriba 👆$/, `${n} todavía no anota su $1.`],
  [/^Cuando guardes tus primeras medidas verás aquí su evolución\.$/, `Cuando ${n} anote sus primeras medidas, aquí verás su evolución.`],
  [/^Cuando guardes entrenamientos, aquí verás tu progreso en cada ejercicio\.$/, `Cuando ${n} guarde entrenamientos, aquí verás su progreso en cada ejercicio.`],
  [/^Récord = superar tu mejor 1ª serie \(en cualquier rutina\), o tu mejor 2ª, 3ª… serie en esta rutina\.$/, 'Récord = superar su mejor 1ª serie (en cualquier rutina), o su mejor 2ª, 3ª… serie en esta rutina.'],
  [/^O arma tu propia rutina: escribe su nombre abajo\.$/, 'O ármale una rutina: escribe su nombre abajo.'],
  [/^Elige uno listo o arma el tuyo con tus rutinas, para usarlo como tu plan o enviárselo a un gymbro\.$/, `Elige uno listo o ármale uno con las rutinas de ${n}, para usarlo como su plan.`],
  [/^Arma tu dieta en 3 pasos:$/, `Arma la dieta de ${n} en 3 pasos:`], [/^Arma tu dieta$/, 'Arma su dieta'], [/^Calcula tus kcal objetivo$/, 'Calcula sus kcal objetivo'],
  [/debe tener tu dieta/, 'debe tener su dieta'], [/^Revisa tus alimentos$/, 'Revisa sus alimentos'], [/o crea los tuyos con su etiqueta/, 'o crea los suyos con su etiqueta'],
  [/^Entrenas fuerte a diario o tu trabajo es físico$/, 'Entrena fuerte a diario o su trabajo es físico'],
  [/^tu (peso|estatura|año de nacimiento|sexo)$/, 'su $1'], [/^Si anotas tu % de grasa en$/, 'Si anota su % de grasa en'], [/^, basta con tu peso\.$/, ', basta con su peso.'],
];
function povTexts() {
  const rules = POV(viewing.name), walk = document.createTreeWalker($app, NodeFilter.SHOW_TEXT);
  for (let t = walk.nextNode(); t; t = walk.nextNode()) {
    if (t.parentElement.closest('.view-bar, [data-form="coach-comment"]')) continue;
    const raw = t.nodeValue, txt = raw.trim();
    if (!txt) continue;
    let v = txt;
    for (const [re, to] of rules) v = v.replace(re, to);
    if (v !== txt) t.nodeValue = raw.replace(txt, v);
  }
}

// Mirando a un atleta, la barra de abajo no apila pantallas: así "atrás" desde una pestaña vuelve a su Inicio,
// y "atrás" desde su Inicio vuelve a Mis atletas (sale de su vista)
const TOP_SCREENS = ['rutinas', 'programas', 'historial', 'progreso', 'nutricion', 'peso', 'grasa', 'medidas', 'fotos'];
document.addEventListener('click', e => {
  if (!viewing) return;
  const a = e.target.closest('#tabs a, .range a');
  if (!a) return;
  const to = (a.getAttribute('href') || '').replace(/^#\/?/, '').split('/')[0], here = routeParts()[0];
  if (to === here && !a.getAttribute('href').includes('/', 2)) { e.preventDefault(); return; }
  if (!TOP_SCREENS.includes(here)) return;   // desde su Inicio (o más adentro) se avanza normal
  e.preventDefault();
  if (to === '') history.back();             // a su Inicio: se vuelve atrás
  else location.replace(a.getAttribute('href'));   // entre pestañas: se reemplaza
}, true);
window.addEventListener('hashchange', () => {
  // Llegaste a Mis atletas con "atrás" desde su Inicio: se sale de su vista
  if (viewing && routeParts()[0] === 'alumnos') exitViewing();
});

// Comentario del coach sobre un entreno: el coach lo escribe mirando al atleta; el atleta lo ve en ese entreno
function coachCommentHtml(w) {
  if (viewing) {
    const c = viewing.comments[w.id];
    return `<form class="card stack coach-comment" data-form="coach-comment" data-id="${esc(w.id)}">
      <strong>Comentario para ${esc(viewing.name)}</strong>
      <textarea name="text" rows="3" maxlength="1000" placeholder="Ej. Buena técnica en la sentadilla. La próxima sube 2,5 kg.">${esc(c ? c.text : '')}</textarea>
      <span class="muted small">Le aparece en este entreno y en su chat.</span>
      <button class="btn primary block">${c ? 'Guardar comentario' : 'Enviar comentario'}</button>
    </form>`;
  }
  const c = coachComments[w.id];
  return c ? `<section class="card coach-comment"><span class="muted small">Comentario de ${esc((myCoach && myCoach.coachName) || 'tu coach')}</span>
    <p class="coach-comment-text">${esc(c.text)}</p></section>` : '';
}
async function saveCoachComment(f) {
  const v = viewing, wid = f.dataset.id, text = f.elements.text.value.trim();
  if (!v) return;
  const w = db.workouts.find(x => x.id === wid);
  await busy(f.querySelector('button'), 'Enviando…', async () => {
    try {
      if (text) await withTimeout(cloud.putCoachComment(v.uid, wid, { text, at: Date.now(), by: user.uid }));
      else if (v.comments[wid]) await withTimeout(cloud.deleteCoachComment(v.uid, wid));
      else return;
    } catch (e) { return notice('No se pudo guardar el comentario. Revisa tu internet e intenta de nuevo.'); }
    const had = v.comments[wid];
    if (text) v.comments[wid] = { text }; else delete v.comments[wid];
    const chatId = [user.uid, v.uid].sort().join('_');
    if (text && (!had || had.text !== text) && chats.some(c => c.id === chatId)) {
      const what = w ? `tu entreno ${w.routineName} del ${fmtDMY(dayKeyOf(w.date))}` : 'tu entreno';
      sendMsg(chatId, { type: 'text', text: `Sobre ${what}:\n${text}` }, `Sobre ${what}: ${text}`);
    }
    render();
    showNote(text ? `Comentario enviado a ${v.name}` : 'Comentario borrado');
  });
}

// =============== Asignar una rutina o programa tuyo a uno o varios atletas ===============
let assignSel = null, assignTo = new Set(), assignActivate = true;
const assignId = id => `c${id}`;   // la copia del atleta: si lo vuelves a asignar, se actualiza la misma
function assignEdits(sel, activate) {
  const copyR = r => ({ ...clone(r), id: assignId(r.id) });
  if (sel.kind === 'r') {
    const r = db.routines.find(x => x.id === sel.id);
    return r ? { name: r.name, edits: [[assignId(r.id), { routine: copyR(r) }]] } : null;
  }
  const pr = db.programs.find(x => x.id === sel.id);
  if (!pr) return null;
  const used = new Set(pr.days.slice(0, pr.weeks).flatMap(w => w.r).filter(id => id && db.routines.some(r => r.id === id)));
  const prog = { id: assignId(pr.id), name: pr.name, weeks: pr.weeks, days: pr.days.map(w => ({ r: w.r.map(x => (x && used.has(x) ? assignId(x) : null)) })) };
  const edits = db.routines.filter(r => used.has(r.id)).map(r => [assignId(r.id), { routine: copyR(r) }]);
  edits.push([`prog_${prog.id}`, { program: prog }]);
  if (activate) edits.push(['plan', { plan: { weeks: prog.weeks, start: dayKeyOf(mondayOf(new Date())), days: clone(prog.days), prog: prog.id } }]);
  return { name: pr.name, edits };
}
const joinNames = l => (l.length > 1 ? `${l.slice(0, -1).join(', ')} y ${l[l.length - 1]}` : l[0] || '');
async function assignToStudents(btn) {
  const list = students.filter(x => assignTo.has(x.studentUid)), job = assignSel && assignEdits(assignSel, assignActivate);
  if (!job || !list.length) return;
  const names = list.map(x => x.studentName || 'Atleta');
  const prog = assignSel.kind === 'p';
  if (!await ask(`¿Asignar ${prog ? 'el split' : 'la rutina'} "${job.name}" a ${joinNames(names)}?${prog && assignActivate ? '\n\nQueda como su split activo.' : ''}\n\nSi ya se lo habías asignado, se actualiza.`, 'Asignar')) return;
  await busy(btn, 'Enviando…', async () => {
    const at = Date.now();
    try {
      await withTimeout(Promise.all(list.flatMap(x => job.edits.map(([id, data]) => cloud.putCoachEdit(x.studentUid, id, { ...data, at, by: user.uid })))));
    } catch (e) { return notice('No se pudo asignar. Revisa tu internet e intenta de nuevo.'); }
    assignTo.clear();
    render();
    showNote(`Asignado a ${joinNames(names)}: les llega al abrir la app`);
  });
}
function viewAssign() {
  if (!coachOn()) { location.replace('#/alumnos'); return ''; }
  const progs = db.programs.filter(x => myProgDays(x.days)), routines = db.routines.filter(r => r.exercises.length);
  const opt = (kind, id, name, sub) => `<label class="toggle-row small-toggle">
      <input type="radio" name="asg" data-action="assign-pick" data-kind="${kind}" data-id="${esc(id)}" ${assignSel && assignSel.kind === kind && assignSel.id === id ? 'checked' : ''}>
      <span class="grow">${esc(name || '(sin nombre)')}<br><span class="muted small">${sub}</span></span></label>`;
  const ready = assignSel && assignTo.size;
  return `${header('Asignar', { back: true, sub: 'Una rutina o un split tuyo' })}
    <h2>Qué asignar</h2>
    ${progs.length ? `<section class="card profile-fields"><span class="muted small">Splits</span>${progs.map(x => opt('p', x.id, x.name, plural(myProgDays(x.days), 'día') + ' por semana')).join('')}</section>` : ''}
    ${routines.length ? `<section class="card profile-fields"><span class="muted small">Rutinas</span>${routines.map(r => opt('r', r.id, r.name, plural(r.exercises.length, 'ejercicio'))).join('')}</section>`
      : '<p class="muted card">Primero crea tus rutinas o splits en Entreno: después los asignas aquí.</p>'}
    ${assignSel && assignSel.kind === 'p' ? `<label class="card toggle-row"><input type="checkbox" data-action="assign-act" ${assignActivate ? 'checked' : ''}>
      <span class="grow">Dejarlo como su split activo<br><span class="muted small">En su Inicio verá qué le toca cada día.</span></span></label>` : ''}
    <h2>A quién</h2>
    ${students.length ? `<section class="card profile-fields">${students.filter(canSeeStudent).map(x => `<label class="toggle-row small-toggle">
      <input type="checkbox" data-action="assign-to" data-uid="${esc(x.studentUid)}" ${assignTo.has(x.studentUid) ? 'checked' : ''}>
      <span class="grow">${esc(x.studentName || 'Atleta')}</span></label>`).join('')}</section>` : '<p class="muted card">Todavía no tienes atletas.</p>'}
    <button class="btn primary block" data-action="assign-go" ${ready ? '' : 'disabled'} style="margin-top:14px">Asignar${assignTo.size ? ` a ${plural(assignTo.size, 'atleta')}` : ''}</button>
    <p class="muted small">Les llega a su app con un aviso. Si ya tenían un ejercicio con el mismo nombre, se mantiene su historial.</p>`;
}

// =============== Check-in semanal (lo envía el atleta, lo lee el coach) ===============
let checkinDraft = {};
const CHECK_Q = [
  ['energy', 'Energía', 'muy baja', 'muy alta'],
  ['sleepQ', 'Calidad del sueño', 'muy mala', 'muy buena'],
  ['recovery', 'Recuperación', 'muy cansado o adolorido', 'muy recuperado'],
  ['hunger', 'Hambre', 'nada', 'mucha'],
  ['stress', 'Estrés', 'nada', 'mucho'],
  ['motivation', 'Motivación', 'nada', 'mucha'],
  ['diet', 'Cumplimiento de la dieta', 'nada', 'al 100%'],
];
// Fotos de progreso: la más reciente (para recordar las del mes en el check-in)
const lastPhotoDate = () => (progList && progList.length ? progList[progList.length - 1].date : null);
const lastCheckinAt = () => (myCoach && myCoach.summary && myCoach.summary.lastCheckin) || 0;
const checkinSnoozeKey = () => `desdel-checkin-despues-${user.uid}`;
const checkinDue = () => !!myCoach && !viewing && Date.now() - lastCheckinAt() > 6 * 864e5 && localStorage.getItem(checkinSnoozeKey()) !== todayKey();
// Tu última semana (7 días): entrenos, peso promedio (y el de la semana anterior) y sueño promedio
function checkinStats() {
  const keys = Array.from({ length: 7 }, (_, k) => { const d = new Date(); d.setDate(d.getDate() - k); return dayKeyOf(d); });
  const prev = keys.map(k => { const d = new Date(`${k}T12:00:00`); d.setDate(d.getDate() - 7); return dayKeyOf(d); });
  const avg = l => (l.length ? round1(l.reduce((a, v) => a + v, 0) / l.length) : null);
  return {
    workouts: db.workouts.filter(w => keys.includes(dayKeyOf(w.date))).length,
    planned: keys.some(k => planOn(k)) ? keys.filter(k => plannedRoutine(k)).length : null,
    kg: avg(db.bodyweight.filter(e => keys.includes(e.date)).map(e => e.kg)),
    kgPrev: avg(db.bodyweight.filter(e => prev.includes(e.date)).map(e => e.kg)),
    sleep: avg(db.sleep.filter(e => keys.includes(e.date)).map(e => e.h)),
  };
}
const statsText = c => [`Entrenos: ${c.workouts}${c.planned ? ` de ${c.planned}` : ''}`,
  c.kg ? `Peso promedio: ${fmtNum(c.kg)} kg${c.kgPrev ? ` (${c.kg - c.kgPrev >= 0 ? '+' : ''}${fmtNum(round1(c.kg - c.kgPrev))} kg)` : ''}` : '',
  c.sleep ? `Sueño: ${fmtNum(c.sleep)} h` : ''].filter(Boolean).join(' · ');
function checkinCard() {
  if (!checkinDue()) return '';
  return `<section class="card hub coach-checkin">
      <a class="hub-top" href="#/checkin"><span class="hub-icon">📋</span><strong>Check-in semanal</strong></a>
      <span>Cuéntale a ${esc(myCoach.coachName || 'tu coach')} cómo te fue esta semana.</span>
      <div class="hub-btns"><a class="btn primary center" href="#/checkin">Hacer check-in</a><button class="btn" data-action="checkin-later">Después</button></div>
    </section>`;
}
function viewCheckin() {
  if (!myCoach) {
    if (!myCoachLoaded) return `${header('Check-in semanal', { back: true })}<p class="empty">Cargando…</p>`;
    location.replace('#/'); return '';
  }
  const st = checkinStats();
  if (!progError) loadProgress();   // para saber cuándo subiste tus últimas fotos
  const ph = lastPhotoDate(), phDays = ph ? daysSince(ph) : null;
  const photos = progList == null ? ''
    : ph && phDays < 28 ? `<section class="card checkin-photos"><span class="grow">📸 Fotos del mes ✓<br><span class="muted small">Las últimas son del ${fmtDMY(ph)}</span></span></section>`
    : `<section class="card checkin-photos"><span class="grow"><strong>📸 Toca tus fotos del mes</strong><br><span class="muted small">Frente, perfil y espalda, con la misma luz y ropa. Tu coach las ve en tus Fotos.</span></span>
        <a class="btn primary small-btn" href="#/fotos">Ir a Fotos</a></section>`;
  const scale = ([k, label, lo, hi]) => `<div class="field"><span>${label}</span>
      <div class="scale">${[1, 2, 3, 4, 5].map(v => `<button type="button" class="chip toggle ${checkinDraft[k] === v ? 'on' : ''}" data-action="checkin-set" data-k="${k}" data-v="${v}">${v}</button>`).join('')}</div>
      <span class="muted small">1 = ${lo} · 5 = ${hi}</span></div>`;
  return `${header('Check-in semanal', { back: true, sub: `Para ${myCoach.coachName || 'tu coach'}` })}
    <section class="card stack"><strong>Tus últimos 7 días</strong><span class="muted">${statsText(st)}</span>
      <span class="muted small">Se calcula solo con lo que anotaste.</span></section>
    ${photos}
    <form class="stack" data-form="checkin" novalidate>
      <section class="card stack">${CHECK_Q.map(scale).join('')}</section>
      <label class="field"><span>¿Algo que contarle a tu coach?</span>
        <textarea name="note" rows="4" maxlength="1500" placeholder="Molestias, cómo te sentiste, qué te costó, qué te gustaría cambiar…"></textarea></label>
      <p class="form-msg" hidden></p>
      <button class="btn primary block">Enviar check-in</button>
    </form>`;
}
async function sendCheckin(f) {
  if (CHECK_Q.some(([k]) => !checkinDraft[k])) return formMsg(f, 'Elige un número (1 a 5) en cada pregunta.');
  const data = { at: Date.now(), date: todayKey(), ...checkinStats(), ...Object.fromEntries(CHECK_Q.map(([k]) => [k, checkinDraft[k]])), note: f.elements.note.value.trim(),
    ...(lastPhotoDate() ? { photoAt: lastPhotoDate() } : {}) };
  await busy(f.querySelector('button'), 'Enviando…', async () => {
    try {
      await withTimeout(cloud.putCheckin(user.uid, todayKey(), data));
      lastCheckin = data.at;
      await withTimeout(cloud.updateCoachLink(user.uid, { summary: coachSummary() }));
    } catch (e) { return formMsg(f, 'No se pudo enviar. Revisa tu internet e intenta de nuevo.'); }
    checkinDraft = {};
    const chatId = [user.uid, myCoach.coachUid].sort().join('_');
    if (chats.some(c => c.id === chatId)) sendMsg(chatId, { type: 'text', text: 'Te envié mi check-in semanal.' }, 'Te envié mi check-in semanal.');
    const who = myCoach.coachName || 'tu coach';
    location.replace('#/');
    setTimeout(() => showNote(`Check-in enviado a ${who}`), 100);   // después de cambiar de pantalla
  });
}
let lastCheckin = 0;   // cuándo enviaste tu último check-in (va en el resumen para tu coach)
// Coach: los check-ins del atleta que estás viendo (arriba en su Inicio) y el aviso de "nuevo" en Mis atletas
const seenKey = () => `desdel-checkin-visto-${user.uid}`;
const seenMap = () => { try { return JSON.parse(localStorage.getItem(seenKey())) || {}; } catch (e) { return {}; } };
function markCheckinSeen(link) {
  const m = seenMap(), at = (link.summary || {}).lastCheckin || 0;
  if (at && m[link.studentUid] !== at) { m[link.studentUid] = at; localStorage.setItem(seenKey(), JSON.stringify(m)); }
}
const checkinNew = link => { const at = (link.summary || {}).lastCheckin || 0; return at && seenMap()[link.studentUid] !== at; };
function studentCheckinsCard() {
  const list = viewing.checkins || [];
  const arrow = (v, before) => (before == null || v == null || v === before ? '' : `<span class="ck-arrow ${v > before ? 'up' : 'down'}">${v > before ? '↑' : '↓'}${before}</span>`);
  const item = (c, k) => {
    const prev = list[k + 1] || {};
    const answers = CHECK_Q.filter(([q]) => c[q] != null).map(([q, label]) =>
      `<span class="ck-chip"><span class="muted">${label}</span><strong>${c[q]}</strong>${arrow(c[q], prev[q])}</span>`).join('');
    const newPhotos = c.photoAt && c.photoAt !== prev.photoAt;
    return `<div class="checkin-item">
      <div class="coach-log-head"><span class="grow"><strong>${fmtDMY(c.date || c.id)}</strong></span><span class="muted small">${daysAgo(new Date(c.at).toISOString())}</span></div>
      <div class="ck-grid">${answers}</div>
      <div class="muted small">${statsText(c)}</div>
      ${newPhotos ? `<a class="ck-photos" href="#/fotos">📸 Fotos nuevas del ${fmtDMY(c.photoAt)} · Ver ›</a>` : ''}
      ${c.note ? `<p class="coach-comment-text">${esc(c.note)}</p>` : ''}
    </div>`;
  };
  return `<section class="card stack"><strong>Check-ins de ${esc(viewing.name)}</strong>
    ${list.length ? item(list[0], 0) : '<span class="muted small">Todavía no envía check-ins. Le aparece uno a la semana en su Inicio.</span>'}
    ${list.length > 1 ? `<details class="ck-older"><summary>Ver anteriores (${Math.min(list.length - 1, 4)})</summary>${list.slice(1, 5).map((c, k) => item(c, k + 1)).join('')}</details>` : ''}
    ${list.length ? '<span class="muted small">↑↓ = cómo cambió desde su check-in anterior (el número es el de antes).</span>' : ''}</section>`;
}

// Atleta: vincularse con un coach
async function linkCoachForm(f) {
  await busy(f.querySelector('button'), 'Buscando…', async () => {
    const code = normCode(f.elements.code.value);
    if (code.length !== 6) return formMsg(f, 'El código tiene 6 caracteres (ej. K7P-9XQ).');
    let cc = null;
    try { cc = await withTimeout(cloud.getCoachCode(code)); } catch (e) { return formMsg(f, 'Se necesita internet para vincularte.'); }
    if (!cc) return formMsg(f, 'No existe ningún coach con ese código.');
    await linkCoach(code, cc, text => formMsg(f, text));
  });
}
async function linkCoach(code, cc, showError) {
  const name = cc.ownerName || 'Tu coach';
  if (cc.ownerUid === user.uid) return showError('Ese es tu propio código de coach. Mándaselo a tus atletas.');
  if (myCoach && myCoach.coachUid === cc.ownerUid) { go('#/coach'); return; }
  if (myCoach && !await ask(`Ya tienes como coach a ${myCoach.coachName || 'otra persona'}. ¿Cambiar a ${name}?`, 'Cambiar')) return;
  if (!await ask(`¿Vincular a ${name} como tu coach?\n\n${name} podrá ver todos tus datos: entrenamientos, peso, medidas, nutrición y fotos de progreso. También podrá cambiar tus rutinas, splits y dieta, y crearte nuevos.\n\nPuedes desvincularlo cuando quieras.`, 'Vincular')) return;
  try {
    if (myCoach) await withTimeout(clearCoachLink());
    await withTimeout(cloud.createCoachLink(user.uid, {
      studentUid: user.uid, studentName: user.username || '', coachUid: cc.ownerUid, coachName: name,
      via: code, since: Date.now(), summary: coachSummary(),
    }));
  } catch (e) {
    return showError('No se pudo vincular. Revisa tu internet e intenta de nuevo.');
  }
  // Quedan como gymbros para poder chatear
  const members = [user.uid, cc.ownerUid].sort(), chatId = members.join('_');
  if (!chats.some(c => c.id === chatId)) {
    let existing = null;
    try { existing = await withTimeout(cloud.getChat(chatId)); } catch (e) { /* se intenta crear */ }
    if (!existing) {
      cloud.createChat(chatId, { members, via: code, last: null, names: { [user.uid]: user.username || 'Gymbro', [cc.ownerUid]: name } }).catch(() => {});
    }
  }
  importOpen = false;
  go('#/coach');
  showNote(`${name} ahora es tu coach`);
}
// Borra el vínculo y los cambios de rutina pendientes de ese coach
async function clearCoachLink() {
  try { for (const ed of await cloud.listCoachEdits(user.uid)) await cloud.deleteCoachEdit(user.uid, ed.id); } catch (e) { /* no hay */ }
  await cloud.deleteCoachLink(user.uid);
}
async function unlinkCoach() {
  if (!myCoach) return;
  const name = myCoach.coachName || 'tu coach';
  if (!await ask(`¿Desvincular a ${name}? Dejará de ver tus datos y de poder cambiar tus rutinas. Siguen siendo gymbros.`, 'Desvincular')) return;
  try { await withTimeout(clearCoachLink()); } catch (e) { notice('No se pudo desvincular. Revisa tu internet e intenta de nuevo.'); }
}

const daysAgo = iso => {
  const n = Math.round((Date.parse(todayKey()) - Date.parse(String(iso).slice(0, 10))) / 864e5);
  return n <= 0 ? 'hoy' : n === 1 ? 'ayer' : `hace ${n} días`;
};
const daysSince = iso => Math.round((Date.parse(todayKey()) - Date.parse(String(iso).slice(0, 10))) / 864e5);

// Social: tu coach, tus atletas o la invitación a activar el modo coach
function coachRows() {
  const coach = myCoach
    ? `<a class="card coach-row" href="#/coach"><span class="grow"><span class="muted small">Tu coach</span><strong>${esc(myCoach.coachName || 'Coach')}</strong></span><span class="chev">›</span></a>`
    : `<a class="card coach-row" href="#/coach"><span class="grow"><strong>Tengo coach</strong><span class="muted small">Vincúlate con tu entrenador</span></span><span class="chev">›</span></a>`;
  const mine = coachOn()
    ? `<a class="card coach-row" href="#/alumnos"><span class="grow"><strong>Mis atletas</strong><span class="muted small">${studentsLoaded ? plural(students.length, 'atleta') : 'Cargando…'}</span></span><span class="chev">›</span></a>`
    : localStorage.getItem(`desdel-no-coach-${user.uid}`) === '1' ? ''
    : `<div class="card coach-row coach-offer"><a class="grow coach-offer-link" href="#/alumnos"><strong>¿Eres coach?</strong><span class="muted small">Sigue a tus atletas en Desdel</span></a>
        <a class="btn small-btn" href="#/alumnos">Activar</a><button class="link small" data-action="coach-hide">No soy coach</button></div>`;
  return `<div class="coach-rows">${mine}${coach}</div>`;
}

function viewStudents() {
  if (!coachOn()) {
    return `${header('Modo coach', { back: true })}
      <section class="card stack">
        <strong>Sigue a tus atletas en Desdel</strong>
        <ul class="guide-ul">
          <li>Ve sus entrenamientos serie por serie, su progreso, peso, medidas, nutrición y fotos.</li>
          <li>Cambia sus rutinas, splits y dieta, o créales nuevos: les llegan solos a su app.</li>
          <li>Comenta sus entrenos y recibe su check-in semanal.</li>
          <li>Ve de un vistazo quién entrenó esta semana y quién no.</li>
          <li>Tus atletas se vinculan con tu código de coach y pueden desvincularse cuando quieran.</li>
          <li>Gratis hasta 5 atletas.${androidApp() ? '' : ` Para más, planes desde ${fmtCLP(PLAN_INFO.coach.mes)} al mes.`} Cuando llegues a tu 6.º atleta tienes 1 mes de prueba gratis con atletas sin límite.</li>
        </ul>
        <span class="muted small">Puedes seguir usando Desdel para tus propios entrenamientos.</span>
        <button class="btn primary block" data-action="coach-on">Activar modo coach</button>
      </section>`;
  }
  const code = me().body.coachCode;
  // Los que caben en tu plan primero (por último entreno); los bloqueados al final
  const sorted = students.slice().sort((a, b) => canSeeStudent(b) - canSeeStudent(a)
    || ((b.summary || {}).last?.date || '').localeCompare((a.summary || {}).last?.date || ''));
  const list = sorted.map(l => {
    if (!canSeeStudent(l)) {
      return `<section class="card student locked">
      <button class="student-main" data-action="student-locked">
        ${avatarHtml(l.studentName || 'Atleta', null)}
        <span class="grow"><strong>${esc(l.studentName || 'Atleta')}</strong>
          <span class="muted small">No cabe en tu plan. Pasa a ${l.slot > PLAN_INFO.coach.max ? 'Coach Pro' : 'Coach'} para verlo.</span></span>
        <span class="lock-tag">Bloqueado</span>
      </button>
    </section>`;
    }
    const sm = l.summary || {}, last = sm.last, idle = last ? daysSince(last.date) : null;
    loadProfile(l.studentUid);   // su foto de perfil (si tiene)
    return `<section class="card student">
      <button class="student-main" data-action="student-view" data-uid="${esc(l.studentUid)}">
        ${avatarHtml(l.studentName || 'Atleta', ((profiles.get(l.studentUid) || {}).data || {}).stats?.photo || null)}
        <span class="grow"><strong>${esc(l.studentName || 'Atleta')}</strong>
          <span class="muted small">${last ? `Último entreno: ${esc(last.name || 'Entreno')} · ${daysAgo(last.date)}` : 'Todavía no anota entrenamientos'}</span>
          <span class="muted small">Esta semana: ${sm.planned ? `${sm.week || 0} de ${sm.planned}` : plural(sm.week || 0, 'entreno')}${sm.kg ? ` · Peso: ${fmtNum(sm.kg)} kg` : ''}</span>
          ${idle != null && idle >= 4 ? `<span class="student-alert">Sin registrar hace ${idle} días</span>` : ''}
          ${checkinNew(l) ? '<span class="student-new">Check-in nuevo</span>' : ''}</span>
        <span class="chev">›</span>
      </button>
      ${chats.some(c => c.id === [user.uid, l.studentUid].sort().join('_')) ? `<a class="icon student-chat" href="#/chat/${[user.uid, l.studentUid].sort().join('_')}" aria-label="Chat con ${esc(l.studentName || 'tu atleta')}"><svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-4.9A8 8 0 1 1 21 12Z"/></svg></a>` : ''}
    </section>`;
  }).join('');
  const codeBox = `<section class="card share-box">
      <div class="muted">Tu código de coach</div>
      ${code ? `<div class="code">${fmtCode(code)}</div>
        <div class="ex-actions">
          <button class="btn primary" data-action="coach-send">Enviar</button>
        </div>`
      : coachCodeError ? '<p>No se pudo crear tu código. Revisa tu internet.</p><button class="btn primary" data-action="coach-retry">Reintentar</button>'
      : '<p class="muted">Creando tu código…</p>'}
      <p class="muted hint">Mándaselo solo a tus atletas: quien lo use te da acceso a todos sus datos. Es distinto de tu código de gymbro.</p>
    </section>`;
  // Con atletas, la lista va primero y el código queda chico abajo (Invitar atleta)
  const invite = code ? `<section class="card invite-row">
      <span class="grow"><span class="muted small">Tu código de coach</span><strong>${fmtCode(code)}</strong></span>
      <button class="btn primary small-btn" data-action="coach-send">+ Invitar atleta</button>
    </section>` : codeBox;
  return `${header('Mis atletas', { back: true, sub: 'Modo coach' })}
    ${planBarHtml()}
    ${students.length ? '' : codeBox}
    ${students.length ? '<a class="btn block center" href="#/asignar" style="margin:0 0 12px">Asignar rutina o split</a>' : ''}
    ${studentsLoaded ? coachAlertsHtml() : ''}
    ${!studentsLoaded ? '<p class="empty">Cargando…</p>' : list || '<p class="empty">Todavía no tienes atletas. Mándales tu código: en Desdel tocan el ícono de mensajes (arriba a la derecha en Inicio) → Tengo coach.</p>'}
    ${students.length ? invite : ''}
    <p class="muted small" style="margin-top:20px">Para dejar de usar el modo coach, ve a Cuenta.</p>`;
}

// Arriba de Mis atletas: los que se están desconectando, para escribirles sin revisar uno por uno
// "Ya le escribí": ese atleta sale del cuadro por 7 días (en este teléfono); si sigue igual, vuelve a aparecer
const ALERT_PAUSE = 7 * 864e5;
const alertOkKey = () => `desdel-aviso-ok-${user.uid}`;
const alertOk = () => { try { return JSON.parse(localStorage.getItem(alertOkKey())) || {}; } catch (e) { return {}; } };
function coachAlertsHtml() {
  const ok = alertOk();
  const rows = students.filter(canSeeStudent).filter(l => !(Date.now() - (ok[l.studentUid] || 0) < ALERT_PAUSE)).map(l => {
    const sm = l.summary || {}, why = [];
    if (sm.last) { const d = daysSince(sm.last.date); if (d >= 6) why.push(`no entrena hace ${d} días`); }
    else if (l.since && daysSince(new Date(l.since).toISOString()) >= 3) why.push('todavía no anota entrenos');
    // Peso: solo si se pesaba seguido (3 veces o más) y dejó de hacerlo
    if (sm.kgDate && (sm.kgN || 0) >= 3) { const wk = Math.floor(daysSince(sm.kgDate) / 7); if (wk >= 2) why.push(`no anota su peso hace ${wk} semanas`); }
    if (!why.length) return '';
    const name = esc(l.studentName || 'Atleta'), chatId = [user.uid, l.studentUid].sort().join('_');
    const text = `<span class="grow"><strong>${name}</strong><span class="muted small">${why.join(' · ')}</span></span>`;
    const go = chats.some(c => c.id === chatId)
      ? `<a class="coach-alert-go" href="#/chat/${chatId}" aria-label="Escribirle a ${name}">${text}</a>`
      : `<button class="coach-alert-go" data-action="student-view" data-uid="${esc(l.studentUid)}">${text}</button>`;
    return `<div class="coach-alert-row">${go}<button class="btn small-btn" data-action="alert-ok" data-uid="${esc(l.studentUid)}">Ya le escribí</button></div>`;
  }).filter(Boolean);
  return rows.length ? `<section class="card coach-alerts">
      <div class="coach-alerts-title">Para escribirles</div>
      ${rows.join('')}
    </section>` : '';
}

// ¿Desdel abierta desde la app de Android de Google Play? (se marca al abrir: ?app=android o referrer de la app)
function androidApp() {
  try { return sessionStorage.getItem('desdel-android') === '1'; } catch (e) { return false; }
}
// Tu plan, arriba de Mis atletas: cuántos ves, hasta cuándo, y renovar si está por vencer
function planBarHtml() {
  if (!coachPlanLoaded) return '';
  const n = students.length, seen = students.filter(canSeeStudent).length, left = planDaysLeft();
  const until = coachPlan ? fmtDMY(new Date(coachPlan.until).toISOString().slice(0, 10)) : '';
  let title, sub, btn = 'Ver planes', warn = false;
  if (planActive()) {
    const p = PLAN_INFO[coachPlan.tier] || PLAN_INFO.pro;
    title = coachPlan.trial ? `Prueba gratis de ${p.name}` : `Plan ${p.name}`;
    sub = `${p.max ? `${n} de ${p.max} atletas` : 'Atletas sin límite'} · hasta el ${until}`;
    if (left <= 5) { warn = true; sub = `Vence ${left <= 1 ? 'mañana' : `en ${left} días`} (${until}). Después ves solo a tus ${FREE_STUDENTS} primeros atletas.`; btn = coachPlan.trial ? 'Ver planes' : 'Renovar'; }
  } else {
    title = coachPlan && !coachPlan.trial ? 'Tu plan venció' : 'Plan gratis';
    warn = n > seen;
    sub = n > seen ? `Ves ${seen} de ${n} atletas. Pasa a Coach para verlos a todos.`
      : `${n} de ${FREE_STUDENTS} atletas gratis${coachPlan ? '' : ' · con tu 6.º atleta tienes 1 mes de prueba con atletas sin límite'}`;
    if (coachPlan && !coachPlan.trial) btn = 'Renovar';
  }
  if (androidApp()) sub = sub.replace(' Pasa a Coach para verlos a todos.', '');   // en la app de Android no se ofrecen planes
  return `<section class="card plan-bar${warn ? ' warn' : ''}">
    <span class="grow"><strong>${title}</strong><span class="muted small">${sub}</span></span>
    ${androidApp() ? '' : `<a class="btn small-btn${warn ? ' primary' : ''}" href="#/planes">${btn}</a>`}
  </section>`;
}

// Planes del modo coach: gratis hasta 5 atletas, Coach hasta 20, Coach Pro sin límite. Se paga en Mercado Pago (1 mes o 1 año)
function viewPlans() {
  if (!coachOn()) { location.replace('#/alumnos'); return ''; }
  const n = students.length, cur = planActive() ? coachPlan.tier : 'free';
  if (androidApp()) {   // app de Android: solo el estado del plan, sin precios ni pagos
    const p = planActive() ? PLAN_INFO[coachPlan.tier] || PLAN_INFO.pro : null;
    return `${header('Tu plan', { back: true, sub: 'Modo coach' })}
      <section class="card stack">
        <strong>${p ? `${coachPlan.trial ? 'Prueba gratis de ' : 'Plan '}${p.name}` : 'Plan gratis'}</strong>
        <span class="muted">${p ? `${p.max ? `Hasta ${p.max} atletas` : 'Atletas sin límite'} · hasta el ${fmtDMY(new Date(coachPlan.until).toISOString().slice(0, 10))}`
          : `Ves a tus ${FREE_STUDENTS} primeros atletas.`}</span>
        <span class="muted small">Hoy tienes ${plural(n, 'atleta')}.</span>
      </section>`;
  }
  const result = payResult === 'ok' ? '<section class="card pay-msg ok"><strong>¡Pago recibido!</strong><span class="muted small">Tu plan se activa en unos segundos.</span></section>'
    : payResult === 'pendiente' ? '<section class="card pay-msg"><strong>Tu pago está pendiente</strong><span class="muted small">Cuando Mercado Pago lo apruebe, tu plan se activa solo.</span></section>'
    : payResult === 'no' ? '<section class="card pay-msg bad"><strong>El pago no se completó</strong><span class="muted small">No se te cobró. Puedes intentarlo de nuevo.</span></section>' : '';
  const card = (key, name, who, price) => {
    const on = cur === key, paid = key !== 'free';
    const busy = planBusy === key;
    return `<section class="card tier-card${on ? ' on' : ''}">
      <div class="tier-head"><strong>${name}</strong>${on ? `<span class="badge on">${coachPlan && coachPlan.trial && paid ? 'Prueba' : 'Tu plan'}</span>` : ''}</div>
      <span class="muted small">${who}</span>
      <div class="tier-price">${price}</div>
      ${paid ? `<button class="btn ${on ? '' : 'primary'} block" data-action="plan-pay" data-plan="${key}" ${planBusy ? 'disabled' : ''}>${busy ? 'Abriendo Mercado Pago…' : on && !coachPlan.trial ? 'Renovar con Mercado Pago' : 'Pagar con Mercado Pago'}</button>` : ''}
    </section>`;
  };
  const per = planPeriod === 'mes' ? 'al mes' : 'al año';
  const status = planActive()
    ? `${coachPlan.trial ? 'Prueba gratis' : `Plan ${(PLAN_INFO[coachPlan.tier] || PLAN_INFO.pro).name}`} hasta el ${fmtDMY(new Date(coachPlan.until).toISOString().slice(0, 10))}. Si pagas ahora, el tiempo que te queda se suma.`
    : `Hoy tienes ${plural(n, 'atleta')}. Gratis ves a los ${FREE_STUDENTS} primeros.${coachPlan ? '' : ' Con tu 6.º atleta tienes 1 mes de prueba de Coach Pro gratis.'}`;
  return `${header('Planes', { back: true, sub: 'Modo coach' })}
    ${result}
    <p class="muted small" style="margin:0 0 12px">${status}</p>
    <div class="range" role="tablist">
      <button class="${planPeriod === 'mes' ? 'on' : ''}" data-action="plan-period" data-v="mes" role="tab" aria-selected="${planPeriod === 'mes'}">Mensual</button>
      <button class="${planPeriod === 'anual' ? 'on' : ''}" data-action="plan-period" data-v="anual" role="tab" aria-selected="${planPeriod === 'anual'}">Anual · 2 meses gratis</button>
    </div>
    ${card('free', 'Gratis', `Hasta ${FREE_STUDENTS} atletas`, '$0')}
    ${card('coach', PLAN_INFO.coach.name, `Hasta ${PLAN_INFO.coach.max} atletas`, `${fmtCLP(PLAN_INFO.coach[planPeriod])} <span class="muted small">${per}</span>`)}
    ${card('pro', PLAN_INFO.pro.name, 'Atletas sin límite', `${fmtCLP(PLAN_INFO.pro[planPeriod])} <span class="muted small">${per}</span>`)}
    <ul class="guide-ul muted small">
      <li>Pagas en Mercado Pago con tarjeta o saldo. No se renueva solo: te avisamos antes de que venza.</li>
      <li>Si no renuevas, tus atletas siguen vinculados y sus datos no se pierden; ves solo a los ${FREE_STUDENTS} primeros que se unieron.</li>
      <li>Todo lo demás de Desdel sigue gratis.</li>
    </ul>`;
}

function viewMyCoach() {
  if (myCoach) {
    const name = myCoach.coachName || 'tu coach', chatId = [user.uid, myCoach.coachUid].sort().join('_');
    const WHAT = { edit: 'Cambió', new: 'Te creó', del: 'Eliminó' };
    const log = coachLog.map(x => `<div class="coach-log"><div class="coach-log-head"><span class="grow">${x.text ? esc(x.text) : `${WHAT[x.what] || 'Cambió'} la rutina <strong>${esc(x.name)}</strong>`}</span><span class="muted small">${daysAgo(new Date(x.at).toISOString())}</span></div>
      ${(x.changes || []).length ? `<ul class="coach-log-list">${x.changes.map(c => `<li>${esc(c)}</li>`).join('')}</ul>` : ''}</div>`).join('');
    return `${header('Mi coach', { back: true })}
      <section class="card stack">
        <div><span class="muted small">Tu coach</span><br><strong class="coach-name">${esc(name)}</strong></div>
        <span class="muted small">Desde el ${fmtDMY(new Date(myCoach.since || Date.now()).toISOString().slice(0, 10))}</span>
        ${chats.some(c => c.id === chatId) ? `<a class="btn primary block center" href="#/chat/${chatId}">Escribirle a ${esc(name)}</a>` : ''}
      </section>
      <h2>Lo que hizo tu coach</h2>
      <section class="card">${log || '<p class="muted" style="margin:0">Cuando tu coach te cambie o cree una rutina o un split, aparecerá aquí. Los cambios te llegan solos.</p>'}</section>
      <p class="muted small" style="margin:24px 0 8px">${esc(name)} puede ver tus entrenamientos, peso, medidas, nutrición y fotos de progreso, y cambiar tus rutinas, splits y dieta.</p>
      <button class="btn ghost block danger-text" data-action="coach-unlink">Desvincular coach</button>`;
  }
  return `${header('Tengo coach', { back: true })}
    <section class="card stack">
      <p style="margin:0">Pídele a tu coach su <strong>código de coach</strong> y escríbelo aquí.</p>
      <p class="muted small" style="margin:0">Tu coach podrá ver todos tus datos (entrenamientos, peso, medidas, nutrición y fotos) y cambiar tus rutinas, splits y dieta. Puedes desvincularlo cuando quieras.</p>
      <form class="stack" data-form="coach-code" novalidate>
        <div class="add-row">
          <input name="code" placeholder="Código (ej. K7P-9XQ)" autocomplete="off" autocapitalize="characters" maxlength="9" aria-label="Código de coach">
          <button class="btn primary">Vincular</button>
        </div>
        <p class="form-msg" hidden></p>
      </form>
      <button class="btn block" data-action="coach-paste">📋 Pegar código</button>
    </section>`;
}

// ---------- Social: gymbros y chats 1 a 1 ----------
// Cada uno tiene un código de gymbro (invites/{código}). Quien lo usa crea el chat entre los dos (chats/{uidA_uidB}).
let chats = [];               // chats con tus gymbros, en vivo
let chatsLoaded = false, chatsError = false;
let stopChats = () => {};
let chatMsgs = { id: null, list: [], loaded: false, stop: () => {} };
let attach = null;            // panel para enviar: null | 'menu' | 'diet' | 'routine' | 'workout'
let selectedMsg = null;       // mensaje tuyo tocado o mantenido apretado (muestra Editar / Eliminar)
let editingMsg = null;        // mensaje tuyo que estás editando
let inviteBusy = false, inviteError = false;
let prsSent = null;           // { id, n } PRs avisados al terminar un entrenamiento

const inviteKey = () => `desdel-gymbro-${user.uid}`;
const inviteCode = () => localStorage.getItem(inviteKey());
const inviteLink = code => `${location.origin}${location.pathname}?g=${code}`;
const inviteText = code => `Agrégame como gymbro en Desdel 💪\n\nToca el link:\n${inviteLink(code)}\n\n` +
  `Si no se abre, copia este código, abre Desdel, toca el ícono de mensajes (arriba a la derecha en Inicio) → Agregar gymbro → "Pegar código": ${fmtCode(code)}`;
const autoPRKey = () => `desdel-avisar-pr-${user.uid}`;
const autoPR = () => localStorage.getItem(autoPRKey()) !== '0';

// Leídos: hasta qué mensaje viste cada chat (en este teléfono)
const readKey = () => `desdel-leido-${user.uid}`;
function readMap() { try { return JSON.parse(localStorage.getItem(readKey())) || {}; } catch (e) { return {}; } }
function markRead(chatId, at) {
  const m = readMap();
  if (!at || (m[chatId] || 0) >= at) return;
  m[chatId] = at;
  localStorage.setItem(readKey(), JSON.stringify(m));
}
const isUnread = c => !!c.last && c.last.from !== user.uid && c.last.at > (readMap()[c.id] || 0);
const otherUid = c => c.members.find(m => m !== user.uid);
const gymbroName = c => (c.names && c.names[otherUid(c)]) || 'Gymbro';
const hhmm = ms => new Date(ms).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' });
const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
const fmtWhen = ms => (sameDay(ms, Date.now()) ? hhmm(ms) : new Date(ms).toLocaleDateString('es', { day: 'numeric', month: 'short' }));
const dayLabel = ms => (sameDay(ms, Date.now()) ? 'Hoy' : sameDay(ms, Date.now() - 86400000) ? 'Ayer' : fmtDate(ms));

function onChats(list) {
  const first = !chatsLoaded;
  if (list.length && !chats.length) scheduleProfile();   // con gymbros, se publica tu perfil
  chats = list;
  chatsLoaded = true; chatsError = false;
  // Si cambiaste tu nombre de usuario, se actualiza en tus chats
  for (const c of chats) {
    if (user.username && c.names && c.names[user.uid] !== user.username) cloud.renameInChat(c.id, user.uid, user.username).catch(() => {});
  }
  const [screen, arg] = routeParts();
  if (screen === 'chat') {
    const c = chats.find(x => x.id === arg);
    if (c && c.last) markRead(c.id, c.last.at);
    if (!c || first || !$app.querySelector('.chat-msgs')) refresh();   // terminó de cargar o se borró
    return;
  }
  if (screen === '' || screen === 'social' || screen === 'alumnos') refresh();
  // Perfil: cuando terminan de cargar los chats, o si se borró ese gymbro
  else if (screen === 'perfil' && (first || (arg !== 'yo' && !chats.some(x => x.id === arg)))) refresh();
}

function startSocial(uid) {
  chatsLoaded = false; chatsError = false;
  stopChats = cloud.listenChats(uid, onChats, () => {
    chatsError = true; chatsLoaded = true;
    if (['', 'social', 'chat'].includes(routeParts()[0])) refresh();
  });
}
function stopSocial() {
  stopCoach();
  stopChats(); stopChats = () => {};
  closeMessages();
  chats = []; chatsLoaded = false;
}

function socialCard() {
  const unread = chats.filter(isUnread);
  if (!unread.length) return '';
  const names = unread.map(c => gymbroName(c));
  const who = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}`;
  return `<a class="card hub hub-msg" href="${unread.length === 1 ? `#/chat/${unread[0].id}` : '#/social'}">
      <span class="hub-icon">💬</span><span><strong>${esc(who)}</strong> ${unread.length === 1 ? 'te escribió' : 'te escribieron'}</span>
    </a>`;
}

// ---------- Notificaciones (avisos al teléfono) ----------
// Servidor: Servidor/functions/avisos.js (qué dice cada aviso) e index.js (pushMessage, pushCoachEdit, pushComment, pushCheckin, pushRemind, pushTest).
// Nube: push/{uid} { tokens: { clave: { t, at, ua } }, prefs, remind: { hour, days: { fecha: rutina } }, tz, done }.
// La clave de ESTE teléfono queda en localStorage (desdel-push-<uid>). Los avisos los muestra sw.js.
const PUSH_PREFS = [
  ['chat', 'Mensajes del chat', 'De tus gymbros y tu coach'],
  ['coach', 'Cambios y comentarios de tu coach', 'Cuando cambia tu rutina o tu dieta, o comenta un entrenamiento'],
  ['videos', 'Videos de gymbros', 'Cuando alguien te manda un video de una serie'],
];
let pushDoc = null, pushLoaded = false, pushOk = null, pushBusy = false, remindTimer = null;
const pushKey = () => `desdel-push-${user.uid}`;
const pushAskKey = () => `desdel-push-ask-${user.uid}`;
const lsGet = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };
const lsSet = (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { /* sin almacenamiento */ } };
const tokenKey = t => { let h = 5381; for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0; return `k${h.toString(36)}${t.length}`; };
const tzName = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Santiago'; } catch (e) { return 'America/Santiago'; } };
const deviceName = () => (/Android/.test(navigator.userAgent) ? 'Android' : /iPhone|iPad|iPod/.test(navigator.userAgent) ? 'iPhone' : 'Computador');
const iosPhone = () => /iPhone|iPad|iPod/.test(navigator.userAgent);
function pushState() {
  if (iosPhone() && !isInstalled) return 'ios';   // en iPhone solo funcionan con Desdel en la pantalla de inicio
  if (pushOk === false || !('Notification' in window)) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  return lsGet(pushKey()) && Notification.permission === 'granted' ? 'on' : 'off';
}
const pushPref = k => (pushDoc && pushDoc.prefs && typeof pushDoc.prefs[k] === 'boolean' ? pushDoc.prefs[k] : k !== 'remind');
async function loadPush() {
  try { pushDoc = (await withTimeout(cloud.getPush(user.uid))) || {}; pushLoaded = true; } catch (e) { /* sin internet */ }
}
const markAndroid = () => { if (androidApp() && 'caches' in window) caches.open('desdel-flags').then(c => c.put('android', new Response('1'))).catch(() => {}); };
// Guarda la clave de este teléfono en tu cuenta (si cambió, saca la anterior)
async function savePushToken() {
  const t = await withTimeout(cloud.pushToken()), key = tokenKey(t), old = lsGet(pushKey());
  if (!(pushDoc && pushDoc.tokens && pushDoc.tokens[key])) {
    await withTimeout(cloud.putPush(user.uid, { tokens: { [key]: { t, at: Date.now(), ua: deviceName() } }, tz: tzName() }));
    if (old && old !== key) cloud.dropPushToken(user.uid, old).catch(() => {});
  }
  lsSet(pushKey(), key);
}
async function enablePush() {
  if (pushBusy) return false;
  pushBusy = true;
  try {
    const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
    if (perm !== 'granted') return false;
    await loadPush();
    await savePushToken();
    markAndroid();
    await loadPush();
    syncRemind();
    return true;
  } catch (e) {
    console.error(e);
    notice('No se pudieron activar los avisos. Revisa tu internet e intenta de nuevo.');
    return false;
  } finally { pushBusy = false; }
}
async function disablePush() {
  const key = user && lsGet(pushKey());
  if (!key) return;
  lsSet(pushKey(), null);
  await withTimeout(cloud.dropPushToken(user.uid, key)).catch(() => {});
  cloud.pushForget().catch(() => {});
}
// Al abrir la app: revisa si este teléfono permite avisos y renueva su clave (el teléfono a veces la cambia)
function startPush() {
  pushDoc = null; pushLoaded = false;
  markAndroid();
  const uid = user.uid;
  cloud.pushSupported().then(async ok => {
    pushOk = ok;
    if (!user || user.uid !== uid) return;
    if (['social', 'cuenta'].includes(routeParts()[0])) refresh();
    if (!ok || pushState() !== 'on' || !navigator.onLine) return;
    await loadPush();
    try { await savePushToken(); } catch (e) { /* sin internet: la próxima vez */ }
    syncRemind();
  });
}
// Recordatorio de entreno: el servidor necesita saber qué rutina te toca los próximos 14 días (según tu split)
function remindDays() {
  const out = {}, now = new Date();
  for (let i = 0; i < 14; i++) {
    const k = dayKeyOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() + i, 12)), r = plannedRoutine(k);
    if (r && r.exercises.length) out[k] = r.name;
  }
  return out;
}
function syncRemind() {
  clearTimeout(remindTimer);
  if (viewing || !user || pushState() !== 'on' || !pushLoaded || !pushPref('remind')) return;
  const r = pushDoc.remind || {}, next = { hour: Number.isInteger(r.hour) ? r.hour : 18, days: remindDays() };
  if (stable(next) === stable(r) && pushDoc.tz === tzName()) return;
  pushDoc.remind = next; pushDoc.tz = tzName();
  cloud.putPush(user.uid, { remind: next, tz: pushDoc.tz }, ['remind', 'tz']).catch(() => {});
}
const scheduleRemind = () => { clearTimeout(remindTimer); remindTimer = setTimeout(syncRemind, 3000); };
function setPushPref(k, on) {
  if (!pushDoc) pushDoc = {};
  (pushDoc.prefs ||= {})[k] = on;
  cloud.putPush(user.uid, { prefs: { [k]: on } }).catch(() => notice('No se pudo guardar. Revisa tu internet.'));
  if (k === 'remind' && on) syncRemind();
}
function setPushHour(h) {
  if (!pushDoc || !Number.isInteger(h)) return;
  pushDoc.remind = { ...(pushDoc.remind || {}), hour: h, days: remindDays() };
  cloud.putPush(user.uid, { remind: pushDoc.remind, tz: tzName() }, ['remind', 'tz']).catch(() => notice('No se pudo guardar. Revisa tu internet.'));
}
// Se pregunta una vez, en Social, cuando ya tienes con quién chatear
function pushAskCard() {
  if (viewing || pushOk !== true || pushState() !== 'off' || Notification.permission !== 'default' || lsGet(pushAskKey()) || !chats.length) return '';
  return `<section class="card push-ask">
      <strong>¿Te avisamos?</strong>
      <p class="muted small">Te llega un aviso cuando ${myCoach ? 'tu coach te escriba o te cambie la rutina' : 'un gymbro te escriba'} o te manden un video, aunque Desdel esté cerrada.</p>
      <div class="push-ask-btns"><button class="btn primary" data-action="push-ask-yes">Activar avisos</button><button class="btn" data-action="push-ask-no">Ahora no</button></div>
    </section>`;
}
const pushRow = (k, label, sub, extra = '') => `<label class="toggle-row small-toggle">
    <input type="checkbox" data-action="push-pref" data-k="${k}" ${pushPref(k) ? 'checked' : ''}>
    <span class="grow">${label}<br><span class="muted small">${sub}</span>${extra}</span>
  </label>`;
function viewAcctPush() {
  const st = pushState();
  if (st === 'on' && !pushLoaded) loadPush().then(() => { if (routeParts()[1] === 'avisos') render(); });
  let top;
  if (st === 'ios') top = `<p style="margin:0">En iPhone los avisos solo llegan si Desdel está en tu pantalla de inicio.</p>
      <ol class="muted small push-steps"><li>Abre Desdel en Safari.</li><li>Toca Compartir (el cuadrado con la flecha) y después "Agregar a inicio".</li><li>Abre Desdel desde ese ícono y vuelve aquí.</li></ol>`;
  else if (pushOk === null) top = '<p class="muted" style="margin:0">Revisando tu teléfono…</p>';
  else if (st === 'unsupported') top = '<p class="muted" style="margin:0">Este teléfono o navegador no permite avisos. En Android, abre Desdel con Chrome o instálala desde Google Play.</p>';
  else if (st === 'denied') top = `<p style="margin:0">Los avisos de Desdel están bloqueados en este teléfono.</p>
      <p class="muted small" style="margin:0">Para permitirlos: ${androidApp() ? 'Ajustes del teléfono → Apps → Desdel → Notificaciones.' : iosPhone() ? 'Ajustes del iPhone → Notificaciones → Desdel.' : 'en Chrome toca el ícono junto a la dirección de la página → Permisos → Notificaciones.'} Después vuelve aquí.</p>`;
  else top = `<div class="quiz-set"><span class="muted">Te llegan aunque Desdel esté cerrada.</span>
      <button class="chip toggle ${st === 'on' ? 'on' : ''}" data-action="push-toggle" aria-pressed="${st === 'on'}">${pushBusy ? 'Activando…' : st === 'on' ? 'Activados' : 'Desactivados'}</button></div>`;
  let list = '';
  if (st === 'on') {
    const split = !!planOn(todayKey()), hour = pushDoc && pushDoc.remind && Number.isInteger(pushDoc.remind.hour) ? pushDoc.remind.hour : 18;
    const hourSel = split && pushPref('remind') ? `<select class="push-hour" data-bind="push-hour" aria-label="Hora del recordatorio">
        ${Array.from({ length: 19 }, (_, i) => i + 5).map(h => `<option value="${h}" ${h === hour ? 'selected' : ''}>${h}:00</option>`).join('')}</select>` : '';
    list = `<h2>Qué avisos</h2>
    <section class="card profile-fields">
      ${PUSH_PREFS.map(([k, l, sub]) => pushRow(k, l, sub)).join('')}
      ${coachOn() ? pushRow('checkins', 'Check-ins de tus atletas', 'Cuando un atleta manda su check-in') : ''}
      ${split ? `<div class="push-remind">${pushRow('remind', 'Recordatorio de entreno', 'Los días que te toca entrenar según tu split, si todavía no entrenas')}${hourSel ? `<div class="push-hour-row"><span class="muted small">Hora</span>${hourSel}</div>` : ''}</div>`
        : `<div class="toggle-row small-toggle push-off"><span class="grow">Recordatorio de entreno<br><span class="muted small">Necesitas un split activo (Rutinas → Split)</span></span></div>`}
    </section>
    <button class="btn block" data-action="push-test">Mandarme un aviso de prueba</button>
    <p class="muted hint">Los avisos son de este teléfono. Si usas Desdel en otro, actívalos también ahí.</p>`;
  }
  return `${header('Notificaciones', { back: true })}
    <section class="card stack">${top}</section>
    ${list}`;
}

function viewSocial() {
  const when = c => (c.last ? c.last.at : c.createdAt || 0);
  const list = chats.slice().sort((a, b) => when(b) - when(a)).map(c => {
    const name = gymbroName(c);
    loadProfile(otherUid(c));
    return `<a class="card chat-item" href="#/chat/${c.id}">
      ${avatarHtml(name, gymbroPhoto(c))}
      <div class="grow"><strong>${esc(name)}</strong>
        <span class="muted small">${c.last ? esc(`${c.last.from === user.uid ? 'Tú: ' : ''}${c.last.text}`) : 'Saluda a tu gymbro 👋'}</span></div>
      ${isUnread(c) ? '<span class="dot-new" aria-label="Mensajes nuevos"></span>' : `<span class="muted small">${c.last ? fmtWhen(c.last.at) : ''}</span>`}
    </a>`;
  }).join('');
  return `${header('Mensajes', { home: true, sub: 'Chatea con tus gymbros' })}
    ${pushAskCard()}
    <a class="btn primary block center" href="#/gymbro" style="margin:0 0 12px">+ Agregar gymbro</a>
    ${coachRows()}
    ${viewing ? '' : (last => `<a class="card chat-item ai-item" href="#/ia">${AI_AV}
      <div class="grow"><strong>Entrenador IA</strong><span class="muted small">${last ? esc(`${last.r === 'u' ? 'Tú: ' : ''}${last.t}`) : 'Pregúntale sobre tu entrenamiento y tu dieta'}</span></div></a>`)(aiChat()[aiChat().length - 1])}
    ${!chatsLoaded ? '<p class="empty">Cargando…</p>'
      : chatsError && !chats.length ? '<p class="empty">No se pudieron cargar tus chats. Revisa tu internet y vuelve a abrir la app.</p>'
      : list || '<p class="empty">Todavía no tienes gymbros. Toca "Agregar gymbro" y mándale tu link a un amigo.</p>'}`;
}

// Mi perfil → Privacidad: qué ven tus gymbros y los avisos de PRs
function viewPrivacy() {
  const sessions = exerciseSessions(), pick = db.body.prPick || [];
  return `${header('Privacidad', { back: true, sub: 'Lo que ven tus gymbros en tu perfil' })}
    <label class="card toggle-row" style="margin-top:0">
      <input type="checkbox" data-action="share-profile" ${shareProfile() ? 'checked' : ''}>
      <span class="grow">Compartir mi perfil con mis gymbros<br><span class="muted small">Si lo apagas, solo ven tu nombre. Nadie más que tus gymbros puede verlo.</span></span>
    </label>
    ${shareProfile() ? `
    <h2>Mostrar en mi perfil</h2>
    <section class="card profile-fields">
      ${PROFILE_FIELDS.map(([k, label]) => `<label class="toggle-row small-toggle">
        <input type="checkbox" data-action="profile-field" data-k="${k}" ${showInProfile(k) ? 'checked' : ''}> <span>${label}</span>
      </label>`).join('')}
    </section>
    <h2>Récords destacados</h2>
    <p class="muted small" style="margin:0 0 8px">Elige hasta ${FEATURED_MAX} (${pick.length}/${FEATURED_MAX}). Si no eliges ninguno, se muestran tus ${FEATURED_MAX} ejercicios más entrenados.</p>
    ${sessions.length ? `<section class="card profile-fields">
      ${sessions.map(x => `<label class="toggle-row small-toggle">
        <input type="checkbox" data-action="pr-pick" data-id="${esc(x.id)}" ${pick.includes(x.id) ? 'checked' : ''} ${!pick.includes(x.id) && pick.length >= FEATURED_MAX ? 'disabled' : ''}>
        <span class="grow">${esc(x.name)}</span><span class="muted small">${plural(x.n, 'sesión', 'sesiones')}</span>
      </label>`).join('')}
    </section>` : '<p class="muted card">Cuando guardes entrenamientos podrás elegirlos aquí.</p>'}` : ''}
    <h2>Avisos</h2>
    <label class="card toggle-row" style="margin-top:0">
      <input type="checkbox" data-action="auto-pr" ${autoPR() ? 'checked' : ''}>
      <span class="grow">Avisar mis PRs a mis gymbros<br><span class="muted small">Cuando superes el récord estimado (1RM) de uno de tus récords destacados, se envía solo a tus chats.</span></span>
    </label>`;
}

function viewAddGymbro() {
  const code = inviteCode();
  return `${header('Agregar gymbro', { back: true })}
    <section class="card share-box">
      <div class="muted">Tu código de gymbro</div>
      ${code ? `<div class="code">${fmtCode(code)}</div>
        <div class="ex-actions">
          <button class="btn primary" data-action="send-invite">Enviar</button>
        </div>`
      : inviteError ? '<p>No se pudo crear tu código. Revisa tu internet.</p><button class="btn primary" data-action="make-invite">Reintentar</button>'
      : '<p class="muted">Creando tu código…</p>'}
      <p class="muted hint">Mándale tu link a un amigo. Cuando lo toque quedan conectados como gymbros y pueden chatear. Solo puede agregarte quien tenga tu código.</p>
    </section>
    ${importForm('Agregar gymbro con código', 'gymbro')}`;
}

// Crea tu código de gymbro la primera vez (si ya existe ese código se prueba otro)
async function ensureInvite() {
  if (inviteCode() || inviteBusy || inviteError) return;
  inviteBusy = true;
  for (let attempt = 0; attempt < 3; attempt++) {
    const code = newCode();
    try {
      await withTimeout(cloud.createInvite(code, { ownerUid: user.uid, ownerName: user.username || '' }));
      localStorage.setItem(inviteKey(), code);
      break;
    } catch (e) {
      if (e.code === 'permission-denied' && attempt < 2) continue;
      inviteError = true;
      break;
    }
  }
  inviteBusy = false;
  if (routeParts()[0] === 'gymbro') refresh();
}

async function addGymbro(code, inv, showError) {
  if (inv.ownerUid === user.uid) return showError('Ese es tu propio código de gymbro. Mándaselo a un amigo.');
  const members = [user.uid, inv.ownerUid].sort();
  const id = members.join('_');
  let existing = chats.find(c => c.id === id);
  if (!existing) { try { existing = await withTimeout(cloud.getChat(id)); } catch (e) { /* se intenta crear */ } }
  if (!existing) {
    if (!await ask(`¿Agregar a ${inv.ownerName || 'este usuario'} como gymbro?`)) return;
    try {
      await withTimeout(cloud.createChat(id, {
        members, via: code, last: null,
        names: { [user.uid]: user.username || 'Gymbro', [inv.ownerUid]: inv.ownerName || 'Gymbro' },
      }));
    } catch (e) {
      return showError('No se pudo agregar. Revisa tu internet e intenta de nuevo.');
    }
  }
  importOpen = false;
  go('#/chat/' + id);
}

// Mensajes del chat abierto (en vivo mientras está en pantalla)
function openMessages(id) {
  if (chatMsgs.id === id) return;
  closeMessages();
  chatMsgs = { id, list: [], loaded: false, stop: () => {} };
  chatMsgs.stop = cloud.listenMessages(id, list => {
    if (chatMsgs.id !== id) return;
    chatMsgs.list = list;
    chatMsgs.loaded = true;
    const c = chats.find(x => x.id === id);
    if (c && c.last) markRead(id, c.last.at);
    paintMessages();
    if (routeParts()[0] === 'perfil') refresh();
  });
}
function closeMessages() {
  selectedMsg = null;
  editingMsg = null;
  chatMsgs.stop();
  chatMsgs = { id: null, list: [], loaded: false, stop: () => {} };
}

// ---------- Entrenador IA (Gemini, en el servidor: Servidor/functions/coach.js) ----------
// Un chat que responde con tus datos: la app arma un resumen (split, rutinas, entrenos de las últimas 6 semanas, peso y
// dieta) y lo manda con la conversación. La conversación queda en este teléfono (no en tu cuenta: así tu coach no la ve).
// Máximo 15 mensajes por persona al día (lo cuenta el servidor).
const AI_AV = '<span class="avatar ai-av" aria-hidden="true">IA</span>';
const aiChatKey = () => `desdel-ia-${user && user.uid}`;
let aiChatCache = null, aiChatBusy = false, aiChatErr = null, aiChatLeft = null;   // aiChatErr: { msg, stop }
function aiChat() {
  if (aiChatCache && aiChatCache.uid === (user && user.uid)) return aiChatCache.list;
  let list = [];
  try { list = JSON.parse(localStorage.getItem(aiChatKey()) || '[]'); } catch (e) { list = []; }
  aiChatCache = { uid: user && user.uid, list: Array.isArray(list) ? list : [] };
  return aiChatCache.list;
}
function aiChatSave() {
  const list = aiChat();
  if (list.length > 60) list.splice(0, list.length - 60);
  try { localStorage.setItem(aiChatKey(), JSON.stringify(list)); } catch (e) { /* sin espacio: queda solo en memoria */ }
}
// Resumen de tus datos para la IA (texto corto, en palabras)
function aiContext() {
  const L = [], f1 = n => fmtNum(round1(n)), dm = iso => new Date(iso).toLocaleDateString('es-CL', { day: 'numeric', month: 'long' });
  const b = db.body || {}, age = b.birthYear ? new Date().getFullYear() - b.birthYear : null;
  L.push(`Hoy: ${dm(new Date().toISOString())}.`);
  L.push(`Persona: ${b.sex === 'm' ? 'mujer' : b.sex === 'h' ? 'hombre' : 'sexo no indicado'}${age ? `, ${age} años` : ''}${b.heightCm ? `, ${b.heightCm} cm` : ''}.`);
  const bw = db.bodyweight || [];
  if (bw.length) {
    const last = bw[bw.length - 1], old = bw.find(x => Date.parse(x.date) >= Date.now() - 60 * 864e5) || bw[0];
    L.push(`Peso corporal: ${f1(last.kg)} kg el ${dm(last.date)}${old !== last ? ` (el ${dm(old.date)}: ${f1(old.kg)} kg)` : ''}.`);
  }
  const prog = activeProgram(), week = db.plan && db.plan.days && db.plan.days[0] ? db.plan.days[0].r : null, rIds = new Set();
  if (week && week.some(Boolean)) {
    L.push(`Split activo${prog ? ` "${prog.name}"` : ''}: ${week.map((id, d) => { const r = id && db.routines.find(x => x.id === id); if (r) rIds.add(r.id); return r ? `${DAY_SHORT[d]} ${r.name}` : null; }).filter(Boolean).join(', ')}.`);
  } else L.push('No tiene un split activo.');
  for (const r of rIds.size ? db.routines.filter(r => rIds.has(r.id)) : db.routines.slice(0, 6)) {
    L.push(`Rutina ${r.name}: ${r.exercises.map(e => `${e.name}${e.goalSets ? ` ${e.goalSets}x${e.goalReps || '?'}` : ''}${e.goalRir ? ` RIR ${e.goalRir}` : ''}`).join('; ') || '(vacía)'}.`);
  }
  if (deloadOn()) L.push('Esta semana tiene activada la semana de descarga.');
  const ws = db.workouts.filter(w => Date.parse(w.date) >= Date.now() - 42 * 864e5).sort((a, c) => (a.date < c.date ? -1 : 1));
  L.push(`Entrenos de las últimas 6 semanas: ${ws.length}${ws.length ? ` (el último el ${dm(ws[ws.length - 1].date)}: ${ws[ws.length - 1].routineName || 'entreno libre'})` : ''}.`);
  if (ws.length) {
    L.push('Por ejercicio (fecha: series peso×repeticiones; kg salvo que diga otra unidad):');
    const by = new Map(), val = v => (typeof v === 'number' ? v : num(v));
    for (const w of ws) for (const e of w.exercises) {
      const sets = (e.sets || []).map(s => { const wv = val(s.w), r = val(s.r), r2 = val(s.r2);
        return r == null && r2 == null ? null : `${wv == null ? '?' : fmtNum(wv)}×${r == null ? '-' : fmtNum(r)}${r2 != null ? `/${fmtNum(r2)}` : ''}`; }).filter(Boolean);
      if (!sets.length) continue;
      const x = by.get(e.name) || by.set(e.name, { u: [e.bw ? 'lastre' : '', e.unit && e.unit !== 'kg' ? e.unit : ''].filter(Boolean).join(' '), list: [] }).get(e.name);
      x.list.push(`${dm(w.date)}: ${sets.join(', ')}`);
    }
    for (const [n, x] of by) L.push(`- ${n}${x.u ? ` (${x.u})` : ''}: ${x.list.slice(-6).join(' | ')}`);
  }
  const nut = todayNutrition();
  L.push(nut.diet ? `Dieta "${nut.diet.name}": ${fmtKcal(nut.goal.kcal)} kcal, proteína ${Math.round(nut.goal.p)} g, carbohidratos ${Math.round(nut.goal.c)} g y grasas ${Math.round(nut.goal.f)} g al día.`
    : 'No tiene una dieta armada en la app.');
  return L.join('\n').slice(0, 15000);
}
// Preguntas para partir (una con su ejercicio más entrenado)
function aiCoachIdeas() {
  const top = exerciseSessions()[0];
  return [top ? `¿Por qué no subo en ${top.name.toLowerCase()}?` : '¿Cómo armo mi primera rutina?', '¿Cómo voy este mes?',
    '¿Qué cambio si me duele el hombro en press?', '¿Cuánta proteína debería comer?'];
}
async function aiCoachSend(text) {
  const list = aiChat();
  text = String(text || '').trim();
  if (aiChatBusy) return;
  if (!text && !(list.length && list[list.length - 1].r === 'u')) return;   // sin texto = reintentar la última pregunta
  if (!navigator.onLine) return notice('Necesitas internet para hablar con el Entrenador IA.');
  if (text) list.push({ r: 'u', t: text.slice(0, 1000), at: Date.now() });
  aiChatBusy = true; aiChatErr = null; aiChatSave();
  const paint = () => { if (routeParts()[0] === 'ia') { render(); scrollChatBottom(); } };
  paint();
  try {
    const res = await cloud.aiCoach({ messages: list.slice(-16).map(m => ({ role: m.r === 'u' ? 'user' : 'model', text: m.t })), context: aiContext(), hasCoach: !!myCoach });
    list.push({ r: 'm', t: res.text, at: Date.now() });
    aiChatLeft = res.left;
  } catch (e) {
    const code = String((e && e.code) || '').replace('functions/', '');
    // Saturada o sin internet se puede reintentar (dura poco); el límite del día no
    aiChatErr = code === 'resource-exhausted' ? { stop: true, msg: 'Ya usaste tus 15 mensajes de hoy. Mañana puedes seguir conversando.' } : { ...aiErr(e), stop: false };
  }
  aiChatBusy = false; aiChatSave();
  paint();
}
function viewAiCoach() {
  const list = aiChat(), last = list[list.length - 1];
  let lastDay = '';
  const msgs = list.map((m, k) => {
    const day = dayLabel(m.at), sep = day !== lastDay ? `<div class="chat-day">${day}</div>` : '';
    lastDay = day;
    return `${sep}<div class="msg ${m.r === 'u' ? 'mine' : 'ai-msg'}"><div class="pre">${esc(m.t)}</div><span class="msg-time">${hhmm(m.at)}</span></div>
      ${m.r === 'm' && k === list.length - 1 && !aiChatBusy ? '<button class="link small ai-report" data-action="ai-chat-report">Reportar un error</button>' : ''}`;
  }).join('');
  return `${header('Entrenador IA', { back: true, sub: 'Responde con tus datos de Desdel', avatar: AI_AV })}
    <div class="chat-msgs ai-chat">
      <p class="ai-intro muted small">Soy una inteligencia artificial: para responder uso tus rutinas, tus entrenos de las últimas 6 semanas, tu peso y tu dieta. Puedo equivocarme; si tienes dolor o una lesión, consulta a un profesional.${myCoach ? ' Lo que cambies, coméntalo también con tu coach.' : ''}</p>
      ${msgs}
      ${aiChatBusy ? '<div class="msg ai-msg"><div class="pre ai-typing">Escribiendo…</div></div>' : ''}
      ${aiChatErr ? `<div class="ai-err"><p class="small">${esc(aiChatErr.msg)}</p>${aiChatErr.stop || !(last && last.r === 'u') ? '' : '<button class="btn small-btn" data-action="ai-chat-retry">Reintentar</button>'}</div>` : ''}
      ${!list.length && !aiChatBusy ? `<div class="ai-chips ai-chat-ideas">${aiCoachIdeas().map(t => `<button type="button" class="chip" data-action="ai-chat-idea" data-t="${esc(t)}">${esc(t)}</button>`).join('')}</div>` : ''}
      ${list.length && !aiChatBusy ? `<p class="ai-foot muted small">${aiChatLeft != null ? `Te ${aiChatLeft === 1 ? 'queda' : 'quedan'} ${plural(aiChatLeft, 'mensaje')} hoy · ` : ''}<button class="link small" data-action="ai-chat-clear">Borrar conversación</button></p>` : ''}
    </div>
    <form class="chat-bar" data-form="ai-chat" novalidate>
      <input name="text" placeholder="Pregúntale algo" autocomplete="off" maxlength="1000" enterkeyhint="send" aria-label="Mensaje para el Entrenador IA">
      <button class="btn primary"${aiChatBusy ? ' disabled' : ''}>Enviar</button>
    </form>`;
}
function viewChat(id) {
  const c = chats.find(x => x.id === id);
  if (!c) {
    if (chatsLoaded) { location.replace('#/social'); return ''; }
    return `${header('Chat', { back: true })}<p class="empty">Cargando…</p>`;
  }
  openMessages(id);
  loadProfile(otherUid(c));
  return `${header(gymbroName(c), { back: true, sub: 'Ver perfil ›', href: `#/perfil/${c.id}`, avatar: avatarHtml(gymbroName(c), gymbroPhoto(c), 'small') })}
    <div class="chat-msgs">${msgsHtml()}</div>
    ${attachPanel()}
    <form class="chat-bar ${editingMsg ? 'editing' : ''}" data-form="chat-send" novalidate>
      ${editingMsg ? `<div class="edit-banner"><span>✏️ Editando mensaje</span><button type="button" class="btn ghost small-btn" data-action="msg-edit-cancel">Cancelar</button></div>`
        : '<button type="button" class="icon" data-action="attach" aria-label="Enviar dieta, rutina o entrenamiento">＋</button>'}
      <input name="text" placeholder="Mensaje" autocomplete="off" maxlength="1000" enterkeyhint="${editingMsg ? 'done' : 'send'}" aria-label="Mensaje">
      <button class="btn primary">${editingMsg ? 'Guardar' : 'Enviar'}</button>
    </form>`;
}

function msgsHtml() {
  if (!chatMsgs.loaded) return '<p class="empty">Cargando…</p>';
  if (!chatMsgs.list.length) return '<p class="empty">Todavía no hay mensajes. ¡Saluda! 👋<br>Con ＋ puedes enviarle una dieta, una rutina o un entrenamiento.</p>';
  let lastDay = '';
  return chatMsgs.list.map(m => {
    const day = dayLabel(m.at);
    const sep = day !== lastDay ? `<div class="chat-day">${day}</div>` : '';
    lastDay = day;
    const mine = m.from === user.uid, sel = mine && selectedMsg === m.id;
    // Tus mensajes: al tocarlos aparece "Eliminar"
    return `${sep}<div class="msg ${mine ? 'mine' : ''} ${sel ? 'selected' : ''}" ${mine ? `data-action="msg-select" data-id="${esc(m.id)}"` : ''}>${msgBody(m, mine)}<span class="msg-time">${m.edited ? 'editado · ' : ''}${hhmm(m.at)}</span></div>
      ${sel ? `<div class="msg-actions">
        ${m.type === 'text' ? `<button class="btn small-btn" data-action="msg-edit" data-id="${esc(m.id)}">✏️ Editar</button>` : ''}
        <button class="btn small-btn danger-text" data-action="msg-del" data-id="${esc(m.id)}">🗑 Eliminar para los dos</button>
      </div>` : ''}`;
  }).join('');
}

function msgBody(m, mine) {
  const add = label => (mine ? '' : `<button class="btn" data-action="msg-add" data-id="${esc(m.id)}">${label}</button>`);
  switch (m.type) {
    case 'diet':
      return `<div class="msg-card"><span class="muted small">🥗 Dieta</span><strong>${esc(m.diet.name)}</strong>
        <span class="muted small">${plural(m.diet.meals.length, 'comida')} · ${fmtKcal(sharedDietKcal(m.diet))} kcal</span>${add('Agregar a mis dietas')}</div>`;
    case 'routine':
      return `<div class="msg-card"><span class="muted small">🏋️ Rutina</span><strong>${esc(m.routine.name)}</strong>
        <span class="muted small">${esc(m.routine.exercises.map(ex => ex.name).join(' · '))}</span>${add('Agregar a mis rutinas')}</div>`;
    case 'workout':
      return `<div class="msg-card"><span class="muted small">💪 Entrenamiento</span><div class="pre">${esc(m.text)}</div></div>`;
    case 'program':
      return `<div class="msg-card"><span class="muted small">📅 Split</span><strong>${esc(m.program.name)}</strong>
        <span class="muted small">${plural(payloadDays(m.program), 'día')} por semana${m.program.weeks > 1 ? ` · se repite cada ${m.program.weeks} semanas` : ''}</span>
        <span class="muted small">${esc(payloadWeekLine(m.program))}</span>${add('Añadir a mis splits')}</div>`;
    case 'pr':
      return `<div class="msg-card"><span class="muted small">🔥 ¡Nuevo PR!</span><div class="pre">${esc(m.text)}</div></div>`;
    case 'video':
      return `<div class="msg-card"><span class="muted small">🎬 Video de técnica</span><strong>${esc(m.video.title || 'Video')}</strong>
        <button class="btn" data-action="video-open" data-path="${esc(m.video.path)}" data-title="${esc(m.video.title || '')}" data-at="${+m.at || 0}">${PLAY_ICON}Ver video</button></div>`;
    default:
      return `<div class="pre">${esc(m.text || '')}</div>`;
  }
}

// Repinta solo los mensajes (sin redibujar la pantalla, para no cerrar el teclado)
function paintMessages() {
  const box = $app.querySelector('.chat-msgs');
  if (!box) return;
  const doc = document.documentElement;
  const nearBottom = innerHeight + scrollY >= doc.scrollHeight - 160;
  box.innerHTML = msgsHtml();
  const last = chatMsgs.list[chatMsgs.list.length - 1];
  if (nearBottom || (last && last.from === user.uid)) scrollChatBottom();
}
const scrollChatBottom = () => requestAnimationFrame(() => window.scrollTo(0, document.documentElement.scrollHeight));

function attachPanel() {
  if (!attach) return '';
  if (attach === 'menu') {
    return `<section class="card attach">
      <button class="btn block" data-action="attach-pick" data-kind="diet">🥗 Enviar una dieta</button>
      <button class="btn block" data-action="attach-pick" data-kind="routine">🏋️ Enviar una rutina</button>
      <button class="btn block" data-action="attach-pick" data-kind="workout">💪 Enviar un entrenamiento</button>
      <button class="btn block" data-action="attach-pick" data-kind="program">📅 Enviar un split</button>
      <button class="btn ghost block" data-action="attach-close">Cancelar</button>
    </section>`;
  }
  const items = attach === 'program'
    ? db.programs.map(p => [p.id, p.name || '(sin nombre)', `${plural(myProgDays(p.days), 'día')} por semana`])
    : attach === 'diet'
    ? N().diets.map(d => [d.id, d.name, `${plural(d.meals.length, 'comida')} · ${fmtKcal(dietMacros(d).kcal)} kcal`])
    : attach === 'routine'
      ? db.routines.filter(r => r.exercises.length).map(r => [r.id, r.name || '(sin nombre)', plural(r.exercises.length, 'ejercicio')])
      : db.workouts.slice(-20).reverse().map(w => [w.id, w.routineName, fmtDate(w.date)]);
  const title = { diet: '¿Qué dieta?', routine: '¿Qué rutina?', workout: '¿Qué entrenamiento?', program: '¿Qué split?' }[attach];
  const none = { diet: 'Todavía no tienes dietas.', routine: 'Todavía no tienes rutinas con ejercicios.', workout: 'Todavía no tienes entrenamientos guardados.',
    program: 'Todavía no tienes splits. Créalos en Entreno → Split.' }[attach];
  return `<section class="card attach">
      <div class="muted small">${title}</div>
      ${items.map(([id, name, sub]) => `<button class="btn block attach-item" data-action="attach-send" data-id="${id}">
        <span class="grow">${esc(name)}</span><span class="muted small">${esc(sub)}</span></button>`).join('') || `<p class="muted">${none}</p>`}
      <button class="btn ghost block" data-action="attach-close">Cancelar</button>
    </section>`;
}

function sendMsg(chatId, msg, preview) {
  return cloud.sendMessage(chatId, { from: user.uid, ...msg }, preview.slice(0, 120))
    .catch(() => notice('No se pudo enviar el mensaje. Revisa tu internet e intenta de nuevo.'));
}

function sendText(f) {
  const text = f.elements.text.value.trim();
  if (!text) return;
  if (editingMsg) return saveMsgEdit(text);
  f.elements.text.value = '';
  f.elements.text.focus();
  sendMsg(routeParts()[1], { type: 'text', text }, text);
}

// Editar un mensaje tuyo: el texto pasa a la barra de abajo y "Guardar" lo cambia para los dos
function startMsgEdit(id) {
  const m = chatMsgs.list.find(x => x.id === id);
  if (!m || m.type !== 'text') return;
  editingMsg = id;
  selectedMsg = null;
  attach = null;
  render();
  const input = $app.querySelector('[data-form="chat-send"] input');
  input.value = m.text;
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  const bubble = $app.querySelector(`.msg[data-id="${CSS.escape(id)}"]`);
  if (bubble) bubble.scrollIntoView({ block: 'center' });   // que se vea el mensaje que estás editando
}
function cancelMsgEdit() {
  editingMsg = null;
  render();
}
function saveMsgEdit(text) {
  const id = editingMsg, chatId = chatMsgs.id, m = chatMsgs.list.find(x => x.id === id);
  editingMsg = null;
  if (m && m.text !== text) {
    const isLast = chatMsgs.list[chatMsgs.list.length - 1] === m;
    m.text = text; m.edited = true;   // se ve al tiro; la nube lo confirma después
    cloud.editMessage(chatId, id, text, isLast ? { text: text.slice(0, 120), from: m.from, at: m.at } : undefined)
      .catch(() => notice('No se pudo editar el mensaje. Revisa tu internet e intenta de nuevo.'));
  }
  render();
}

function shareMsg(kind, id) {   // [mensaje, vista previa] o null si no hay nada que mandar
  if (kind === 'video') { const title = (shareSheet && shareSheet.name) || 'Video'; return [{ type: 'video', video: { path: id, title } }, `🎬 Video: ${title}`]; }
  if (kind === 'program') { const p = db.programs.find(x => x.id === id), pr = p && checkSendable(p); return pr ? [{ type: 'program', program: pr }, `📅 Split: ${pr.name}`] : null; }
  if (kind === 'diet') { const d = dietById(id); return d ? [{ type: 'diet', diet: dietPayload(d) }, `🥗 Dieta: ${d.name}`] : null; }
  if (kind === 'routine') { const r = db.routines.find(x => x.id === id); return r ? [{ type: 'routine', routine: routinePayload(r) }, `🏋️ Rutina: ${r.name}`] : null; }
  const w = db.workouts.find(x => x.id === id); return w ? [{ type: 'workout', text: workoutShareText(w, true) }, `💪 Entrenamiento: ${w.routineName}`] : null;
}
function sendAttachment(id) {
  const chatId = routeParts()[1], m = shareMsg(attach, id);
  if (!m) return;
  sendMsg(chatId, m[0], m[1]);
  attach = null; render(); scrollChatBottom();
}

// Panel "Compartir": mandarlo por el chat a tus gymbros (a uno o a varios) o por otra app
let shareSheet = null;   // { kind: 'workout' | 'routine' | 'diet' | 'program', id, name, at: ruta, sent: chats ya enviados }
function openShare(kind, id, title = '') {
  if (kind === 'video') { shareSheet = { kind, id, name: title, at: location.hash, sent: [] }; render(); return; }
  const ok = kind === 'routine' ? (db.routines.find(x => x.id === id) || {}).exercises?.length || (notice('Agrega ejercicios a la rutina antes de compartirla.'), 0)
    : kind === 'diet' ? (dietById(id) || { meals: [] }).meals.some(m => m.items.length) || (notice('Agrega alimentos a la dieta antes de compartirla.'), 0)
    : shareMsg(kind, id);
  if (!ok) return;
  const name = kind === 'program' ? db.programs.find(x => x.id === id).name : kind === 'diet' ? dietById(id).name
    : kind === 'routine' ? db.routines.find(x => x.id === id).name : db.workouts.find(x => x.id === id).routineName;
  shareSheet = { kind, id, name, at: location.hash, sent: [] };
  render();
}
function shareToChat(chatId) {
  const c = chats.find(x => x.id === chatId), m = shareSheet && shareMsg(shareSheet.kind, shareSheet.id);
  if (!c || !m || shareSheet.sent.includes(chatId)) return;
  shareSheet.sent.push(chatId); render();
  (shareSheet.kind === 'video' ? cloud.shareVideo(shareSheet.id, otherUid(c)) : Promise.resolve())   // el gymbro queda con permiso para verlo
    .then(() => cloud.sendMessage(c.id, { from: user.uid, ...m[0] }, m[1].slice(0, 120)))
    .then(() => showNote(`Enviado a ${gymbroName(c)} ✓`), () => {
      if (shareSheet) { shareSheet.sent = shareSheet.sent.filter(x => x !== chatId); render(); }
      notice('No se pudo enviar el mensaje. Revisa tu internet e intenta de nuevo.');
    });
}
// Sube lo compartido con un código nuevo (si el código ya existe se prueba otro); null si no se pudo
async function newShareCode(data) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const code = newCode();
    try {
      await withTimeout(cloud.shareRoutine(code, { ownerUid: user.uid, ownerName: user.username || '', ...data }));
      return code;
    } catch (e) {
      if (e.code === 'permission-denied' && attempt < 2) continue;   // código repetido: se prueba otro
      notice(e.code === 'auth/network-request-failed' || !navigator.onLine
        ? 'Se necesita internet para compartir.' : 'No se pudo preparar el link. Intenta de nuevo en un rato.');
      return null;
    }
  }
  return null;
}
// Otra app (WhatsApp…): el entreno va como texto; rutina, dieta y programa con su link
async function shareOut() {
  const sh = shareSheet;
  if (!sh || sh.busy) return;
  if (sh.kind === 'workout') return sendOut(workoutShareText(db.workouts.find(x => x.id === sh.id)));
  if (!sh.code) {
    const m = shareMsg(sh.kind, sh.id);
    if (!m) return;
    const { type, ...data } = m[0];
    sh.busy = true; render();
    sh.code = await newShareCode(data);
    sh.busy = false;
    if (shareSheet !== sh) return;   // se cerró mientras tanto
    render();
    if (!sh.code) return;
  }
  sendOut(shareText({ name: sh.name, code: sh.code, kind: sh.kind }));
}
function sendOut(text) {
  if (navigator.share) {   // si el teléfono no abre el menú esta vez, el link ya queda listo para volver a tocar
    navigator.share({ text }).then(() => { shareSheet = null; render(); }, () => {});
    return;
  }
  // Computador sin menú de compartir: se copia el texto
  navigator.clipboard.writeText(text).then(() => showNote('Copiado, pégalo en WhatsApp'),
    () => window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank'));
}
function shareSheetHtml() {
  const sh = shareSheet;
  const what = { workout: 'entrenamiento', routine: 'rutina', diet: 'dieta', program: 'split', video: 'video' }[sh.kind];
  const when = c => (c.last ? c.last.at : c.createdAt || 0);
  const rows = chats.slice().sort((a, b) => when(b) - when(a)).map(c => {
    const name = gymbroName(c), sent = sh.sent.includes(c.id);
    return `<button class="share-to" data-action="share-to" data-id="${c.id}" ${sent ? 'disabled' : ''} aria-label="${sent ? `Enviado a ${esc(name)}` : `Enviar a ${esc(name)}`}">
        ${avatarHtml(name, gymbroPhoto(c))}<strong class="grow">${esc(name)}</strong>
        <span class="share-st ${sent ? 'sent' : ''}">${sent ? 'Enviado ✓' : 'Enviar'}</span></button>`;
  }).join('');

  return `<div class="modal-wrap">
    <div class="modal-back" data-action="share-close"></div>
    <section class="modal card share-sheet" role="dialog" aria-modal="true" aria-label="Compartir ${what}">
      <div class="guide-head"><h2>Compartir ${what}</h2><button class="icon small" data-action="share-close" aria-label="Cerrar">✕</button></div>
      <p class="muted small" style="margin:0">${esc(sh.name || '')}</p>
      <h3 class="guide-zone">Por chat a tus gymbros</h3>
      ${!chatsLoaded ? '<p class="muted small">Cargando…</p>'
        : rows ? `<div class="share-list">${rows}</div>`
        : '<p class="muted small" style="margin:0">Todavía no tienes gymbros. <a href="#/gymbro" data-action="share-close">Agrega uno</a> y podrás mandárselo por el chat.</p>'}
      ${sh.kind === 'video' ? '' : `<h3 class="guide-zone">Otras apps</h3>
      <button class="btn block" data-action="share-out" ${sh.busy ? 'disabled' : ''}>${sh.busy ? 'Preparando link…' : 'WhatsApp u otra app'}</button>`}
      <button class="btn ${sh.sent.length ? 'primary' : ''} block" data-action="share-close">${sh.sent.length ? 'Listo' : 'Cancelar'}</button>
    </section>
  </div>`;
}

// Texto corto del mensaje para la lista de chats
const msgPreview = m => ({
  diet: () => `🥗 Dieta: ${m.diet.name}`,
  routine: () => `🏋️ Rutina: ${m.routine.name}`,
  workout: () => '💪 Entrenamiento',
  pr: () => '🔥 Nuevo PR',
  program: () => `📅 Split: ${m.program.name}`,
  video: () => `🎬 Video: ${m.video.title || ''}`,
}[m.type] || (() => m.text || ''))().slice(0, 120);

// Borra un mensaje tuyo para los dos; si era el último, la lista de chats muestra el anterior
function deleteMessage(id) {
  const k = chatMsgs.list.findIndex(x => x.id === id);
  if (k < 0) return;
  const chatId = chatMsgs.id;
  const rest = chatMsgs.list.filter(x => x.id !== id);
  const wasLast = k === chatMsgs.list.length - 1;
  const prev = rest[rest.length - 1];
  const last = !wasLast ? undefined : prev ? { text: msgPreview(prev), from: prev.from, at: prev.at } : null;
  selectedMsg = null;
  chatMsgs.list = rest;   // se quita al tiro de la pantalla
  paintMessages();
  cloud.deleteMessage(chatId, id, last).catch(() => notice('No se pudo eliminar el mensaje. Revisa tu internet e intenta de nuevo.'));
}

// Agregar a tu app la dieta o rutina que te mandaron
function addFromMessage(id) {
  const m = chatMsgs.list.find(x => x.id === id);
  const c = chats.find(x => x.id === chatMsgs.id);
  if (!m) return;
  const data = { ownerName: c ? gymbroName(c) : '' };
  if (m.type === 'program') useSharedProgram(m.program, data.ownerName);
  else if (m.type === 'diet') importDiet({ ...data, diet: m.diet });
  else if (m.type === 'routine') importRoutineData({ ...data, routine: m.routine });
}

// Básicos: sus récords muestran el 1RM estimado (o el lastre máx. en dominadas y fondos)
const E1RM_GUIDES = new Set(['sentadilla', 'sentadilla-frontal', 'peso-muerto', 'peso-muerto-sumo', 'peso-muerto-rumano', 'press-banca', 'press-inclinado-barra',
  'press-militar', 'press-militar-sentado', 'dominadas', 'dominadas-supinas', 'fondos']);
const showsE1rm = ex => { const g = guideFor(ex.name, (db.routines.flatMap(r => r.exercises).find(e => e.id === ex.exerciseId) || {}).guide); return !!g && E1RM_GUIDES.has(g.id); };
// PRs del entrenamiento: 1RM estimado de la 1ª serie mayor que el mejor anterior (en cualquier rutina),
// y desde la 2ª serie, superar a tu mejor serie de esa misma posición en esa rutina (lo que marca el gráfico que sube)
// ---------- Resumen del entreno ----------
// Kilos levantados: peso × repeticiones de todas las series (con bajadas y rest pause). Peso corporal: solo el lastre.
// En placas no se sabe cuánto pesa, así que no suma
function sessionKg(w) {
  let t = 0;
  for (const ex of w.exercises) {
    if (ex.unit === 'placas') continue;
    const add = x => { t += toKg(Math.max(0, x.w || 0), ex.unit) * ((x.r || 0) + (isSideSet(x) ? x.r2 || 0 : 0)); };
    for (const st of ex.sets) { add(st); (st.drops || []).forEach(add); }
  }
  return Math.round(t);
}
const kgTxt = n => Math.round(n).toLocaleString('es-CL');
// Con qué se compara: cosas y animales; se elige uno que dé entre 2 y 20 (distinto según el entreno)
const VOL_THINGS = [[45, '🐕', 'perro grande', 'perros grandes', 'Un perro grande'], [190, '🦁', 'león', 'leones', 'Un león'], [400, '🎹', 'piano de cola', 'pianos de cola', 'Un piano de cola'],
  [500, '🐎', 'caballo', 'caballos', 'Un caballo'], [900, '🐂', 'toro', 'toros', 'Un toro'], [1200, '🚗', 'auto', 'autos', 'Un auto'], [2300, '🦏', 'rinoceronte', 'rinocerontes', 'Un rinoceronte'],
  [5000, '🐘', 'elefante', 'elefantes', 'Un elefante'], [13000, '🚌', 'micro', 'micros', 'Una micro'], [30000, '🐋', 'ballena jorobada', 'ballenas jorobadas', 'Una ballena jorobada']];
function volThing(kg, seed) {
  const c = VOL_THINGS.map(t => ({ kg: t[0], emo: t[1], one: t[2], many: t[3], art: t[4], n: Math.round(kg / t[0]) })).filter(t => t.n >= 2 && t.n <= 20);
  if (!c.length) return null;
  const h = [...String(seed)].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 7);
  return c[h % c.length];
}
// Lo mismo que la vez pasada que hiciste esta rutina (sin descargas ni vueltas de pausa)
function prevSameRoutine(w) {
  if (!w.routineId || w.deload || w.comeback) return null;
  let p = null;
  for (const o of db.workouts) if (o !== w && o.routineId === w.routineId && o.date < w.date && !o.deload && !o.comeback && (!p || o.date > p.date)) p = o;
  return p;
}
// Récords agrupados por ejercicio: cuántas series récord y, si se puede, el 1RM de la 1ª serie
function prGroups(w) {
  const g = new Map();
  for (const pr of newPRs(w)) {
    const o = g.get(pr.id) || { name: pr.name, n: 0, rm: null, set: null, sns: [] };
    o.n++; if (pr.sn) o.sns.push(pr.sn); if (pr.rm && !o.rm) o.rm = pr.rm; if (!o.set) o.set = pr.set;
    g.set(pr.id, o);
  }
  return [...g.values()];
}
// "Serie 2" o "Series 1, 2 y 4": en qué series fue el récord
const serieTxt = sns => (!sns.length ? '' : sns.length === 1 ? `Serie ${sns[0]}` : `Series ${sns.slice(0, -1).join(', ')} y ${sns[sns.length - 1]}`);
const prRight = (o, html = true) => {
  const b = t => (html ? `<b>${t}</b>` : t);
  if (!o.rm) return b(o.set || '');
  const u = unitShort(o.rm.unit);
  return `${o.rm.bw ? 'Lastre máx.' : '1RM'} ${b(`${o.rm.bw ? '+' : ''}${fmtNum(o.rm.v)} ${u}`)}${o.rm.d > 0 ? ` ${html ? `<em class="up">▲ ${fmtNum(o.rm.d)}</em>` : `▲ ${fmtNum(o.rm.d)}`}` : ''}`;
};
function sessionStats(w) {
  const kg = sessionKg(w), prev = prevSameRoutine(w), pkg = prev ? sessionKg(prev) : 0;
  return { kg, thing: kg ? volThing(kg, w.id) : null, diff: pkg ? kg - pkg : null };
}
const diffTxt = d => (d > 0 ? `▲ +${kgTxt(d)} kg` : d < 0 ? `▼ −${kgTxt(-d)} kg` : '= igual');
function sessionHero(w) {
  const { kg, thing, diff } = sessionStats(w);
  const tiles = [w.durationSec && ['Duración', fmtDuration(w.durationSec), ''], diff != null && ['vs la vez pasada', diffTxt(diff), diff > 0 ? 'up' : diff < 0 ? 'down' : '']].filter(Boolean);
  return `<section class="card sum-hero">
      ${justFinished === w.id ? '<span class="saved">¡Entrenamiento guardado!</span>' : ''}
      <div class="sum-kg">${kgTxt(kg)}<small>kg</small></div>
      <div class="muted small">levantaste${justFinished === w.id ? ' hoy' : ''}</div>
      ${thing ? `<div class="sum-fun"><span class="sum-emo">${thing.emo.repeat(Math.min(thing.n, 5))}</span><span>Como levantar <b>${thing.n} ${thing.many}</b></span><small class="muted">${thing.art} pesa unos ${kgTxt(thing.kg)} kg</small></div>` : ''}
      ${tiles.length ? `<div class="sum-stats">${tiles.map(([l, v, c]) => `<div><span>${l}</span><strong class="${c}">${v}</strong></div>`).join('')}</div>` : ''}
    </section>`;
}

// Imagen para la historia de Instagram (1080×1920), dibujada en el teléfono
async function storyBlob(w) {
  const W = 1080, H = 1920, c = document.createElement('canvas'); c.width = W; c.height = H;
  const x = c.getContext('2d'), F = (wt, px) => `${wt} ${px}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
  x.fillStyle = '#0c0e12'; x.fillRect(0, 0, W, H);
  for (const [cx, cy, r, a] of [[W, 0, 900, 0.3], [0, H, 800, 0.16]]) {
    const g = x.createRadialGradient(cx, cy, 0, cx, cy, r); g.addColorStop(0, `rgba(76,173,52,${a})`); g.addColorStop(1, 'rgba(76,173,52,0)'); x.fillStyle = g; x.fillRect(0, 0, W, H);
  }
  const fit = (t, max) => { if (x.measureText(t).width <= max) return t; while (t && x.measureText(t + '…').width > max) t = t.slice(0, -1); return t + '…'; };
  const rr = (X, Y, w2, h2, r) => { x.beginPath(); x.roundRect(X, Y, w2, h2, r); };
  const logo = await new Promise(res => { const im = new Image(); im.onload = () => res(im); im.onerror = () => res(null); im.src = 'icons/logo-full.png'; });
  if (logo) x.drawImage(logo, 90, 140, (logo.width / logo.height) * 80, 80);
  x.textBaseline = 'alphabetic';
  x.font = F(600, 34); x.fillStyle = '#b4bccb'; x.textAlign = 'right'; x.fillText(fmtDate(w.date), 990, 195); x.textAlign = 'left';
  x.font = F(900, 70); x.fillStyle = '#f2f4f8'; x.fillText(fit(w.routineName || 'Entrenamiento', 900), 90, 370);
  const { kg, thing, diff } = sessionStats(w);
  let y = 610;
  x.font = F(900, 210); const big = kgTxt(kg); x.fillText(big, 86, y); const bigW = x.measureText(big).width;
  x.font = F(800, 80); x.fillStyle = '#8b93a7'; x.fillText('kg', 86 + bigW + 18, y);
  y += 80;
  if (thing) {
    rr(90, y, 900, 260, 36); x.fillStyle = '#181b22'; x.fill(); x.lineWidth = 3; x.strokeStyle = '#2c3140'; x.stroke();
    x.font = F(400, 90); x.fillStyle = '#f2f4f8'; x.fillText(thing.emo.repeat(Math.min(thing.n, 5)), 134, y + 125);
    x.font = F(800, 48); const a = 'Como levantar '; x.fillText(a, 134, y + 215);
    x.fillStyle = '#5ccb3c'; x.fillText(`${thing.n} ${thing.many}`, 134 + x.measureText(a).width, y + 215);
    y += 300;
  }
  const tiles = [w.durationSec && ['Duración', fmtDuration(w.durationSec), '#f2f4f8'], diff != null && ['vs la vez pasada', diffTxt(diff), diff > 0 ? '#5ccb3c' : diff < 0 ? '#ff8a6a' : '#f2f4f8']].filter(Boolean);
  if (tiles.length) {
    const tw = (900 - 24 * (tiles.length - 1)) / tiles.length;
    tiles.forEach(([l, v, col], i) => {
      const X = 90 + i * (tw + 24); rr(X, y + 20, tw, 170, 28); x.lineWidth = 3; x.strokeStyle = '#2c3140'; x.stroke();
      x.font = F(500, 30); x.fillStyle = '#8b93a7'; x.fillText(l, X + 28, y + 75);
      x.font = F(900, 52); x.fillStyle = col; x.fillText(fit(v, tw - 56), X + 28, y + 150);
    });
    y += 250;
  }
  const groups = prGroups(w).slice(0, 3);
  if (groups.length && y < 1500) {
    const all = prGroups(w).length;
    x.font = F(800, 44); x.fillStyle = '#f5b335'; x.fillText(`🔥 ${all === 1 ? 'Récord en 1 ejercicio' : `Récords en ${all} ejercicios`}`, 90, y + 50);
    y += 80;
    for (const o of groups) {
      if (y > 1640) break;
      x.fillStyle = '#2c3140'; x.fillRect(90, y, 900, 2);
      x.font = F(700, 38); x.fillStyle = '#5ccb3c'; x.textAlign = 'right'; const r = prRight(o, false); x.fillText(r, 990, y + 70);
      const rw = x.measureText(r).width; x.textAlign = 'left';
      x.font = F(500, 38); x.fillStyle = '#f2f4f8'; x.fillText(fit(o.name, 900 - rw - 30), 90, y + 54);
      x.font = F(500, 30); x.fillStyle = '#8b93a7'; x.fillText(serieTxt(o.sns), 90, y + 94);
      y += 116;
    }
  }
  x.font = F(500, 34); x.fillStyle = '#8b93a7'; x.textAlign = 'center'; x.fillText(`Anotado en Desdel · @${IG_USER}`, W / 2, 1790);
  return new Promise(res => c.toBlob(res, 'image/png'));
}
async function shareStory(id) {
  const w = db.workouts.find(x => x.id === id);
  if (!w) return;
  const blob = await storyBlob(w);
  const file = new File([blob], `desdel-${dayKeyOf(w.date)}.png`, { type: 'image/png' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) { navigator.share({ files: [file] }).catch(() => {}); return; }
  downloadFile(file.name, blob);
  showNote('Imagen descargada: súbela a tu historia.');
}

function newPRs(w) {
  const firstE1rm = (ex, date) => {
    const s = ex.sets.find(x => x.w != null);
    return s ? toKg(e1rmEx(ex, s, date), ex.unit) : 0;
  };
  const prs = [], idx = db.workouts.indexOf(w);
  if (w.deload || w.comeback) return prs;
  for (const ex of w.exercises) {
    const cur = firstE1rm(ex, w.date);
    if (!cur) continue;
    let prev = 0;
    // Solo contra los entrenos anteriores (al mirar uno antiguo, los de después no cuentan)
    for (const o of db.workouts.slice(0, idx < 0 ? db.workouts.length : idx)) {
      if (o.deload) continue;
      const oe = o.exercises.find(e => e.exerciseId === ex.exerciseId);
      if (oe && unitKind(oe.unit) === unitKind(ex.unit)) prev = Math.max(prev, firstE1rm(oe, o.date));
    }
    if (prev > 0 && cur > prev + 0.01) {
      const s = ex.sets.find(x => x.w != null);
      const bw = isBwEx(ex);
      const est = showsE1rm(ex) ? ` → ${bw ? 'lastre máx.' : '1RM'} ≈ ${bw ? '+' : ''}${fmtNum(round1(e1rmEx(ex, s, w.date)))} ${ex.unit}` : '';
      const rm = showsE1rm(ex) ? { v: round1(e1rmEx(ex, s, w.date)), d: round1((cur - prev) / (ex.unit === 'lb' ? 0.45359237 : 1)), unit: ex.unit, bw } : null;
      prs.push({ id: ex.exerciseId, name: ex.name, rm, sn: ex.sets.indexOf(s) + 1, set: `${fmtNum(s.w)} ${ex.unit} × ${repsText(s)}`,
        text: `${ex.name}: ${fmtNum(s.w)} ${ex.unit} × ${isSideSet(s) ? repsText(s) : fmtNum(s.r || 1)}${s.rir != null ? ` · RIR ${fmtNum(s.rir)}` : ''}${bw ? ' + peso corporal' : ''}${est}` });
    }
    const best = bestSets(ex.exerciseId, idx < 0 ? db.workouts.length : idx, ex.unit, ex.extra ? null : w.routineId, gymOf(w), ex.machine || '');
    const first = ex.sets.findIndex(x => x.w != null);
    ex.sets.forEach((x, j) => {
      if (j <= first || x.w == null || !best[j]) return;
      const c = { w: x.w, r: x.r, ...(isSideSet(x) ? { r2: x.r2 } : {}), rir: x.rir, unit: ex.unit, bw: bwFor(ex, w.date) };
      if (cmpSet(c, best[j]) > 0) {
        prs.push({ id: ex.exerciseId, name: ex.name, sn: j + 1, set: `${fmtNum(x.w)} ${ex.unit} × ${repsText(x)}`, text: `${ex.name} · serie ${j + 1}: ${setText(x, ex.unit)}` });
      }
    });
  }
  return prs;
}

function announcePRs(w) {
  const featured = featuredExerciseIds();
  const prs = newPRs(w).filter(pr => featured.includes(pr.id));   // solo de tus récords destacados
  if (!prs.length || !autoPR() || !chats.length) return;
  const text = prs.map(p => p.text).join('\n');
  const preview = `🔥 Nuevo PR: ${prs[0].name}${prs.length > 1 ? ` y ${prs.length - 1} más` : ''}`;
  for (const c of chats) sendMsg(c.id, { type: 'pr', text }, preview);
  prsSent = { id: w.id, n: prs.length };
}

// Mantener apretado un mensaje tuyo (como en WhatsApp) muestra Editar / Eliminar
let pressTimer = null, pressStart = null, longPressed = false;
$app.addEventListener('pointerdown', e => {
  const msg = e.target.closest('.msg.mine');
  if (!msg || e.target.closest('a, button')) return;
  pressStart = { x: e.clientX, y: e.clientY };
  clearTimeout(pressTimer);
  pressTimer = setTimeout(() => {
    pressTimer = null;
    longPressed = true;
    selectedMsg = msg.dataset.id;
    if (navigator.vibrate) navigator.vibrate(15);
    paintMessages();
  }, 450);
});
const cancelPress = () => { clearTimeout(pressTimer); pressTimer = null; };
$app.addEventListener('pointerup', cancelPress);
$app.addEventListener('pointercancel', cancelPress);
$app.addEventListener('pointermove', e => {
  if (pressTimer && pressStart && Math.hypot(e.clientX - pressStart.x, e.clientY - pressStart.y) > 10) cancelPress();   // está haciendo scroll
});
// Sin el menú del navegador al mantener apretado
$app.addEventListener('contextmenu', e => { if (e.target.closest('.msg.mine')) e.preventDefault(); });

// ---------- Foto de perfil ----------
// Se achica a 256×256 (JPEG, ~20 KB) y se guarda en users/{uid}/data/photo (tus teléfonos) y en tu perfil (tus gymbros).
// Si pones foto, la ven tus gymbros; si no, se ve tu inicial.
const photoKey = () => `desdel-foto-${user.uid}`;
let myPhoto = null;
const safePhoto = url => (typeof url === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(url) ? url : null);
function avatarHtml(name, photo, cls = '') {
  const url = safePhoto(photo);
  return url
    ? `<img class="avatar ${cls}" src="${url}" alt="">`
    : `<span class="avatar ${cls}" aria-hidden="true">${esc((name || '').trim().charAt(0).toUpperCase() || '?')}</span>`;
}
const gymbroPhoto = c => ((profiles.get(otherUid(c)) || {}).data || {}).stats?.photo || null;

// Al entrar: la foto guardada en este teléfono, o la de la nube
async function loadMyPhoto(uid) {
  myPhoto = localStorage.getItem(`desdel-foto-${uid}`);
  if (myPhoto) return;
  try {
    const url = safePhoto(await cloud.getPhoto(uid));
    if (url && user && user.uid === uid) { myPhoto = url; localStorage.setItem(photoKey(), url); refresh(); }
  } catch (e) { /* sin internet: se intenta la próxima vez */ }
}

async function setMyPhoto(url) {
  const prev = myPhoto;
  myPhoto = url;
  if (url) localStorage.setItem(photoKey(), url); else localStorage.removeItem(photoKey());
  render();
  try {
    await withTimeout(url ? cloud.putPhoto(user.uid, url) : cloud.deletePhoto(user.uid));
    scheduleProfile();   // tus gymbros la ven en tu perfil
  } catch (e) {
    myPhoto = prev;
    if (prev) localStorage.setItem(photoKey(), prev); else localStorage.removeItem(photoKey());
    render();
    notice('No se pudo guardar la foto. Revisa tu internet e intenta de nuevo.');
  }
}

// Ajustar la foto antes de usarla: arrastrar para moverla y barra de zoom.
// Un recorte es { img, src, bw, bh (tamaño del cuadro en pantalla), base, zoom, ox, oy, drag }
const CROP_BOX = 240;
let photoEdit = null;   // recorte de la foto de perfil (se guarda el cuadrado del círculo)
let photoView = false;  // foto de perfil abierta en grande
let photoMenu = false;  // opciones de tu foto de perfil (ver, cambiar, quitar)
function newCrop(img, src, bw, bh) {
  const base = Math.max(bw / img.width, bh / img.height);   // la foto cubre todo el cuadro
  return { img, src, bw, bh, base, zoom: 1, ox: (bw - img.width * base) / 2, oy: (bh - img.height * base) / 2 };
}
const activeCrop = () => photoEdit || (progNew && progNew.crop) || null;
function openPhotoEditor(file) {
  const src = URL.createObjectURL(file), img = new Image();
  img.onload = () => {
    photoEdit = newCrop(img, src, CROP_BOX, CROP_BOX);
    render();
  };
  img.onerror = () => { URL.revokeObjectURL(src); notice('No se pudo usar esa imagen. Prueba con otra.'); };
  img.src = src;
}
const cropScale = e => e.base * e.zoom;
function clampCrop(e) {
  const w = e.img.width * cropScale(e), h = e.img.height * cropScale(e);
  e.ox = Math.min(0, Math.max(e.bw - w, e.ox));
  e.oy = Math.min(0, Math.max(e.bh - h, e.oy));
}
// Mueve la foto en pantalla sin redibujar todo
function paintCrop(e) {
  const el = $app.querySelector('.crop-img');
  if (!el) return;
  el.style.width = `${e.img.width * cropScale(e)}px`;
  el.style.height = `${e.img.height * cropScale(e)}px`;
  el.style.transform = `translate(${e.ox}px, ${e.oy}px)`;
}
function setCropZoom(e, z) {
  const old = cropScale(e), mx = e.bw / 2, my = e.bh / 2;
  const cx = (mx - e.ox) / old, cy = (my - e.oy) / old;   // el centro del cuadro se mantiene
  e.zoom = z;
  e.ox = mx - cx * cropScale(e);
  e.oy = my - cy * cropScale(e);
  clampCrop(e);
  paintCrop(e);
}
// Cuadro para mover y hacer zoom (ring: círculo de la foto de perfil)
const cropBoxHtml = (e, ring) => `<div class="crop-box" style="width:${e.bw}px;height:${e.bh}px">
        <img class="crop-img" src="${e.src}" alt="" draggable="false"
          style="width:${e.img.width * cropScale(e)}px;height:${e.img.height * cropScale(e)}px;transform:translate(${e.ox}px, ${e.oy}px)">
        <span class="${ring ? 'crop-ring' : 'crop-frame'}" aria-hidden="true"></span>
      </div>
      <label class="crop-zoom"><span class="muted small">Zoom</span>
        <input type="range" min="1" max="3" step="0.01" value="${e.zoom}" data-bind="crop-zoom" aria-label="Zoom"></label>
      <span class="muted small" style="text-align:center">Arrastra la foto para moverla</span>`;
// Recorta lo que se ve en el cuadro, a `w`×`h` px (JPEG)
function cropToCanvas(e, w, h, q) {
  const sc = cropScale(e), canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  canvas.getContext('2d').drawImage(e.img, -e.ox / sc, -e.oy / sc, e.bw / sc, e.bh / sc, 0, 0, w, h);
  return canvas.toDataURL('image/jpeg', q);
}
function closePhotoEditor() {
  if (photoEdit) URL.revokeObjectURL(photoEdit.src);
  photoEdit = null;
  render();
}
function photoEditorHtml() {
  if (!photoEdit) return '';
  const e = photoEdit;
  return `<div class="modal-wrap">
    <div class="modal-back" data-action="crop-cancel"></div>
    <section class="modal card crop-modal" role="dialog" aria-modal="true" aria-label="Ajustar foto">
      <h2>Ajusta tu foto</h2>
      ${cropBoxHtml(e, true)}
      <div class="ex-actions">
        <button class="btn ghost" data-action="crop-cancel">Cancelar</button>
        <button class="btn primary" data-action="crop-use">Usar foto</button>
      </div>
    </section>
  </div>`;
}
const cropToDataUrl = () => cropToCanvas(photoEdit, 512, 512, 0.8);   // nítida también al verla en grande (~50 KB)
// Arrastrar la foto (mouse o dedo)
$app.addEventListener('pointerdown', e => {
  const box = e.target.closest('.crop-box'), c = activeCrop();
  if (!box || !c) return;
  e.preventDefault();
  c.drag = { x: e.clientX, y: e.clientY, ox: c.ox, oy: c.oy };
  box.setPointerCapture(e.pointerId);
});
$app.addEventListener('pointermove', e => {
  const c = activeCrop();
  if (!c || !c.drag) return;
  c.ox = c.drag.ox + (e.clientX - c.drag.x);
  c.oy = c.drag.oy + (e.clientY - c.drag.y);
  clampCrop(c);
  paintCrop(c);
});
const endCropDrag = () => { const c = activeCrop(); if (c) c.drag = null; };
$app.addEventListener('pointerup', endCropDrag);
$app.addEventListener('pointercancel', endCropDrag);

// ---------- Mi plan (calendario de entrenos) ----------
// db.plan = { weeks: 1 a 4, start: 'AAAA-MM-DD' (lunes de la semana 1), days: [{ r: [id de rutina o null ×7] } × weeks] }
// Se repite cada `weeks` semanas: la app sabe qué semana del ciclo es y qué rutina toca cada día.
const DAY_NAMES = ['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo'];
const mondayOf = date => { const d = new Date(date); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d; };
function planWeekIndex(plan, date) {
  const diff = Math.round((mondayOf(date) - mondayOf(`${plan.start}T12:00:00`)) / (7 * 86400000));
  return ((diff % plan.weeks) + plan.weeks) % plan.weeks;
}
// Rutina que toca ese día: la rutina, null si es descanso, undefined si no tienes plan
// Cuando cambias tu plan, el anterior queda guardado: los días pasados se comparan con el plan que tenías ese día
let planSeen = null;   // tu plan la última vez que se guardó (JSON)
function recordPlan() {
  const j = stable(db.plan || null);
  if (planSeen == null || j === planSeen) { planSeen = j; return; }
  const t = todayKey(), log = db.planLog || (db.planLog = []), last = log[log.length - 1];
  if (!last || last.until !== t) log.push({ until: t, plan: JSON.parse(planSeen) });   // varios cambios el mismo día: vale el de antes
  if (log.length > 60) log.splice(0, log.length - 60);
  planSeen = j;
}
function planOn(dateKey) {
  if (dateKey < todayKey()) for (const e of db.planLog || []) if (dateKey < e.until) return e.plan;
  return db.plan;
}
function plannedRoutine(dateKey) {
  const p = planOn(dateKey);
  if (!p) return undefined;
  const d = new Date(`${dateKey}T12:00:00`);
  const id = ((p.days[planWeekIndex(p, d)] || {}).r || [])[(d.getDay() + 6) % 7];
  return db.routines.find(r => r.id === id) || null;
}
const trainedOn = (dateKey, routineId) => db.workouts.some(w => dayKeyOf(w.date) === dateKey && (!routineId || w.routineId === routineId));

// Días del plan en que toca una rutina: ["lunes y jueves"] o ["semana 1: lunes", "semana 2: jueves"]
// Rutinas que ya no están pero tienen entrenos guardados: se pueden recuperar con sus ejercicios (y su historial)
let restoreOpen = false;
function deletedRoutines() {
  const have = new Set(db.routines.map(r => r.id)), map = new Map();
  for (const w of db.workouts) {
    if (!w.routineId || have.has(w.routineId)) continue;
    const x = map.get(w.routineId) || { id: w.routineId, count: 0 };
    x.count++; x.name = w.routineName || 'Rutina'; x.date = w.date;
    map.set(w.routineId, x);
  }
  return [...map.values()].sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
}
// La arma con los ejercicios de sus últimos entrenos (en el orden de la última vez), con el mismo id: se conecta con su
// historial. Las series = las que hiciste la última vez; repeticiones y descanso no se guardan en los entrenos
function restoreRoutine(rid) {
  const ws = db.workouts.filter(w => w.routineId === rid).slice(-4).reverse();
  if (!ws.length) return null;
  const seen = new Map();
  for (const w of ws) for (const e of w.exercises) if (!seen.has(e.exerciseId)) seen.set(e.exerciseId, e);
  let name = ws[0].routineName || 'Rutina';
  for (let n = 2; db.routines.some(r => sameName(r.name, name)); n++) name = `${ws[0].routineName} ${n}`;
  const r = { id: rid, name, exercises: [...seen.values()].map(e => ({ id: e.exerciseId, name: e.name, unit: e.unit, rest: 0, goalSets: e.sets.length,
    ...(e.rir ? { rir: true } : {}), ...(e.bw ? { bw: true } : {}), ...(e.guide ? { guide: e.guide } : {}) })) };
  db.routines.push(r);
  // Vuelve a los días donde estaba en tu programa (lo dice el historial de tu plan), si esos días siguen libres
  const old = (db.planLog || []).slice().reverse().find(x => x.plan && x.plan.days.some(wk => wk.r.includes(rid)));
  if (old && db.plan && old.plan.prog === db.plan.prog) {
    const prog = db.programs.find(p => p.id === db.plan.prog);
    old.plan.days.forEach((wk, w) => wk.r.forEach((id, d) => {
      if (id !== rid) return;
      if (db.plan.days[w] && !db.plan.days[w].r[d]) db.plan.days[w].r[d] = rid;
      if (prog && prog.days[w] && !prog.days[w].r[d]) prog.days[w].r[d] = rid;
    }));
  }
  return r;
}

function planUses(routineId) {
  const p = db.plan;
  if (!p) return [];
  const join = list => (list.length > 1 ? `${list.slice(0, -1).join(', ')} y ${list[list.length - 1]}` : list[0]);
  return p.days.slice(0, p.weeks).map((wk, w) => {
    const days = DAY_NAMES.filter((_, d) => wk.r[d] === routineId).map(n => n.toLowerCase());
    return days.length ? `${p.weeks > 1 ? `semana ${w + 1}: ` : ''}${join(days)}` : null;
  }).filter(Boolean);
}


// ---------- Perfil de gymbro ----------
// Cada uno publica un resumen (récords, estadísticas, últimos entrenamientos) en profiles/{uid}; solo sus gymbros lo pueden leer.
const shareProfileKey = () => `desdel-perfil-${user.uid}`;
const shareProfile = () => localStorage.getItem(shareProfileKey()) !== '0';
const profilePubKey = () => `desdel-perfil-pub-${user.uid}`;
const profiles = new Map();   // uid → { data, error, loading, at }
let profileTimer = null;

// ---------- Semana de descarga ----------
// Después de 6 semanas seguidas entrenando se sugiere una semana suave: mismas rutinas, la mitad de las series y 10% menos
// de peso. No cambia tus rutinas y se termina sola el lunes. db.body.deload = lunes de la última semana de descarga;
// db.body.deloadAsk = no volver a preguntar antes de ese día
const DELOAD_WEEKS = 6;
const thisMonday = () => dayKeyOf(mondayOf(new Date()));
const deloadOn = () => db.body.deload === thisMonday();
function weeksInARow() {   // semanas seguidas entrenando desde la última descarga (esta semana cuenta si ya entrenaste)
  const weeks = new Set(db.workouts.filter(w => !w.deload).map(w => dayKeyOf(mondayOf(w.date))));
  const d = mondayOf(new Date()), last = db.body.deload || '';
  if (!weeks.has(dayKeyOf(d))) d.setDate(d.getDate() - 7);
  let n = 0;
  while (weeks.has(dayKeyOf(d)) && dayKeyOf(d) > last) { n++; d.setDate(d.getDate() - 7); }
  return n;
}
const deloadDue = () => !deloadOn() && weeksInARow() >= DELOAD_WEEKS && (db.body.deloadAsk || '') <= todayKey();
function deloadCard() {
  const who = viewing ? esc(viewing.name) : '';
  if (deloadOn()) {
    return `<section class="card deload-card on"><div class="grow"><strong>Semana de descarga</strong>
      <span class="muted small">${viewing ? `${who} entrena` : 'Entrenas'} con la mitad de las series y 10% menos de peso. El lunes ${viewing ? 'vuelve' : 'vuelves'} a lo normal.</span></div>
      <button class="btn small-btn" data-action="deload-off">${viewing ? 'Quitar' : 'Terminarla'}</button></section>`;
  }
  const n = weeksInARow();
  if (viewing) {
    return `<section class="card deload-card"><div class="grow"><strong>Semana de descarga</strong>
      <span class="muted small">${n >= 2 ? `Lleva ${n} semanas seguidas entrenando. ` : ''}Solo esta semana: la mitad de las series y 10% menos de peso.</span></div>
      <button class="btn small-btn" data-action="deload-on">Activar</button></section>`;
  }
  if (!deloadDue()) return '';
  return `<section class="card deload-card stack">
      <strong>Llevas ${n} semanas seguidas. ¿Hacemos una semana de descarga?</strong>
      <span class="muted small">Esta semana entrenas con la mitad de las series y 10% menos de peso para recuperarte y volver con más fuerza. Tu rutina no cambia y el lunes vuelves a lo normal.</span>
      <div class="deload-btns"><button class="btn primary" data-action="deload-on">Sí, activar</button><button class="btn" data-action="deload-no">Ahora no</button></div>
    </section>`;
}
// El entreno de la semana de descarga: la mitad de las series (redondeando hacia arriba) y los pesos de la vez pasada con 10% menos
function deloadDraft(d) {
  d.deload = true;
  const cut = (v, unit) => {
    const n = num(v);
    if (n == null || n <= 0) return v;
    if (unit === 'placas') return toField(Math.max(1, Math.floor(n * 0.9)));
    const step = unit === 'lb' ? (n >= 40 ? 5 : 1) : n >= 20 ? 2.5 : 0.5;
    return toField(Math.round((n * 0.9) / step) * step);
  };
  for (const ex of d.exercises) {
    const keep = Math.max(1, Math.ceil(ex.sets.length / 2));
    ex.sets = ex.sets.slice(0, keep);
    if (ex.goalSets) ex.goalSets = keep;
    for (const st of ex.sets) {
      if (st.pw !== undefined) st.pw = cut(st.pw, ex.unit);
      for (const x of st.drops || []) if (x.pw !== undefined) x.pw = cut(x.pw, ex.unit);
    }
  }
}
function setDeload(on) {
  if (on) { db.body.deload = thisMonday(); delete db.body.deloadAsk; }
  else {   // terminarla: no se vuelve a sugerir en 2 semanas
    delete db.body.deload;
    db.body.deloadAsk = dayKeyOf(new Date(Date.now() + 14 * 864e5));
  }
  save(); render();
  if (on && !viewing) showNote('Semana de descarga activada. Tus próximos entrenos de esta semana vienen más suaves.');
}

// Lunes de la semana (para la racha de semanas seguidas entrenando)
function weekStart(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

function myProfile() {
  const ws = db.workouts, now = new Date();
  const month = ws.filter(w => { const d = new Date(w.date); return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear(); }).length;
  const weeks = new Set(ws.map(w => weekStart(Date.parse(w.date))));
  let wk = weekStart(Date.now()), streak = 0;
  if (!weeks.has(wk)) wk = weekStart(wk - 3 * 86400000);   // si esta semana aún no entrena, la racha sigue viva
  while (weeks.has(wk)) { streak++; wk = weekStart(wk - 3 * 86400000); }
  // Récord de cada ejercicio: el mejor 1RM estimado de la 1ª serie (igual que el gráfico de Progreso)
  const best = new Map();
  for (const w of ws) {
    for (const ex of w.exercises) {
      const st = ex.sets.find(x => x.w != null);
      if (!st) continue;
      const e = e1rmEx(ex, st, w.date), kg = toKg(e, ex.unit), cur = best.get(ex.exerciseId), bw = isBwEx(ex);
      if (!cur || kg > cur.kg || unitKind(cur.unit) !== unitKind(ex.unit)) best.set(ex.exerciseId, { kg, name: ex.name, v: round1(e), unit: ex.unit, ...(bw ? { bw: true } : {}), set: `${fmtNum(st.w)} ${ex.unit} × ${fmtNum(st.r || 1)}${st.rir != null ? ` · RIR ${fmtNum(st.rir)}` : ''}${bw ? ' + peso corporal' : ''}`, date: w.date });
    }
  }
  // Récords destacados: los que elijas en Privacidad (hasta 8); si no eliges, tus 8 ejercicios más entrenados
  const sessions = exerciseSessions();
  const ids = featuredExerciseIds().filter(id => best.has(id));
  const prs = ids.map(id => best.get(id)).sort((a, b) => b.kg - a.kg).map(({ kg, ...pr }) => pr);
  const recent = ws.slice(-5).reverse().map(w => ({ routine: w.routineName || 'Entrenamiento', date: w.date, min: w.durationSec ? Math.round(w.durationSec / 60) : 0 }));
  const stats = { month, total: ws.length, streak };
  // Sobre mí (cada dato con su interruptor en Mi perfil → Privacidad)
  const b = db.body, lastBw = db.bodyweight[db.bodyweight.length - 1];
  if (showInProfile('age') && b.birthYear) stats.age = now.getFullYear() - b.birthYear;
  if (showInProfile('height') && b.heightCm) stats.heightCm = b.heightCm;
  if (showInProfile('weight') && lastBw) stats.weight = lastBw.kg;
  if (showInProfile('bf') && currentBf() != null) stats.bf = currentBf();
  const ff = showInProfile('ffmi') ? ffmiInfo() : null;
  if (ff) { stats.ffmi = ff.value; stats.ffmiLevel = ff.level; }
  if (showInProfile('goal') && (b.paceMonth != null || b.pace != null)) {
    const pm = paceMonth(b);
    stats.goal = pm === 0 ? 'Mantener peso' : `${pm < 0 ? 'Bajando' : 'Subiendo'} ${fmtNum(Math.abs(pm))} kg al mes`;
  }
  if (showInProfile('since') && ws.length) stats.since = ws[0].date;
  if (myPhoto) stats.photo = myPhoto;
  return { name: user.username || '', stats, prs, recent };
}

// Se publica unos segundos después de cada cambio, solo si cambió algo y si tienes gymbros
function scheduleProfile() {
  clearTimeout(profileTimer);
  profileTimer = setTimeout(publishProfile, 4000);
}
async function publishProfile() {
  if (!user || status !== 'ready' || !chats.length || viewing) return;
  // Sin compartir: tus gymbros solo ven tu nombre y tu foto
  const data = shareProfile() ? myProfile() : { name: user.username || '', stats: { hidden: true, ...(myPhoto ? { photo: myPhoto } : {}) }, prs: [], recent: [] };
  const json = stable(data);
  if (localStorage.getItem(profilePubKey()) === json) return;
  try {
    await cloud.putProfile(user.uid, data);
    localStorage.setItem(profilePubKey(), json);
  } catch (e) { /* sin internet: se intenta de nuevo en el próximo cambio */ }
}
function setShareProfile(on) {
  localStorage.setItem(shareProfileKey(), on ? '1' : '0');
  localStorage.removeItem(profilePubKey());
  publishProfile();
}

function loadProfile(uid) {
  const p = profiles.get(uid);
  if (p && (p.loading || Date.now() - p.at < 60000)) return;
  profiles.set(uid, { ...(p || {}), loading: true });
  cloud.getProfile(uid)
    .then(data => profiles.set(uid, { data, at: Date.now() }), () => profiles.set(uid, { error: true, at: Date.now() }))
    .then(() => { if (['perfil', 'social', 'chat', 'alumnos'].includes(routeParts()[0])) refresh(); });
}

// Datos del perfil que puedes ocultar (todos se muestran si no los apagas)
const PROFILE_FIELDS = [
  ['age', 'Edad'], ['height', 'Estatura'], ['weight', 'Peso'], ['bf', '% de grasa'], ['ffmi', 'FFMI'],
  ['goal', 'Objetivo actual (subir, bajar o mantener)'], ['since', 'Entrenando desde'],
];

// Récords destacados: los que elegiste en Privacidad (hasta 8) o, si no elegiste, tus 8 ejercicios más entrenados
const FEATURED_MAX = 8;   // récords destacados (perfil y avisos de PR a tus gymbros)
function featuredExerciseIds() {
  const done = new Set(db.workouts.flatMap(w => w.exercises.map(ex => ex.exerciseId)));
  const picked = (db.body.prPick || []).filter(id => done.has(id));
  return picked.length ? picked : exerciseSessions().slice(0, FEATURED_MAX).map(x => x.id);
}

// Veces que hiciste cada ejercicio, del más entrenado al menos
function exerciseSessions() {
  const count = new Map();
  for (const w of db.workouts) for (const ex of w.exercises) {
    const c = count.get(ex.exerciseId) || { id: ex.exerciseId, n: 0 };
    c.n++; c.name = ex.name;
    count.set(ex.exerciseId, c);
  }
  return [...count.values()].sort((a, b) => b.n - a.n);
}
const showInProfile = k => !(db.body.hide || {})[k];

function profileBody(d, me) {
  const st = d.stats || {};
  const about = [
    st.age != null && ['Edad', `${st.age} años`],
    st.heightCm != null && ['Estatura', `${fmtNum(st.heightCm / 100)} m`],
    st.weight != null && ['Peso hoy', fmtKg(st.weight)],
    st.bf != null && ['% de grasa', `${fmtNum(st.bf)} %`],
    st.ffmi != null && ['FFMI', `${st.ffmi.toFixed(1).replace('.', ',')} <span class="badge on">${FFMI_LEVELS[st.ffmiLevel] || ''}</span>`],
    st.goal && ['Objetivo', esc(st.goal)],
    st.since && ['Entrenando desde', new Date(st.since).toLocaleDateString('es', { month: 'long', year: 'numeric' })],
  ].filter(Boolean);
  const aboutCard = about.length ? `<section class="card about">${about.map(([k, v]) => `<div class="prog-row"><span class="muted">${k}</span><span>${v}</span></div>`).join('')}</section>` : '';
  const stats = `<div class="stats">
      <div class="stat"><span class="muted">Este mes</span><strong>${st.month || 0}</strong><span class="muted">${st.month === 1 ? 'entrenamiento' : 'entrenamientos'}</span></div>
      <div class="stat"><span class="muted">Total</span><strong>${st.total || 0}</strong><span class="muted">${st.total === 1 ? 'entrenamiento' : 'entrenamientos'}</span></div>
      <div class="stat"><span class="muted">Racha</span><strong>${st.streak || 0}</strong><span class="muted">${st.streak === 1 ? 'semana' : 'semanas'}</span></div>
    </div>`;
  const prs = (d.prs || []).map(pr => `<div class="prog-row">
      <span>${esc(pr.name)}</span>
      <span class="pr-val"><strong>${pr.bw ? '+' : ''}${fmtNum(pr.v)} ${esc(pr.unit)}</strong><span class="muted small">${esc(pr.set)}</span></span>
    </div>`).join('');
  const recent = (d.recent || []).map(w => `<div class="prog-row">
      <span>${esc(w.routine)}</span>
      <span class="muted">${dayLabel(Date.parse(w.date))}${w.min ? ` · ${w.min} min` : ''}</span>
    </div>`).join('');
  return `${aboutCard}
    ${stats}
    <h2>Récords destacados · 1RM estimado</h2>
    ${prs ? `<section class="card">${prs}</section>` : `<p class="empty">${me ? 'Todavía no tienes' : 'Todavía no tiene'} récords con peso anotado.</p>`}
    <h2>Últimos entrenamientos</h2>
    ${recent ? `<section class="card">${recent}</section>` : '<p class="empty">Todavía no hay entrenamientos.</p>'}`;
}

// Dietas y rutinas que se han enviado en el chat (las más nuevas primero)
function sharedInChat(c) {
  if (chatMsgs.id !== c.id || !chatMsgs.loaded) return '';
  const items = chatMsgs.list.filter(m => m.type === 'diet' || m.type === 'routine').reverse();
  if (!items.length) return '';
  return `<h2>Compartido en el chat</h2>
    <section class="card">${items.map(m => {
      const mine = m.from === user.uid, diet = m.type === 'diet';
      return `<div class="prog-row">
        <span class="grow">${diet ? '🥗' : '🏋️'} ${esc(diet ? m.diet.name : m.routine.name)}<br><span class="muted small">${mine ? 'Enviada por ti' : `Te la envió ${esc(gymbroName(c))}`} · ${dayLabel(m.at)}</span></span>
        ${mine ? '' : `<button class="btn small-btn" data-action="msg-add" data-id="${esc(m.id)}">Agregar</button>`}
      </div>`;
    }).join('')}</section>`;
}

function viewProfile(arg) {
  const me = arg === 'yo';
  const c = me ? null : chats.find(x => x.id === arg);
  if (!me && !c) {
    if (chatsLoaded) { location.replace('#/social'); return ''; }
    return `${header('Perfil', { back: true })}<p class="empty">Cargando…</p>`;
  }
  let p;
  if (me) p = { data: myProfile() };
  else {
    loadProfile(otherUid(c));
    openMessages(c.id);
    p = profiles.get(otherUid(c)) || { loading: true };
  }
  const name = me ? (user.username || 'Tú') : gymbroName(c);
  const photo = me ? myPhoto : p.data && p.data.stats && p.data.stats.photo;
  // Con foto: tocarla la abre en grande. En tu perfil, "Cambiar foto" (o tocar tu inicial si aún no tienes)
  const bigPhoto = safePhoto(photo)
    ? `<button class="photo-open" data-action="photo-view" aria-label="Ver foto en grande">${avatarHtml(name, photo, 'big')}</button>` : '';
  const head = `<section class="profile-head">
      ${me ? `<button class="photo-open photo-me" data-action="photo-menu" aria-label="${photo ? 'Foto de perfil: ver, cambiar o quitar' : 'Poner foto de perfil'}">
          ${avatarHtml(name, photo, 'big')}${photo ? '' : '<span class="small photo-hint">Poner foto</span>'}</button>`
      : bigPhoto || avatarHtml(name, photo, 'big')}
      <h2>${esc(name)}</h2>
      ${me ? '' : `<span class="muted small">Gymbros desde el ${fmtLongDate(c.createdAt)}</span>`}
    </section>`;
  let body;
  if (!p.data && p.loading) body = '<p class="empty">Cargando…</p>';
  else if (!p.data || (p.data.stats && p.data.stats.hidden)) body = `<p class="empty">${p.error ? 'No se pudo cargar el perfil. Revisa tu internet.' : `${esc(name)} todavía no comparte sus récords ni estadísticas.`}</p>`;
  else body = profileBody(p.data, me);
  if (me && !shareProfile()) body = '<p class="empty">No estás compartiendo tus récords ni estadísticas. Actívalo en Privacidad.</p>';
  return `${header(me ? 'Mi perfil' : 'Perfil', { back: !me, right: me ? `<a class="btn small-btn privacy-btn" href="#/privacidad">Privacidad</a>${GEAR}` : '' })}
    ${head}
    ${me ? '<a class="btn block center" href="#/gymbro" style="margin:0 0 12px">+ Agregar gymbro</a>' : ''}
    ${body}
    ${me ? '' : sharedInChat(c)}
    ${me ? '' : '<button class="btn ghost block danger-text" data-action="gymbro-del" style="margin-top:24px">Eliminar gymbro</button>'}
    ${me ? photoEditorHtml() : ''}
    ${me && photoMenu ? `<div class="modal-wrap">
      <div class="modal-back" data-action="photo-menu-close"></div>
      <section class="modal card photo-menu" role="dialog" aria-modal="true" aria-label="Foto de perfil">
        ${safePhoto(photo) ? '<button class="btn block" data-action="photo-view">Ver foto</button>' : ''}
        <label class="btn block center photo-menu-pick">${photo ? 'Cambiar foto' : 'Poner foto'}<input type="file" accept="image/*" data-bind="photo" hidden></label>
        ${photo ? '<button class="btn block danger-text" data-action="photo-del">Quitar foto</button>' : ''}
        <button class="btn ghost block" data-action="photo-menu-close">Cancelar</button>
      </section>
    </div>` : ''}
    ${photoView && safePhoto(photo) ? `<div class="modal-wrap photo-viewer" data-action="photo-close" role="dialog" aria-label="Foto de ${esc(name)}">
      <img src="${safePhoto(photo)}" alt="Foto de ${esc(name)}">
    </div>` : ''}`;
}

// ---------- Progreso ----------
const RANGES = [['semana', 'Semana', 7], ['mes', 'Mes', 30], ['3m', '3 meses', 91], ['6m', '6 meses', 182]];      // peso corporal
const EX_RANGES = [['mes', 'Mes', 30], ['3m', '3 meses', 91], ['6m', '6 meses', 182], ['1a', '1 año', 365]];   // ejercicios
let progressRange = '3m';   // período del gráfico de ejercicios
let progressGym = { ex: null, g: '' };
let progressMach = { ex: null, m: '' };   // máquina elegida en el gráfico ('' = la principal)   // gimnasio elegido en el gráfico de una máquina
let progressRid = { ex: null, r: '' };   // rutina elegida en el gráfico de un ejercicio ('' = todas; 'libre' = sin rutina)
const ridKey = w => w.routineId || 'libre';
let bwRange = '3m';         // período del gráfico de peso corporal
let chart = null;   // puntos del gráfico en pantalla (para el tooltip)

// Placas no se pueden pasar a kg: se dejan tal cual
const convertWeight = (w, from, to) => (from === to || from === 'placas' || to === 'placas' ? w : from === 'lb' ? w * 0.45359237 : w / 0.45359237);
const round1 = n => Math.round(n * 10) / 10;

// Récord estimado (1RM) con Epley + RIR: peso × (1 + (reps + RIR) / 30). Las reps en reserva cuentan como reps que
// podrías haber hecho; sin RIR anotado se toma como al fallo (RIR 0). Con 1 rep al fallo es el mismo peso.
// 1RM estimado: Brzycki hasta 10 repeticiones (más exacta con pocas) y Epley desde 11; el RIR suma las que te quedaban
const est1rm = (w, r, rir = 0) => { const n = (r || 1) + (rir || 0); return n <= 1 ? w : n <= 10 ? (w * 36) / (37 - n) : w * (1 + n / 30); };
const rmPct = n => (n <= 1 ? 1 : n <= 10 ? (37 - n) / 36 : 1 / (1 + n / 30));   // parte del 1RM que podrías mover n veces
const e1rmOf = s => est1rm(s.w, repsMin(s) || 1, s.rir);
// ---------- Nivel de fuerza: estándares de Strength Level (usados con su permiso) ----------
// Las tablas están en niveles.js (se cargan al abrir el Progreso de un ejercicio). Aquí: qué guía usa cuál
const STR_NAMES = ['Principiante', 'Novato', 'Intermedio', 'Avanzado', 'Élite'];
const STR_SHORT = ['Princ.', 'Novato', 'Interm.', 'Avanz.', 'Élite'];
const STR_GUIDES = {"press-banca":"bench-press", "press-inclinado-barra":"incline-bench-press", "press-inclinado-mancuernas":"incline-dumbbell-bench-press", "press-mancuernas":"dumbbell-bench-press", "aperturas":"dumbbell-fly", "press-declinado":"decline-bench-press", "press-cerrado":"close-grip-bench-press", "remo-barra":"bent-over-row", "remo-mancuerna":"dumbbell-row", "peso-muerto":"deadlift", "peso-muerto-rumano":"romanian-deadlift", "peso-muerto-sumo":"sumo-deadlift", "peso-muerto-hexagonal":"hex-bar-deadlift", "rack-pull":"rack-pull", "encogimientos":"barbell-shrug", "encogimientos-mancuernas":"dumbbell-shrug", "press-militar":"military-press", "press-militar-sentado":"seated-shoulder-press", "press-hombros-mancuernas":"seated-dumbbell-shoulder-press", "press-hombros-mancuernas-pie":"dumbbell-shoulder-press", "elevaciones-laterales":"dumbbell-lateral-raise", "elevaciones-frontales":"dumbbell-front-raise", "remo-menton":"upright-row", "press-arnold":"arnold-press", "pajaros":"dumbbell-reverse-fly", "curl-barra":"barbell-curl", "curl-mancuernas":"dumbbell-curl", "curl-martillo":"hammer-curl", "curl-predicador":"preacher-curl", "curl-barra-z":"ez-bar-curl", "curl-inclinado":"incline-dumbbell-curl", "curl-concentrado":"dumbbell-concentration-curl", "curl-muneca":"wrist-curl", "press-frances":"lying-tricep-extension", "press-frances-barra-z":"lying-tricep-extension", "triceps-sobre-cabeza":"dumbbell-tricep-extension", "patada-triceps":"dumbbell-tricep-kickback", "jm-press":"jm-press", "sentadilla":"squat", "sentadilla-frontal":"front-squat", "sentadilla-bulgara":"dumbbell-bulgarian-split-squat", "sentadilla-goblet":"goblet-squat", "zancadas":"dumbbell-lunge", "zancadas-barra":"barbell-lunge", "hip-thrust":"hip-thrust", "buenos-dias":"good-morning", "sentadilla-sumo":"sumo-squat", "peso-muerto-deficit":"deficit-deadlift", "peso-muerto-unilateral":"single-leg-romanian-deadlift", "puente-gluteo":"barbell-glute-bridge", "elevaciones-y":"dumbbell-incline-y-raise", "remo-menton-mancuernas":"dumbbell-upright-row", "aperturas-inclinadas":"incline-dumbbell-fly", "pullover-mancuerna":"dumbbell-pullover", "remo-pecho-apoyado":"chest-supported-dumbbell-row", "remo-dos-mancuernas":"bent-over-dumbbell-row", "press-banca-ancho":"wide-grip-bench-press", "curl-arana":"spider-curl", "curl-zottman":"zottman-curl", "curl-invertido":"reverse-barbell-curl", "curl-muneca-mancuernas":"dumbbell-wrist-curl", "curl-predicador-unilateral":"one-arm-dumbbell-preacher-curl", "press-frances-mancuernas":"lying-dumbbell-tricep-extension", "split-squat":"dumbbell-split-squat", "zancada-inversa-barra":"barbell-reverse-lunge", "dominadas":"pull-ups", "dominadas-supinas":"chin-ups", "dominadas-neutras":"neutral-grip-pull-ups", "fondos":"dips", "flexiones":"push-ups", "flexiones-diamante":"diamond-push-ups", "flexiones-cerradas":"close-grip-push-up", "fondos-banco":"bench-dips", "hiperextensiones":"back-extension", "nordico":"nordic-hamstring-curl", "glute-ham-raise":"glute-ham-raise", "remo-invertido":"inverted-row"};
// Cómo se mide cada uno (si no está aquí: 1RM en kg)
const STR_KIND = {"back-extension":"reps", "bench-dips":"reps", "chin-ups":"lastre", "close-grip-push-up":"reps", "diamond-push-ups":"reps", "dips":"lastre", "glute-ham-raise":"reps", "inverted-row":"reps", "neutral-grip-pull-ups":"reps", "nordic-hamstring-curl":"reps", "pull-ups":"lastre", "push-ups":"reps"};
// Solo barra, mancuernas y peso corporal: en máquinas, poleas y multipower el peso cambia de un gimnasio a otro
let strMod = null, strLoading = false;
function strTables(gid) {
  if (!STR_GUIDES[gid]) return null;
  if (!strMod) {
    if (!strLoading) { strLoading = true; import('./niveles.js').then(m => { strMod = m; refresh(); }, () => { strLoading = false; }); }
    return undefined;   // cargando
  }
  return strMod.STR_DATA[STR_GUIDES[gid]];
}
// Valores para x (peso o edad) entre dos filas de la tabla (filas de 5 en 5 desde `start`); fuera de la tabla, la fila más cercana
function strRow(rows, start, x) {
  const p = Math.min(Math.max((x - start) / 5, 0), rows.length - 1), a = Math.floor(p), b = Math.min(a + 1, rows.length - 1), t = p - a;
  return rows[a].map((v, n) => v + (rows[b][n] - v) * t);
}
// Límites de cada nivel para tu peso corporal, ajustados a tu edad (la tabla de edad, comparada con la mejor edad).
// En kg y repeticiones se ajusta en proporción; el lastre (que puede ser negativo) se ajusta sumando la diferencia
function strLimits(T, sex, bw, age, kind = 'kg') {
  const byBw = strRow(T[sex], sex === 'm' ? 40 : 50, bw);
  if (!age) return byBw;
  const ages = T[`${sex}a`], byAge = strRow(ages, 15, age), peak = ages.reduce((m, r) => r.map((v, n) => Math.max(m[n], v)), [-1e9, -1e9, -1e9, -1e9, -1e9]);
  return byBw.map((v, n) => (kind === 'lastre' || !(peak[n] > 0) ? v + (byAge[n] - peak[n]) : v * (byAge[n] / peak[n])));
}
// Tarjeta "Tu nivel". kg: con tu mejor 1RM; lastre: con tu lastre máximo estimado; reps: con tu mejor serie sin peso extra
function strengthCard(gid, { rm = null, unit = 'kg', rows = [], days = 90 } = {}) {
  const key = STR_GUIDES[gid], kind = STR_KIND[key] || 'kg';
  if (!key || unit === 'placas' || (kind !== 'reps' && rm == null)) return '';
  const T = strTables(gid), title = viewing ? `Nivel de ${esc(viewing.name)}` : 'Tu nivel', card = body => `<h2>${title}</h2><section class="card str-card">${body}</section>`;
  const note = text => card(`<p class="muted small" style="margin:0">${text}</p>`);
  if (T === undefined) return note('Cargando…');
  if (!T) return '';
  const sex = db.body.sex, bw = bwOn(new Date().toISOString()), su = viewing ? 'su' : 'tu', Su = viewing ? 'Su' : 'Tu';
  if (!bw || !sex) {
    return note(viewing ? `${esc(viewing.name)} todavía no anota ${!bw ? 'su peso' : 'su sexo'}.`
      : `${!bw ? 'Anota tu peso en Cuerpo' : 'Pon tu sexo en Cuenta → Mis datos'} para ver tu nivel en este ejercicio.`);
  }
  const age = db.body.birthYear ? new Date().getFullYear() - db.body.birthYear : null;
  const lim = strLimits(T, sex === 'm' ? 'm' : 'h', bw, age, kind).map(x => (kind === 'reps' ? Math.max(0, Math.round(x)) : x));   // repeticiones: enteras
  const inUnit = x => (unit === 'lb' ? x / 0.45359237 : x), u = unitShort(unit);
  let val, line, show, missingTxt;
  if (kind === 'reps') {
    const since = Date.now() - days * 864e5;
    let best = 0;
    for (const { w, ex } of rows) if (Date.parse(w.date) >= since) for (const st of ex.sets) if (!(num(st.w) > 0)) best = Math.max(best, repsMin(st) || 0);
    if (!best) return note(`El nivel en este ejercicio se mide en repeticiones sin peso extra. Anota una serie sin peso para ver ${su} nivel.`);
    val = best;
    line = `${Su} mejor serie sin peso extra del período: ${plural(best, 'repetición', 'repeticiones')}.`;
    show = x => `${Math.max(0, Math.round(x))}`;
    missingTxt = x => plural(Math.max(1, Math.ceil(x - best)), 'repetición', 'repeticiones');
  } else if (kind === 'lastre') {
    val = toKg(rm, unit);
    const sign = x => (x > 0 ? `+${fmtNum(x)}` : x < 0 ? `−${fmtNum(-x)}` : '0');
    line = `${Su} lastre máximo estimado es ${sign(round1(rm))} ${u}${rm < 0 ? ' (con asistencia)' : ''}.`;
    show = x => sign(Math.round(inUnit(x)));
    missingTxt = x => `${fmtNum(Math.max(0.5, Math.ceil((inUnit(x) - rm) * 2) / 2))} ${u} de lastre`;
  } else {
    val = toKg(rm, unit);
    line = `${Su} 1RM de ${fmtNum(rm)} ${u} es ${fmtNum(Math.round((val / bw) * 100) / 100)} veces ${su} peso corporal (${fmtNum(bw)} kg).`;
    show = x => fmtNum(Math.round(inUnit(x)));
    missingTxt = x => `${fmtNum(Math.ceil((inUnit(x) - rm) / (unit === 'lb' ? 1 : 0.5)) * (unit === 'lb' ? 1 : 0.5))} ${u}`;
  }
  let k = 0;
  for (let n = 0; n < 5; n++) if (val >= lim[n]) k = n;
  const unitName = kind === 'reps' ? 'repeticiones' : kind === 'lastre' ? `${u} de lastre (negativo = asistencia)` : u;
  return card(`
      <div class="str-top"><span class="str-stars" aria-label="${k + 1} de 5 estrellas">${'★'.repeat(k + 1)}<span>${'★'.repeat(4 - k)}</span></span><strong>${STR_NAMES[k]}</strong></div>
      <p class="muted small" style="margin:0">${line}${k < 4 ? ` Para ${STR_NAMES[k + 1]} ${viewing ? 'le' : 'te'} ${(m => `${/^1 /.test(m) ? 'falta' : 'faltan'} ${m}`)(missingTxt(lim[k + 1]))}.` : ''}</p>
      <div class="str-limits">${lim.map((x, n) => `<div class="${n === k ? 'on' : ''}"><span>${STR_SHORT[n]}</span><strong>${show(x)}</strong></div>`).join('')}</div>
      <p class="muted small" style="margin:0">Para ${sex === 'm' ? 'mujeres' : 'hombres'} de ${fmtNum(bw)} kg${age ? ` y ${age} años` : ''}, en ${unitName}${kind === 'reps' ? '' : `, con ${su} mejor marca del período`}.${age ? '' : ` Pon ${su} año de nacimiento en Cuenta → Mis datos para ajustarlo a ${su} edad.`}
        ${/dumbbell|goblet/.test(key) ? 'Con el peso de una mancuerna.' : ''} Niveles: Strength Level.</p>`);
}

// Tabla de cargas: cuánto podrías mover para cada cantidad de repeticiones
function rmTable(rm, unit) {
  const step = unit === 'kg' ? 0.5 : 1;
  return `<table class="stats-table rm-table"><thead><tr><th>Repeticiones</th><th>Peso</th><th>% del 1RM</th></tr></thead><tbody>${[1, 2, 3, 4, 5, 6, 8, 10, 12, 15]
    .map(n => `<tr><td>${n}</td><td>${fmtNum(Math.round((rm * rmPct(n)) / step) * step)} ${unitShort(unit)}</td><td>${Math.round(rmPct(n) * 100)}%</td></tr>`).join('')}</tbody></table>`;
}

// Ejercicios con peso corporal (dominadas, dips…): lo que anotas es el lastre.
// Se marca en la rutina; vale también para tu historial de ese ejercicio.
const isBwEx = ex => !!ex.bw || db.routines.some(r => r.exercises.some(e => e.id === ex.exerciseId && e.bw));
// Tu peso de ese día (el último anotado hasta esa fecha; si no hay, el primero que anotaste)
function bwOn(dateIso) {
  const key = dayKeyOf(dateIso);
  let found = null;
  for (const e of db.bodyweight) { if (e.date <= key) found = e; else break; }
  return (found || db.bodyweight[0] || {}).kg ?? null;
}
// 1RM estimado de una serie. Con peso corporal: lastre máximo = (tu peso + lastre) × fórmula − tu peso
function e1rmEx(ex, s, dateIso) {
  if (ex.unit !== 'placas' && isBwEx(ex)) {
    let bw = bwOn(dateIso);
    if (bw != null) {
      if (ex.unit === 'lb') bw /= 0.45359237;
      return est1rm(bw + (s.w || 0), repsMin(s) || 1, s.rir) - bw;
    }
  }
  return e1rmOf(s);
}

// Un punto por sesión: el 1RM estimado de la primera serie con peso
function progressPoints(exerciseId, days, rid = '', gym = '', machine = null) {
  const rows = historyFor(exerciseId).reverse().filter(({ w, ex }) => (!rid || ridKey(w) === rid) && (!gym || gymOf(w) === gym) && (machine == null || (ex.machine || '') === machine));   // de la más antigua a la más reciente
  if (!rows.length) return { unit: 'kg', points: [] };
  const unit = rows[rows.length - 1].ex.unit;
  const since = Date.now() - days * 86400000;
  const points = [];
  for (const { w, ex } of rows) {
    const t = Date.parse(w.date);
    if (t < since || unitKind(ex.unit) !== unitKind(unit)) continue;   // placas no se mezclan con kg
    const s = ex.sets.find(x => x.w != null);
    if (!s) continue;
    const set = { w: s.w, r: s.r, rir: s.rir, unit: ex.unit };
    const y = round1(convertWeight(e1rmEx(ex, s, w.date), ex.unit, unit));
    points.push({ t, date: w.date, y, set, rname: w.routineName || 'Sin rutina', tip: `${fmtNum(y)} ${unit} <span class="muted">(${setText(set, set.unit)})</span>` });
  }
  return { unit, points };
}

// Marcas del eje con números redondos (ej. 90, 100, 110)
function niceTicks(lo, hi) {
  if (hi === lo) { lo -= 5; hi += 5; }
  const raw = (hi - lo) / 3;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= raw);
  const ticks = [];
  for (let v = Math.floor(lo / step) * step; v <= Math.ceil(hi / step) * step + step / 2; v += step) ticks.push(Math.round(v * 100) / 100);
  return ticks;
}

// opts.trend: línea de tendencia ({ t, y }); opts.goal: línea de meta; opts.dotsOnly: los registros van como puntos
function chartSvg(points, unit, days, label = 'Peso máximo por sesión', opts = {}) {
  const { trend = null, goal = null, dotsOnly = false, goalPath: gp = null } = opts;
  const W = 340, H = 200, L = 38, R = 14, T = 20, B = 26;
  const t1 = Math.max(Date.now(), ...points.map(p => p.t)), t0 = t1 - days * 86400000;
  const gpFrom = gp ? Math.max(t0, gp.start) : null;
  const ys = [...points.map(p => p.y), ...(trend ? trend.map(p => p.y) : []), ...(gp && gpFrom < t1 ? [gp.at(gpFrom), gp.at(t1)] : goal != null ? [goal] : [])];
  const ticks = niceTicks(Math.min(...ys), Math.max(...ys));
  const y0 = ticks[0], y1 = ticks[ticks.length - 1];
  const x = t => L + ((t - t0) / (t1 - t0)) * (W - L - R);
  const y = v => H - B - ((v - y0) / (y1 - y0)) * (H - T - B);
  const dateLabel = t => new Date(t).toLocaleDateString('es', days <= 7 ? { weekday: 'short', day: 'numeric' } : { day: 'numeric', month: 'short' });
  chart = { points: points.map(p => ({ ...p, x: x(p.t), yPx: y(p.y) })), unit, W, H, T, B };

  const grid = ticks.map(v => `
    <line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/>
    <text x="${L - 6}" y="${y(v) + 4}" text-anchor="end" class="axis">${fmtNum(v)}</text>`).join('');
  const xLabels = [t0, (t0 + t1) / 2, t1].map((t, k) =>
    `<text x="${x(t)}" y="${H - 6}" text-anchor="${['start', 'middle', 'end'][k]}" class="axis">${dateLabel(t)}</text>`).join('');
  const line = !dotsOnly && chart.points.length > 1
    ? `<polyline class="line" points="${chart.points.map(p => `${p.x},${p.yPx}`).join(' ')}"/>` : '';
  const trendLine = trend && trend.length > 1
    ? `<polyline class="line trend" points="${trend.map(p => `${x(p.t)},${y(p.y)}`).join(' ')}"/>` : '';
  const gpTimes = gp && gpFrom < t1 ? [gpFrom, ...(gp.reach > gpFrom && gp.reach < t1 ? [gp.reach] : []), t1] : null;
  const goalLine = gpTimes
    ? `<polyline class="goal-path" points="${gpTimes.map(t => `${x(t)},${y(gp.at(t))}`).join(' ')}"/>
       ${gp.reach < t1 ? `<text x="${x(Math.max(gp.reach, gpFrom))}" y="${y(gp.goal) + (gp.goal > gp.at(gpFrom) ? -6 : 14)}" class="axis">Meta ${fmtNum(gp.goal)}</text>` : ''}`
    : goal != null
    ? `<line class="goal-line" x1="${L}" x2="${W - R}" y1="${y(goal)}" y2="${y(goal)}"/>
       <text x="${L + 4}" y="${y(goal) - 5}" class="axis">Meta ${fmtNum(goal)}</text>` : '';
  // Con muchos puntos solo se dibuja la línea y el último punto (al tocar se marca el elegido);
  // si los registros van como puntos, se ven todos (más chicos cuando son muchos)
  const dense = chart.points.length > 20;
  const dots = chart.points.map((p, k) => {
    const r = dotsOnly ? (dense ? 2.5 : 3.5) : dense && k < chart.points.length - 1 ? 0 : 4;
    return `<circle class="dot ${dotsOnly ? 'raw' : ''}" data-k="${k}" data-r="${r}" cx="${p.x}" cy="${p.yPx}" r="${r}"/>`;
  }).join('');
  const last = chart.points[chart.points.length - 1];
  const lastLabel = `<text x="${Math.min(last.x, W - R)}" y="${last.yPx - 10}" text-anchor="${last.x > W - 50 ? 'end' : 'middle'}" class="value">${fmtNum(last.y)} ${unit}</text>`;

  return `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="${label}">
    ${grid}${xLabels}
    <line class="cross" x1="0" x2="0" y1="${T}" y2="${H - B}" visibility="hidden"/>
    ${goalLine}${line}${dots}${trendLine}${lastLabel}
    <rect class="hit" x="${L}" y="0" width="${W - L - R}" height="${H}"/>
  </svg>`;
}

let progressQuery = '';   // texto del buscador de Progreso
const normText = s => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

function viewProgress() {
  // Ejercicios que tienen historial
  const byId = new Map();
  for (const w of db.workouts) {
    for (const ex of w.exercises) {
      const e = byId.get(ex.exerciseId) || { id: ex.exerciseId, count: 0 };
      e.name = ex.name; e.date = w.date; e.count++;
      byId.set(ex.exerciseId, e);
    }
  }
  if (!byId.size) {
    return `${header('Entreno', {})}${entrenoTabs('progreso')}
      ${rmCalcHtml()}
      <p class="empty">Cuando guardes entrenamientos, aquí verás tu progreso en cada ejercicio.</p>`;
  }

  // Agrupados por rutina (en el orden de tus rutinas); los que no están en ninguna van en "Otros"
  const inRoutine = new Set();
  const groups = db.routines.map(r => {
    const items = r.exercises.filter(ex => byId.has(ex.id)).map(ex => { inRoutine.add(ex.id); return byId.get(ex.id); });
    return { name: r.name || '(sin nombre)', items };
  }).filter(g => g.items.length);
  const others = [...byId.values()].filter(e => !inRoutine.has(e.id)).sort((a, b) => a.name.localeCompare(b.name, 'es'));
  if (others.length) groups.push({ name: 'Otros', items: others });

  // Tendencia: el 1RM estimado de la última sesión contra el de hace ~1 mes (o la primera, si hay menos historial)
  const trend = id => {
    const { unit, points } = progressPoints(id, 3650);
    if (points.length < 2) return '';
    const last = points[points.length - 1], monthAgo = last.t - 25 * 86400000;
    const older = points.filter(q => q.t <= monthAgo), base = older.length ? older[older.length - 1] : points[0];
    const d = round1(last.y - base.y), when = older.length ? 'en 1 mes' : `desde ${fmtDate(base.date)}`;
    if (Math.abs(d) < 0.5) return `<span class="trend eq">= igual ${when}</span>`;
    return `<span class="trend ${d > 0 ? 'up' : 'down'}">${d > 0 ? '▲ +' : '▼ −'}${fmtNum(Math.abs(d))} ${unit} ${when}</span>`;
  };
  const item = e => `
    <a class="card" href="#/progreso/${encodeURIComponent(e.id)}" data-search="${esc(normText(e.name))}">
      <div class="grow">
        <strong>${esc(e.name)}</strong>
        <span class="muted">${trend(e.id) || plural(e.count, 'sesión', 'sesiones')} · última: ${fmtDate(e.date)}</span>
      </div>
      <span class="chev">›</span>
    </a>`;
  return `${header('Entreno', {})}${entrenoTabs('progreso')}
    ${toolsHtml()}
    <input class="search" type="search" data-bind="progress-search" value="${esc(progressQuery)}"
      placeholder="🔍 Buscar ejercicio…" autocomplete="off" aria-label="Buscar ejercicio">
    ${groups.map(g => `<section class="prog-group"><h2>${esc(g.name)}</h2>${g.items.map(item).join('')}</section>`).join('')}
    <p class="empty" data-no-results hidden>Ningún ejercicio coincide con la búsqueda.</p>`;
}

// Calculadora de 1RM: peso, repeticiones y RIR de una serie → 1RM estimado y tabla de cargas
let rmCalc = null;   // abierta: { w, r, rir, unit }
function rmCalcOut() {
  const c = rmCalc, w = num(c.w), r = num(c.r), rir = num(c.rir) || 0;
  if (!(w > 0) || !(r >= 1) || r > 30) return '<p class="muted small" style="margin:0">Escribe el peso y las repeticiones de una serie.</p>';
  const rm = est1rm(w, Math.round(r), Math.max(0, Math.round(rir)));
  return `<div class="rm-result"><span class="muted">1RM estimado</span><strong>${fmtNum(round1(rm))} ${c.unit}</strong></div>
    ${rmTable(rm, c.unit)}
    <p class="muted small" style="margin:8px 0 0">Calculado con Brzycki hasta 10 repeticiones y Epley desde 11. Con más de 12 repeticiones es menos exacto.</p>`;
}
let lbConv = null;   // abierto: { lb, kg } (lo escrito en cada casilla)
const LB = 0.45359237;
const convHtml = () => `<section class="card rm-calc conv-card">
      <div class="guide-head"><strong>Conversor lb ↔ kg</strong><button class="icon small" data-action="conv" aria-label="Cerrar conversor">✕</button></div>
      <div class="conv-fields">
        <label>Libras<div class="add-row" style="margin-top:0"><input data-bind="cv-lb" inputmode="decimal" value="${esc(lbConv.lb)}" placeholder="45" autocomplete="off" aria-label="Libras"><span class="unit-label">lb</span></div></label>
        <span class="conv-eq" aria-hidden="true">=</span>
        <label>Kilos<div class="add-row" style="margin-top:0"><input data-bind="cv-kg" inputmode="decimal" value="${esc(lbConv.kg)}" placeholder="20,4" autocomplete="off" aria-label="Kilos"><span class="unit-label">kg</span></div></label>
      </div>
      <div class="conv-quick"><span class="muted small">Discos y mancuernas comunes</span>
        <div class="conv-grid">${[5, 10, 15, 20, 25, 35, 45].map(lb => `<span><b>${lb} lb</b> = ${fmtNum(round1(lb * LB))} kg</span>`).join('')}</div></div>
    </section>`;
const toolsHtml = () => `${!rmCalc || !lbConv ? `<div class="tool-btns">${!rmCalc ? '<button class="btn block" data-action="rm-calc">Calculadora de 1RM</button>' : ''}${!lbConv ? '<button class="btn block" data-action="conv">Conversor lb ↔ kg</button>' : ''}</div>` : ''}
    ${rmCalc ? rmCalcHtml() : ''}${lbConv ? convHtml() : ''}`;
const rmCalcHtml = () => (!rmCalc ? '<button class="btn block rm-open" data-action="rm-calc">Calculadora de 1RM</button>'
  : `<section class="card rm-calc">
      <div class="guide-head"><strong>Calculadora de 1RM</strong><button class="icon small" data-action="rm-calc" aria-label="Cerrar calculadora">✕</button></div>
      <div class="rm-fields">
        <label>Peso<input data-bind="rm-w" inputmode="decimal" value="${esc(rmCalc.w)}" placeholder="100" autocomplete="off"></label>
        <label>Repeticiones<input data-bind="rm-r" inputmode="numeric" value="${esc(rmCalc.r)}" placeholder="8" autocomplete="off"></label>
        <label>RIR<input data-bind="rm-rir" inputmode="numeric" value="${esc(rmCalc.rir)}" placeholder="0" autocomplete="off"></label>
      </div>
      <div class="rm-units" role="group" aria-label="Unidad">${['kg', 'lb'].map(u => `<button class="chip toggle ${rmCalc.unit === u ? 'on' : ''}" data-action="rm-unit" data-v="${u}" aria-pressed="${rmCalc.unit === u}">${u}</button>`).join('')}</div>
      <div data-rm-out>${rmCalcOut()}</div>
    </section>`);

// Filtra la lista mientras escribes (sin redibujar, para no cerrar el teclado)
function filterProgress() {
  const q = normText(progressQuery.trim());
  let any = false;
  $app.querySelectorAll('.prog-group').forEach(g => {
    let visible = 0;
    g.querySelectorAll('[data-search]').forEach(a => {
      const show = !q || a.dataset.search.includes(q);
      a.hidden = !show;
      if (show) visible++;
    });
    g.hidden = !visible;
    if (visible) any = true;
  });
  const none = $app.querySelector('[data-no-results]');
  if (none) none.hidden = any;
}

const rangeButtons = (ranges, current, scope) => `<div class="range" role="group" aria-label="Período">${ranges.map(([key, label]) =>
  `<button class="${key === current ? 'on' : ''}" data-action="range" data-s="${scope}" data-r="${key}">${label}</button>`).join('')}</div>`;

// ---------- Peso corporal ----------
// Un registro por día: { date: 'AAAA-MM-DD', kg, bf? } (bf = % de grasa, opcional)
// Mis datos (db.body): { heightCm?, sex? ('h' | 'm'), goal?: { kg, startKg, startDate } }
const todayKey = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const bwIso = date => `${date}T12:00:00`;              // mediodía local, para ubicarlo bien en el gráfico
const bwDate = date => (date === todayKey() ? 'hoy' : fmtDate(bwIso(date)));
const fmtKg = n => `${fmtNum(round1(n))} kg`;
const signed = n => `${n > 0 ? '+' : ''}${fmtNum(round1(n))}`;
const bwDay = e => Date.parse(bwIso(e.date)) / 86400000;
const hasBody = b => !!b && Object.keys(b).length > 0;

// Cambio en los últimos `days` días: último registro menos el primero dentro del período
function bwChange(days) {
  const list = db.bodyweight, last = list[list.length - 1];
  if (!last) return null;
  const since = Date.parse(bwIso(last.date)) - days * 86400000;
  const first = list.find(e => Date.parse(bwIso(e.date)) >= since);
  return first && first !== last ? last.kg - first.kg : null;
}

// Ritmo en kg por semana: pendiente de la recta que mejor se ajusta a los registros
// (solo si entre el primero y el último hay al menos `minDays` días)
function weeklyRate(list, minDays = 7) {
  if (list.length < 2 || bwDay(list[list.length - 1]) - bwDay(list[0]) < minDays) return null;
  const xs = list.map(bwDay), ys = list.map(e => e.kg);
  const mx = xs.reduce((a, v) => a + v, 0) / xs.length, my = ys.reduce((a, v) => a + v, 0) / ys.length;
  let num = 0, den = 0;
  xs.forEach((x, k) => { num += (x - mx) * (ys[k] - my); den += (x - mx) ** 2; });
  return den ? (num / den) * 7 : null;
}
const rateLabel = r => (Math.abs(r) < 0.1 ? 'Estancado' : r < 0 ? 'Bajando' : 'Subiendo');

// Tendencia: promedio de los registros de los últimos 7 días en cada fecha (suaviza las subidas y bajadas diarias)
function bwTrend(list) {
  return list.map(e => {
    const d = bwDay(e), win = db.bodyweight.filter(x => bwDay(x) <= d && bwDay(x) > d - 7);
    return { t: Date.parse(bwIso(e.date)), y: win.reduce((a, x) => a + x.kg, 0) / win.length };
  });
}

// Meta de peso (opcional): avance desde el peso que tenías al ponerla y fecha estimada
// Camino a la meta: desde tu peso de inicio hasta la meta, a tu ritmo (la fecha meta, o si no, el ritmo de Nutrición);
// al llegar a la meta sigue plano. null si no hay cómo saber el ritmo
function goalPath() {
  const g = db.body.goal;
  if (!g || g.startKg == null || !g.startDate) return null;
  const dir = Math.sign(g.kg - g.startKg);
  if (!dir) return null;
  const start = Date.parse(bwIso(g.startDate));
  let perDay = null, src = 'date';
  if (g.by) { const d = (Date.parse(bwIso(g.by)) - start) / 86400000; if (d > 0) perDay = (g.kg - g.startKg) / d; }
  if (perDay == null) { const pm = paceMonth(db.body); if (pm && Math.sign(pm) === dir) { perDay = pm / DAYS_PER_MONTH; src = 'pace'; } }
  if (!perDay) return null;
  const reach = start + ((g.kg - g.startKg) / perDay) * 86400000;
  const at = t => (t <= start ? g.startKg : t >= reach ? g.kg : g.startKg + (perDay * (t - start)) / 86400000);
  return { start, reach, at, src, perMonth: perDay * DAYS_PER_MONTH, goal: g.kg };
}
function goalInfo() {
  const g = db.body.goal, last = db.bodyweight[db.bodyweight.length - 1];
  if (!g || !last || g.startKg == null) return null;
  const total = g.startKg - g.kg, done = g.startKg - last.kg;
  const reached = total >= 0 ? last.kg <= g.kg : last.kg >= g.kg;
  const pct = reached ? 100 : total === 0 ? 100 : Math.min(100, Math.max(0, (done / total) * 100));
  const left = Math.abs(last.kg - g.kg);
  // Pronóstico con el ritmo de las últimas 4 semanas (necesita 2 semanas de registros)
  const since = bwDay(last) - 28;
  const rate = weeklyRate(db.bodyweight.filter(e => bwDay(e) >= since), 14);
  let forecast;
  if (reached) forecast = '🎉 ¡Llegaste a tu meta!';
  else if (rate == null) forecast = 'Anota tu peso durante 2 semanas para estimar cuándo llegas.';
  else if (Math.abs(rate) >= 0.05 && Math.sign(rate) === Math.sign(g.kg - last.kg)) {
    const when = new Date(Date.now() + (left / Math.abs(rate)) * 7 * 86400000);
    forecast = `Con tu ritmo actual (${signed(rate)} kg/semana) llegarías aprox. el ${when.toLocaleDateString('es', { day: 'numeric', month: 'long', year: 'numeric' })}.`;
  } else forecast = `Con tu ritmo actual (${signed(rate)} kg/semana) no te estás acercando a tu meta.`;
  return { g, last, pct, left, reached, forecast };
}

// % de grasa: un solo dato, sin fecha (antes se anotaba junto al peso; si no hay, se usa el último de esos)
const currentBf = () => db.body.bf ?? (db.bodyweight.slice().reverse().find(x => x.bf != null) || {}).bf ?? null;
let goalEditing = false;   // formulario de la meta de peso abierto

// FFMI ajustado por estatura: masa magra ÷ estatura² + 6,1 × (1,8 − estatura)
const FFMI_LEVELS = ['Bajo el promedio', 'Promedio', 'Sobre el promedio', 'Excelente', 'Superior', 'Cerca del límite natural'];
const ffmiCuts = sex => (sex === 'm' ? [14, 16, 18, 19, 21] : [18, 20, 22, 23, 25]);
function ffmiInfo() {
  const { heightCm, sex } = db.body, bf = currentBf(), last = db.bodyweight[db.bodyweight.length - 1];
  if (!heightCm || !sex || bf == null || !last) return null;
  const m = heightCm / 100, lean = last.kg * (1 - bf / 100);
  const value = Math.round((lean / (m * m) + 6.1 * (1.8 - m)) * 10) / 10;   // con un decimal, igual que se muestra
  const cuts = ffmiCuts(sex);
  return { value, lean, bf, level: cuts.filter(c => value >= c).length, cuts };
}

// "tu estatura, tu sexo y tu % de grasa": lo que falta para calcular el FFMI
function ffmiMissing() {
  const miss = [], su = viewing ? 'su' : 'tu';   // mirando a un atleta: "su estatura" y sin decirle dónde se anota
  if (!db.body.heightCm) miss.push(`${su} estatura`);
  if (!db.body.sex) miss.push(`${su} sexo`);
  if (currentBf() == null) miss.push(viewing ? 'su % de grasa' : 'tu % de grasa (anótalo aquí arriba)');
  if (!db.bodyweight.length) miss.push(`${su} peso`);
  const list = miss.length > 1 ? `${miss.slice(0, -1).join(', ')} y ${miss[miss.length - 1]}` : miss[0];
  return `${list}.${!viewing && (!db.body.heightCm || !db.body.sex) ? ' La estatura y el sexo se ponen en <a href="#/cuenta/datos">⚙️ Cuenta → Mis datos</a>' : ''}`;
}

function bodyweightCard() {
  const last = db.bodyweight[db.bodyweight.length - 1];
  const change = bwChange(30), gi = goalInfo();
  if (viewing) {   // mirando a un atleta: toda la tarjeta lleva a su peso
    return `<a class="card hub" href="#/peso"><div class="hub-top"><span class="hub-icon">⚖️</span><strong>Cuerpo</strong></div>
      <span class="muted">${last ? `Último peso: ${fmtKg(last.kg)}` : 'Todavía no anota su peso'}</span></a>`;
  }
  if (!last || last.date !== todayKey()) {
    return `<div class="card hub">
      <a class="hub-top" href="#/peso"><span class="hub-icon">⚖️</span><strong>Cuerpo</strong></a>
      <form class="hub-bw" data-form="bodyweight" novalidate>
        <input name="kg" inputmode="decimal" placeholder="${last ? esc(toField(last.kg)) : 'kg'}" autocomplete="off" aria-label="Tu peso de hoy en kg">
        <button class="btn primary">Anotar</button>
        <p class="form-msg" hidden></p>
      </form>
      <span class="muted small">Tu peso de hoy${last ? ` · último ${fmtKg(last.kg)}` : ''}</span>
    </div>`;
  }
  return `<a class="card hub" href="#/peso">
      <div class="hub-top"><span class="hub-icon">⚖️</span><strong>Cuerpo</strong></div>
      ${last
        ? `<div class="hub-value"><strong>${fmtKg(last.kg)}</strong></div>
           ${gi ? `${bar(gi.pct, 100)}<span class="muted">${gi.reached ? '🎉 ¡Llegaste a tu meta!' : `${Math.round(gi.pct)}% de tu meta · faltan ${fmtKg(gi.left)}`}</span>`
             : `<span class="muted">${bwDate(last.date)}${change != null ? ` · ${signed(change)} kg en 30 días` : ''}</span>`}`
        : '<span class="muted">Anota tu peso y mira cómo evoluciona</span>'}
    </a>`;
}

function viewBodyweight() {
  const today = db.bodyweight.find(e => e.date === todayKey());
  const last = db.bodyweight[db.bodyweight.length - 1];
  const days = RANGES.find(r => r[0] === bwRange)[2];
  const since = Date.now() - days * 86400000;
  const inRange = db.bodyweight.filter(e => Date.parse(bwIso(e.date)) >= since);
  const points = inRange.map(e => ({
    t: Date.parse(bwIso(e.date)), date: bwIso(e.date), y: e.kg,
    tip: fmtKg(e.kg),
  }));
  const gi = goalInfo(), gp = gi ? goalPath() : null;
  chart = null;
  // Dónde deberías ir hoy según tu camino, contra tu tendencia
  const nowTrend = gp && !gi.reached && db.bodyweight.length ? (tr => tr[tr.length - 1].y)(bwTrend(db.bodyweight.slice(-1))) : null;
  const pathDiff = nowTrend != null ? round1(nowTrend - gp.at(Date.now())) : null;

  const form = `<form class="stack card" data-form="bodyweight" novalidate>
      ${today ? '<span class="muted small">Hoy ya anotaste tu peso; puedes corregirlo.</span>' : ''}
      <label class="field"><span>Peso de hoy</span>
        <div class="add-row" style="margin-top:0">
          <input name="kg" inputmode="decimal" value="${today ? toField(today.kg) : ''}"
            placeholder="${last ? toField(last.kg) : 'ej. 75,5'}" autocomplete="off" aria-label="Peso en kg">
          <span class="unit-label">kg</span>
          <button class="btn primary">Guardar</button>
        </div>
      </label>
      <p class="form-msg" hidden></p>
    </form>`;

  const g = db.body.goal;
  const goalCard = goalEditing
    ? `<form class="card stack" data-form="goal" novalidate>
        <label class="field"><span>Peso meta</span>
          <div class="add-row" style="margin-top:0">
            <input name="goal" inputmode="decimal" value="${g ? toField(g.kg) : ''}" placeholder="ej. 80" autocomplete="off" aria-label="Peso meta en kg">
            <span class="unit-label">kg</span>
            <button class="btn primary">Guardar</button>
          </div>
        </label>
        <label class="field"><span>Empezó el</span>
          <div class="date-field"><span class="date-show">${fmtDMY(goalFrom(g))}</span>
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>
            <input type="date" name="from" data-bind="goal-from" value="${goalFrom(g)}" max="${todayKey()}" aria-label="Fecha de inicio de la meta"></div></label>
        <label class="field"><span>Para cuándo (opcional)</span>
          <div class="date-field"><span class="date-show">${g && g.by ? fmtDMY(g.by) : 'Sin fecha: usa tu ritmo de Nutrición'}</span>
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>
            <input type="date" name="by" data-bind="goal-by" value="${g && g.by ? g.by : ''}" min="${todayKey()}" aria-label="Fecha meta"></div></label>
        <p class="form-msg" hidden></p>
        <div class="ex-actions">
          ${g && g.by ? '<button type="button" class="btn ghost" data-action="goal-by-clear">Sin fecha</button>' : ''}
          ${g ? '<button type="button" class="btn ghost danger-text" data-action="goal-del">Quitar meta</button>' : ''}
          <button type="button" class="btn ghost" data-action="goal-cancel">Cancelar</button>
        </div>
      </form>`
    : gi ? `<section class="card stack goal-card">
        <div class="goal-top"><span class="muted">Meta: <strong>${fmtKg(gi.g.kg)}</strong> · ${gi.reached ? '100%' : `${Math.round(gi.pct)}%`}</span>
          <button class="btn ghost small-btn" data-action="goal-edit">Cambiar</button></div>
        ${bar(gi.pct, 100)}
        <div class="goal-top"><span class="muted small">Inicio: ${fmtKg(gi.g.startKg)} (${bwDate(gi.g.startDate)})</span>
          <span class="muted small">${gi.reached ? '' : `Faltan ${fmtKg(gi.left)}`}</span></div>
        <p class="muted small" style="margin:0">${gi.forecast}</p>
        ${gi.reached ? '' : gp ? `<p class="small goal-path-note">Tu camino: ${signed(round1(gp.perMonth))} kg al mes${gp.src === 'date' ? ` hasta el ${fmtDMY(gi.g.by)}` : ' (tu ritmo de Nutrición)'}.
            Hoy deberías estar en ${fmtKg(round1(gp.at(Date.now())))}${pathDiff == null ? '' : Math.abs(pathDiff) < 0.3 ? ': vas justo en el camino.'
              : `: vas ${fmtKg(Math.abs(pathDiff))} ${(pathDiff > 0) === (gi.g.kg > gi.g.startKg) ? 'adelantado' : 'atrasado'}.`}</p>`
          : '<p class="muted small" style="margin:0">Pon una fecha a tu meta (Cambiar) o un ritmo en Nutrición para ver tu camino en el gráfico.</p>'}
      </section>`
    : g ? `<section class="card goal-top">
        <span class="muted">Meta: <strong>${fmtKg(g.kg)}</strong> · empieza a contar con tu primer peso</span>
        <button class="btn ghost small-btn" data-action="goal-edit">Cambiar</button>
      </section>`
    : '<button class="btn ghost block" data-action="goal-edit">+ Poner meta de peso (opcional)</button>';

  let body;
  if (!points.length) {
    body = `<p class="empty">${db.bodyweight.length ? 'No hay registros en este período.' : 'Todavía no anotas tu peso. Empieza hoy arriba 👆'}</p>`;
  } else {
    const ys = points.map(pt => pt.y);
    const change = points.length > 1 ? ys[ys.length - 1] - ys[0] : null;
    const rate = weeklyRate(inRange);
    const trend = points.length > 1 ? bwTrend(inRange) : null;
    body = `<div class="stats">
        <div class="stat"><span class="muted">Cambio</span><strong>${change != null ? `${signed(change)} kg` : '—'}</strong></div>
        <div class="stat"><span class="muted">Ritmo</span><strong>${rate != null ? `${signed(rate)} kg` : '—'}</strong>
          <span class="muted">${rate != null ? `por semana · ${rateLabel(rate)}` : 'falta 1 semana'}</span></div>
        <div class="stat"><span class="muted">Mín – Máx</span><strong>${fmtNum(round1(Math.min(...ys)))}–${fmtNum(round1(Math.max(...ys)))}</strong></div>
      </div>
      <section class="card chart-card">
        ${chartSvg(points, 'kg', days, 'Peso corporal por día', { trend, goal: gi ? gi.g.kg : null, goalPath: gp, dotsOnly: !!trend })}
        <div class="tip" hidden></div>
        ${trend || gi ? `<div class="chart-legend">
          <span><i class="lg-dot"></i>Pesajes</span>
          ${trend ? '<span><i class="lg-line"></i>Tendencia (7 días)</span>' : ''}
          ${gp ? '<span><i class="lg-path"></i>Camino a la meta</span>' : gi ? '<span><i class="lg-goal"></i>Meta</span>' : ''}
        </div>` : ''}
      </section>`;
  }

  return `${header('Cuerpo', {})}${bodyTabs('peso')}
    ${form}
    ${goalCard}
    ${rangeButtons(RANGES, bwRange, 'bw')}
    ${body}`;
}

// Cuerpo → % Grasa: tu % de grasa (a mano o con pliegues) y el FFMI
function viewBodyFat() {
  const ff = ffmiInfo(), bf = currentBf();
  const bfForm = `<form class="add-row bf-row" data-form="bf" novalidate style="margin-top:0">
      <span class="muted">% de grasa</span>
      <input name="bf" inputmode="decimal" value="${bf != null ? toField(bf) : ''}" placeholder="ej. 18" autocomplete="off" aria-label="Porcentaje de grasa">
      <span class="unit-label">%</span>
      <button class="btn">Guardar</button>
    </form>
    <a class="skin-link" href="#/pliegues">${db.skinfolds.length ? `Pliegues: última medición ${bwDate(db.skinfolds[db.skinfolds.length - 1].date)} ›` : 'Calcular con pliegues (plicómetro) ›'}</a>`;
  const ffmi = ff ? `<section class="card stack">
      <div class="ffmi-top"><strong class="ffmi-value">${ff.value.toFixed(1).replace('.', ',')}</strong>
        <span class="badge on">${FFMI_LEVELS[ff.level]}</span></div>
      <span class="muted small">Masa magra ${fmtKg(ff.lean)} (con tu último peso y ${fmtNum(ff.bf)} % de grasa)</span>
      <div class="ffmi-levels">${FFMI_LEVELS.map((name, k) => `<div class="ffmi-row ${k === ff.level ? 'on' : ''}">
        <span>${name}</span><span class="muted">${k === 0 ? `< ${ff.cuts[0]}` : k === FFMI_LEVELS.length - 1 ? `${ff.cuts[k - 1]}+` : `${ff.cuts[k - 1]} – ${ff.cuts[k]}`}</span>
      </div>`).join('')}</div>
      <p class="muted small" style="margin:0">Mide cuánta masa magra tienes para tu estatura. A diferencia del IMC, no confunde músculo con grasa.</p>
    </section>`
    : `<p class="muted card">Para ver ${viewing ? `el FFMI de ${esc(viewing.name)}` : 'tu FFMI'} falta ${ffmiMissing()}</p>`;

  return `${header('Cuerpo', {})}${bodyTabs('grasa')}
    <section class="card stack">${bfForm}</section>
    <h2>FFMI · masa libre de grasa</h2>
    ${ffmi}`;
}

function saveBodyweight(f) {
  const kg = num(f.elements.kg.value);
  if (kg == null || kg < 20 || kg > 400) return formMsg(f, 'Escribe tu peso en kg (ej. 75,5).');
  const date = todayKey();
  let entry = db.bodyweight.find(e => e.date === date);
  if (!entry) { entry = { date }; db.bodyweight.push(entry); }
  entry.kg = round1(kg);
  db.bodyweight.sort((a, b) => (a.date < b.date ? -1 : 1));
  // Meta puesta antes de anotar tu primer peso: empieza a contar desde hoy
  if (db.body.goal && db.body.goal.startKg == null) Object.assign(db.body.goal, { startKg: round1(kg), startDate: date });
  save();
  render();
  const after = $app.querySelector('[data-form="bodyweight"]');
  if (after) formMsg(after, `Guardado: ${fmtKg(kg)} hoy`, true);
}

// Inicio de la meta: el que tenía, o tu último peso anotado si es nueva
const goalFrom = g => (g && g.startDate) || (db.bodyweight.length ? db.bodyweight[db.bodyweight.length - 1].date : todayKey());
// Meta de peso: cuenta desde la fecha "Empezó el" (tu peso de ese día; si no anotaste ese día, el anterior más cercano)
function saveGoal(f) {
  const g = num(f.elements.goal.value);
  if (g == null || g < 30 || g > 300) return formMsg(f, 'Escribe tu peso meta en kg (ej. 80).');
  const from = (f.elements.from && f.elements.from.value) || goalFrom(db.body.goal);
  if (from > todayKey()) return formMsg(f, 'La fecha de inicio no puede ser después de hoy.');
  const startKg = db.bodyweight.length ? bwOn(bwIso(from)) : null;
  db.body.goal = { ...(db.body.goal || {}), kg: round1(g), startKg, startDate: from };
  const by = f.elements.by ? f.elements.by.value : '';
  if (by && by > todayKey()) db.body.goal.by = by; else delete db.body.goal.by;
  goalEditing = false;
  save();
  render();
}

function saveBf(f) {
  const t = f.elements.bf.value.trim(), v = num(t);
  if (t && (v == null || v < 3 || v > 60)) { notice('El % de grasa debe estar entre 3 y 60.'); return; }
  if (t) db.body.bf = round1(v);
  else { db.body.bf = null; db.bodyweight.forEach(e => delete e.bf); }   // vacío: se borra
  save();
  render();
}


// ---------- Pliegues (Jackson-Pollock, 3 pliegues) ----------
// db.skinfolds = [{ date: 'AAAA-MM-DD', s: { pecho, abdomen, muslo } (o tríceps, suprailíaco, muslo), bf }]
// Hombres: pecho, abdomen y muslo. Mujeres: tríceps, suprailíaco y muslo. % de grasa con la fórmula de Siri.
const SKIN_SITES = {
  h: [['pecho', 'Pecho', 'Diagonal, a mitad de camino entre la axila y el pezón'],
      ['abdomen', 'Abdomen', 'Vertical, 2 cm a la derecha del ombligo'],
      ['muslo', 'Muslo', 'Vertical, al frente del muslo, a mitad entre la cadera y la rodilla']],
  m: [['triceps', 'Tríceps', 'Vertical, atrás del brazo, a mitad entre el hombro y el codo'],
      ['suprailiaco', 'Suprailíaco', 'Diagonal, justo arriba del hueso de la cadera'],
      ['muslo', 'Muslo', 'Vertical, al frente del muslo, a mitad entre la cadera y la rodilla']],
};
let skinView = 'bf', skinRange = 'mes';
function jp3(sum, sex, age) {
  const bd = sex === 'm'
    ? 1.0994921 - 0.0009929 * sum + 0.0000023 * sum * sum - 0.0001392 * age
    : 1.10938 - 0.0008267 * sum + 0.0000016 * sum * sum - 0.0002574 * age;
  return 495 / bd - 450;
}
const skinAge = () => (db.body.birthYear ? new Date().getFullYear() - db.body.birthYear : null);

function viewSkinfolds() {
  const b = db.body, age = skinAge();
  if (!b.sex || !age) {
    return `${header('Pliegues', { back: true })}
      <p class="muted card">Para calcular tu % de grasa con pliegues falta ${[!b.sex && 'tu sexo', !age && 'tu año de nacimiento'].filter(Boolean).join(' y ')}. Ponlo en <a href="#/cuenta/datos">⚙️ Cuenta → Mis datos</a>.</p>`;
  }
  const sites = SKIN_SITES[b.sex], today = db.skinfolds.find(e => e.date === todayKey());
  const form = `<form class="stack card" data-form="skin" novalidate>
      <span class="muted small">${today ? 'Hoy ya mediste; puedes corregirlo.' : 'Medición de hoy, en milímetros'}</span>
      <div class="skin-inputs">${sites.map(([k, name]) => `<label class="field"><span>${name}</span>
        <div class="add-row" style="margin-top:0"><input name="${k}" data-bind="skin" inputmode="decimal" value="${today ? toField(today.s[k]) : ''}" placeholder="mm" autocomplete="off" aria-label="${name} en mm"></div>
      </label>`).join('')}</div>
      <p class="skin-preview muted">${skinPreviewText(today ? sites.map(([k]) => today.s[k]) : [])}</p>
      <button class="btn primary block">Guardar y usar este %</button>
      <p class="form-msg" hidden></p>
    </form>`;
  const howTo = `${sectionHead('pliegues-como', 'Cómo medir')}
    ${openSections.has('pliegues-como') ? `<section class="card stack">
      ${sites.map(([, name, how]) => `<div><strong>${name}:</strong> <span class="muted">${how}.</span></div>`).join('')}
      <span class="muted small">Mide en el lado derecho, con la piel seca y antes de entrenar. Toma el pliegue con los dedos, pon el plicómetro 1 cm al lado y lee a los 2 segundos. Mide 2 veces y usa el promedio. Siempre a la misma hora para comparar bien.</span>
    </section>` : ''}`;

  // Evolución: % de grasa o cada pliegue
  const days = EX_RANGES.find(r => r[0] === skinRange)[2], since = Date.now() - days * 86400000;
  const inRange = db.skinfolds.filter(e => Date.parse(bwIso(e.date)) >= since);
  const isBf = skinView === 'bf', unit = isBf ? '%' : 'mm';
  const viewName = isBf ? '% de grasa' : (sites.find(([k]) => k === skinView) || [])[1];
  const points = inRange.filter(e => (isBf ? e.bf : e.s[skinView]) != null).map(e => {
    const y = isBf ? e.bf : e.s[skinView];
    return { t: Date.parse(bwIso(e.date)), date: bwIso(e.date), y, tip: `${fmtNum(y)} ${unit}` };
  });
  chart = null;
  const views = `<div class="skin-views">${[['bf', '% grasa'], ...sites.map(([k, name]) => [k, name])].map(([k, name]) =>
    `<button class="chip toggle ${k === skinView ? 'on' : ''}" data-action="skin-view" data-k="${k}">${name}</button>`).join('')}</div>`;
  let body;
  if (!db.skinfolds.length) body = '<p class="empty">Cuando guardes tu primera medición verás aquí su evolución.</p>';
  else if (!points.length) body = '<p class="empty">No hay mediciones en este período.</p>';
  else {
    const first = points[0], last = points[points.length - 1];
    body = `<div class="stats">
        <div class="stat"><span class="muted">Última</span><strong>${fmtNum(last.y)} ${unit}</strong><span class="muted">${bwDate(dayKeyOf(last.date))}</span></div>
        ${points.length > 1 ? `<div class="stat"><span class="muted">Cambio</span><strong>${signed(last.y - first.y)} ${unit}</strong><span class="muted">desde ${bwDate(dayKeyOf(first.date))}</span></div>` : ''}
      </div>
      <section class="card chart-card">
        ${chartSvg(points, unit, days, `${viewName} por medición`)}
        <div class="tip" hidden></div>
      </section>`;
  }
  const all = openSections.has('pliegues-lista');
  const list = db.skinfolds.slice().reverse().slice(0, all ? undefined : 7).map(e => `
    <div class="prog-row">
      <span class="muted">${bwDate(e.date)}</span>
      <span class="bw-right"><strong>${fmtNum(e.bf)} %</strong> <span class="muted small">${sites.map(([k]) => fmtNum(e.s[k] ?? 0)).join(' · ')} mm</span>
        <button class="icon small danger" data-action="del-skin" data-date="${e.date}" aria-label="Borrar medición">${TRASH_ICON}</button></span>
    </div>`).join('');

  return `${header('Pliegues', { back: true, sub: `Jackson-Pollock 3 pliegues · ${sites.map(([, n]) => n.toLowerCase()).join(', ')}` })}
    ${form}
    ${howTo}
    <h2>Evolución</h2>
    ${views}
    ${rangeButtons(EX_RANGES, skinRange, 'sk')}
    ${body}
    ${list ? `<h2>Mediciones</h2><section class="card">${list}</section>${moreBtn('pliegues-lista', db.skinfolds.length)}` : ''}`;
}

// "Suma: 42 mm → 13,8 % de grasa"
function skinPreviewText(vals) {
  const nums = vals.map(v => num(String(v ?? ''))).filter(v => v != null && v > 0);
  if (nums.length < 3) return 'Anota los 3 pliegues para calcular tu % de grasa.';
  const sum = nums.reduce((a, v) => a + v, 0);
  return `Suma: ${fmtNum(round1(sum))} mm → <strong>${fmtNum(round1(jp3(sum, db.body.sex, skinAge())))} % de grasa</strong>`;
}

function saveSkinfolds(f) {
  const sites = SKIN_SITES[db.body.sex], vals = {};
  for (const [k, name] of sites) {
    const v = num(f.elements[k].value);
    if (v == null || v < 2 || v > 80) return formMsg(f, `Escribe el pliegue de ${name.toLowerCase()} en mm (entre 2 y 80).`);
    vals[k] = round1(v);
  }
  const sum = Object.values(vals).reduce((a, v) => a + v, 0), bf = round1(jp3(sum, db.body.sex, skinAge()));
  const date = todayKey();
  let entry = db.skinfolds.find(e => e.date === date);
  if (!entry) { entry = { date }; db.skinfolds.push(entry); }
  Object.assign(entry, { s: vals, bf });
  db.skinfolds.sort((a, b) => (a.date < b.date ? -1 : 1));
  db.body.bf = bf;   // pasa a ser tu % de grasa (FFMI y kcal objetivo)
  save();
  render();
  formMsg($app.querySelector('[data-form="skin"]'), `Guardado: ${fmtNum(bf)} % de grasa`, true);
}


// ---------- Medidas con huincha ----------
// db.measures = [{ date: 'AAAA-MM-DD', m: { cintura: 82.5, … } }] en cm; cada medida es opcional.
// Brazo, muslo y pantorrilla van por lado: 'brazo' es el derecho (así se medía antes) y 'brazoI' el izquierdo.
const MEASURE_SITES = [
  ['cuello', 'Cuello', 'Justo debajo de la manzana de Adán'],
  ['hombros', 'Hombros', 'En la parte más ancha, con los brazos relajados'],
  ['pecho', 'Pecho', 'A la altura de los pezones, después de botar el aire normal'],
  ['cintura', 'Cintura', 'A la altura del ombligo, sin meter el estómago'],
  ['cadera', 'Cadera', 'En la parte más ancha de los glúteos'],
  ['brazo', 'Brazo der.', 'En la parte más gruesa, con el bíceps flexionado'],
  ['brazoI', 'Brazo izq.', 'En la parte más gruesa, con el bíceps flexionado'],
  ['muslo', 'Muslo der.', 'En la parte más gruesa, justo debajo del glúteo'],
  ['musloI', 'Muslo izq.', 'En la parte más gruesa, justo debajo del glúteo'],
  ['pantorrilla', 'Pantorrilla der.', 'En la parte más gruesa'],
  ['pantorrillaI', 'Pantorrilla izq.', 'En la parte más gruesa'],
];
const MEASURE_PAIRS = { brazo: 'brazoI', muslo: 'musloI', pantorrilla: 'pantorrillaI' };
// [derecho, izquierdo] si la medida va por lado
const measurePair = k => (MEASURE_PAIRS[k] ? [k, MEASURE_PAIRS[k]] : Object.entries(MEASURE_PAIRS).find(([, i]) => i === k) || null);
let measureView = 'cintura', measureRange = '3m';
// Último valor anotado de una medida (para mostrarlo de ejemplo)
const lastMeasure = k => { for (let n = db.measures.length - 1; n >= 0; n--) if (db.measures[n].m[k] != null) return db.measures[n].m[k]; return null; };

function viewMeasures() {
  const today = db.measures.find(e => e.date === todayKey());
  const form = `<form class="stack card" data-form="measures" novalidate>
      <span class="muted small">${today ? 'Hoy ya mediste con huincha; puedes corregirlo.' : 'Medidas de hoy con huincha, en cm. Anota solo las que quieras.'}</span>
      <div class="measure-inputs">${MEASURE_SITES.map(([k, name]) => {
        const last = lastMeasure(k);
        return `<label class="field"${MEASURE_PAIRS[k] ? ' style="grid-column:1"' : ''}><span>${name}</span>
          <input name="${k}" inputmode="decimal" value="${today && today.m[k] != null ? toField(today.m[k]) : ''}" placeholder="${last != null ? toField(last) : 'cm'}" autocomplete="off" aria-label="${name} en cm">
        </label>`;
      }).join('')}</div>
      <button class="btn primary block">Guardar</button>
      <p class="form-msg" hidden></p>
    </form>`;
  const howTo = `${sectionHead('medidas-como', 'Cómo medir')}
    ${openSections.has('medidas-como') ? `<section class="card stack">
      ${MEASURE_SITES.filter(([k]) => !Object.values(MEASURE_PAIRS).includes(k)).map(([k, name, how]) =>
        `<div><strong>${MEASURE_PAIRS[k] ? `${name.replace(' der.', '')} (cada lado)` : name}:</strong> <span class="muted">${how}.</span></div>`).join('')}
      <span class="muted small">La huincha debe quedar recta y pegada a la piel, sin apretar. Mide en ayunas y antes de entrenar, siempre a la misma hora. Es normal una diferencia pequeña entre lados: el lado dominante suele ser un poco más grande.</span>
    </section>` : ''}`;

  // Evolución de una medida a la vez (solo las que has anotado)
  const used = MEASURE_SITES.filter(([k]) => db.measures.some(e => e.m[k] != null));
  if (used.length && !used.some(([k]) => k === measureView)) measureView = used[0][0];
  const days = EX_RANGES.find(r => r[0] === measureRange)[2], since = Date.now() - days * 86400000;
  const name = (MEASURE_SITES.find(([k]) => k === measureView) || [])[1];
  const points = db.measures.filter(e => e.m[measureView] != null && Date.parse(bwIso(e.date)) >= since).map(e => ({
    t: Date.parse(bwIso(e.date)), date: bwIso(e.date), y: e.m[measureView], tip: `${fmtNum(e.m[measureView])} cm`,
  }));
  chart = null;
  let body;
  if (!used.length) body = '<p class="empty">Cuando guardes tus primeras medidas verás aquí su evolución.</p>';
  else if (!points.length) body = '<p class="empty">No hay mediciones en este período.</p>';
  else {
    const first = points[0], last = points[points.length - 1], h = db.body.heightCm;
    // Cintura / estatura: menos de 0,5 se considera saludable
    const whtr = measureView === 'cintura' && h ? last.y / h : null;
    // Derecho vs izquierdo: la última vez que mediste los dos lados
    const pair = measurePair(measureView);
    const both = pair && db.measures.slice().reverse().find(e => e.m[pair[0]] != null && e.m[pair[1]] != null);
    const side = both ? round1(both.m[pair[0]] - both.m[pair[1]]) : null;
    body = `<div class="stats">
        <div class="stat"><span class="muted">Última</span><strong>${fmtNum(last.y)} cm</strong><span class="muted">${bwDate(dayKeyOf(last.date))}</span></div>
        ${points.length > 1 ? `<div class="stat"><span class="muted">Cambio</span><strong>${signed(last.y - first.y)} cm</strong><span class="muted">desde ${bwDate(dayKeyOf(first.date))}</span></div>` : ''}
        ${both ? `<div class="stat"><span class="muted">Der. vs izq.</span><strong>${side ? `${fmtNum(Math.abs(side))} cm` : 'Iguales'}</strong><span class="muted">${side ? `más grande el ${side > 0 ? 'derecho' : 'izquierdo'}` : bwDate(both.date)}</span></div>` : ''}
        ${whtr ? `<div class="stat"><span class="muted">Cintura / estatura</span><strong>${whtr.toFixed(2).replace('.', ',')}</strong><span class="muted">${whtr < 0.5 ? 'saludable (bajo 0,5)' : 'sobre 0,5'}</span></div>` : ''}
      </div>
      <section class="card chart-card">
        ${chartSvg(points, 'cm', days, `${name} por medición`)}
        <div class="tip" hidden></div>
      </section>`;
  }
  const views = used.length > 1 ? `<div class="skin-views">${used.map(([k, n]) =>
    `<button class="chip toggle ${k === measureView ? 'on' : ''}" data-action="measure-view" data-k="${k}">${n}</button>`).join('')}</div>` : '';
  const all = openSections.has('medidas-lista');
  const list = db.measures.slice().reverse().slice(0, all ? undefined : 7).map(e => `
    <div class="prog-row">
      <span class="muted">${bwDate(e.date)}</span>
      <span class="bw-right"><span class="muted small measure-sum">${MEASURE_SITES.filter(([k]) => e.m[k] != null).map(([k, n]) => `${n} ${fmtNum(e.m[k])}`).join(' · ')}</span>
        <button class="icon small danger" data-action="del-measure" data-date="${e.date}" aria-label="Borrar medición">${TRASH_ICON}</button></span>
    </div>`).join('');

  return `${header('Cuerpo', {})}${bodyTabs('medidas')}
    ${form}
    ${howTo}
    <h2>Evolución</h2>
    ${views}
    ${rangeButtons(EX_RANGES, measureRange, 'ms')}
    ${body}
    ${list ? `<h2>Mediciones</h2><section class="card">${list}</section>${moreBtn('medidas-lista', db.measures.length)}` : ''}`;
}

function saveMeasures(f) {
  const vals = {};
  for (const [k, name] of MEASURE_SITES) {
    const t = f.elements[k].value.trim();
    if (!t) continue;
    const v = num(t);
    if (v == null || v < 10 || v > 250) return formMsg(f, `Escribe ${name.toLowerCase()} en cm (entre 10 y 250).`);
    vals[k] = round1(v);
  }
  const date = todayKey(), k = db.measures.findIndex(e => e.date === date);
  if (!Object.keys(vals).length) {
    if (k < 0) return formMsg(f, 'Anota al menos una medida.');
    db.measures.splice(k, 1);   // dejaste todo vacío: se borra la de hoy
  } else if (k >= 0) db.measures[k].m = vals;
  else { db.measures.push({ date, m: vals }); db.measures.sort((a, b) => (a.date < b.date ? -1 : 1)); }
  save();
  render();
  formMsg($app.querySelector('[data-form="measures"]'), 'Medidas guardadas', true);
}

// ---------- Fotos de progreso ----------
// Privadas (solo tú). Cada foto: miniatura con fecha y pose en users/{uid}/progressThumbs/{id}
// y la foto grande en users/{uid}/progress/{id}. No van en los datos principales para no hacerlos pesados.
const POSES = [['frente', 'Frente'], ['perfil', 'Perfil'], ['espalda', 'Espalda']];
const poseName = k => (POSES.find(p => p[0] === k) || [])[1] || '';
let progList = null;          // [{ id, date, pose, url (miniatura) }] o null si no se ha cargado
let progLoading = false, progError = false;
const progFull = new Map();   // id → foto grande (o 'loading' / 'error')
let progNew = null;           // foto nueva antes de guardarla: { crop, pose, date }
const PROG_BOX = [240, 320];  // cuadro 3:4 en pantalla
let progOpen = null;          // id de la foto abierta en grande
let progPose = '';            // filtro de pose ('' = todas)
let progCmp = null;           // [idAntes, idDespués] elegidos para comparar
const progCmpBy = {};         // lo elegido en cada pose (para no perderlo al cambiar de filtro)
let progUid = null;           // dueño de lo cargado (por si cambia la sesión)

async function loadProgress(force = false) {
  if (progUid !== dataUid()) { progList = null; progFull.clear(); progUid = dataUid(); }
  if ((progList && !force) || progLoading) return;
  progLoading = true; progError = false;
  const uid = dataUid();
  try {
    const list = await withTimeout(cloud.listProgress(uid));
    if (!user || dataUid() !== uid) { progLoading = false; return; }
    progList = list.filter(x => safePhoto(x.url)).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : 1));
  } catch (e) { progError = true; }
  progLoading = false;
  if (['fotos', 'checkin'].includes(routeParts()[0])) refresh();
}
function needFull(id) {
  if (progFull.has(id)) return;
  progFull.set(id, 'loading');
  const uid = dataUid();
  cloud.getProgressFull(uid, id).then(url => {
    if (dataUid() === uid) progFull.set(id, safePhoto(url) || 'error');
  }, () => progFull.set(id, 'error')).then(() => { if (user && dataUid() === uid && routeParts()[0] === 'fotos') refresh(); });
}
// La foto grande si ya llegó; mientras, la miniatura
const progSrc = x => { needFull(x.id); const f = progFull.get(x.id); return f && f !== 'loading' && f !== 'error' ? f : x.url; };
// Tu peso ese día (o el último anotado antes)
function weightOn(date) {
  let found = null;
  for (const e of db.bodyweight) { if (e.date <= date) found = e; else break; }
  return found && found.date >= dayKeyOf(new Date(Date.parse(bwIso(date)) - 7 * 86400000)) ? found.kg : null;
}
// "3 sept" (con el año si no es este año)
const shortDate = date => new Date(bwIso(date)).toLocaleDateString('es', { day: 'numeric', month: 'short', ...(date.slice(0, 4) !== todayKey().slice(0, 4) ? { year: 'numeric' } : {}) });
const daysBetween = (a, b) => Math.round((Date.parse(bwIso(b)) - Date.parse(bwIso(a))) / 86400000);

function openProgressNew(file) {
  const src = URL.createObjectURL(file), img = new Image();
  img.onload = () => { progNew = { crop: newCrop(img, src, ...PROG_BOX), pose: progPose || 'frente', date: todayKey() }; render(); };
  img.onerror = () => { URL.revokeObjectURL(src); notice('No se pudo usar esa imagen. Prueba con otra.'); };
  img.src = src;
}
function closeProgressNew() {
  if (progNew) URL.revokeObjectURL(progNew.crop.src);
  progNew = null;
}
async function saveProgressNew(btn) {
  const n = progNew, date = n.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > todayKey()) return notice('Elige una fecha válida (hoy o antes).');
  // Grande: hasta 810×1080 (sin agrandar más de lo que trae la foto); miniatura 240×320
  const c = n.crop, h = Math.round(Math.min(1080, c.bh / cropScale(c)));
  const full = cropToCanvas(c, Math.round(h * 3 / 4), h, 0.8), thumb = cropToCanvas(c, 240, 320, 0.7), id = uid();
  const meta = { date, pose: n.pose };
  await busy(btn, 'Subiendo…', async () => {
    try {
      await withTimeout(cloud.putProgress(user.uid, id, meta, thumb, full));
    } catch (e) {
      notice('No se pudo subir la foto. Revisa tu internet e intenta de nuevo.');
      return;
    }
    progFull.set(id, full);
    if (progList) {
      progList.push({ id, ...meta, url: thumb });
      progList.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    }
    progCmp = null;
    closeProgressNew();
    render();
  });
}
async function deleteProgress(id) {
  if (!await ask('¿Borrar esta foto? No se puede recuperar.')) return;
  try {
    await withTimeout(cloud.deleteProgress(user.uid, id));
  } catch (e) { notice('No se pudo borrar. Revisa tu internet e intenta de nuevo.'); return; }
  progList = progList.filter(x => x.id !== id);
  progFull.delete(id);
  progOpen = null;
  progCmp = null;
  render();
}

// "2026-10-15" → "15/10/2026"
const fmtDMY = key => (key ? key.split('-').reverse().join('/') : '');
function progressNewHtml() {
  const n = progNew;
  return `<div class="modal-wrap">
    <div class="modal-back" data-action="prog-cancel"></div>
    <section class="modal card prog-modal" role="dialog" aria-modal="true" aria-label="Nueva foto de progreso">
      <h2>Nueva foto</h2>
      ${cropBoxHtml(n.crop, false)}
      <div class="link-chips" role="group" aria-label="Pose">${POSES.map(([k, label]) =>
        `<button class="chip toggle ${n.pose === k ? 'on' : ''}" data-action="prog-pose-new" data-k="${k}" aria-pressed="${n.pose === k}">${label}</button>`).join('')}</div>
      <label class="field"><span>Fecha de la foto</span>
        <div class="date-field"><span class="date-show">${fmtDMY(n.date)}</span>
          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>
          <input type="date" data-bind="prog-date" value="${n.date}" max="${todayKey()}" aria-label="Fecha de la foto"></div></label>
      <div class="ex-actions">
        <button class="btn ghost" data-action="prog-cancel">Cancelar</button>
        <button class="btn primary" data-action="prog-save">Guardar</button>
      </div>
    </section>
  </div>`;
}

function progressViewerHtml() {
  const x = progList && progList.find(p => p.id === progOpen);
  if (!x) return '';
  const kg = weightOn(x.date);
  return `<div class="modal-wrap photo-viewer prog-viewer" role="dialog" aria-label="Foto de progreso">
    <div class="modal-back" data-action="prog-close"></div>
    <img src="${progSrc(x)}" alt="Foto del ${bwDate(x.date)}" data-action="prog-close">
    <div class="prog-viewer-bar">
      <span>${esc(poseName(x.pose))} · ${fmtLongDate(bwIso(x.date))}${kg != null ? ` · ${fmtKg(kg)}` : ''}</span>
      <div class="ex-actions">
        <button class="btn ghost danger-text" data-action="prog-del" data-id="${x.id}">Borrar</button>
        <button class="btn" data-action="prog-close">Cerrar</button>
      </div>
    </div>
  </div>`;
}

function viewProgressPhotos() {
  loadProgress();
  const add = `<label class="btn primary block prog-add">Agregar foto
      <input type="file" accept="image/*" data-bind="prog-file" hidden></label>`;
  let body;
  if (!progList) {
    body = progError
      ? '<p class="empty">No se pudieron cargar tus fotos. Revisa tu internet. <button class="link" data-action="prog-retry">Reintentar</button></p>'
      : '<p class="empty">Cargando…</p>';
  } else if (!progList.length) {
    body = '<p class="empty">Todavía no tienes fotos. Sácate una de frente, de perfil y de espalda, con la misma luz y a la misma hora, y repítelo cada 2 a 4 semanas.</p>';
  } else {
    const poses = POSES.filter(([k]) => progList.some(x => x.pose === k));
    if (progPose && !poses.some(([k]) => k === progPose)) progPose = '';
    const list = progList.filter(x => !progPose || x.pose === progPose);
    const filter = poses.length > 1 ? `<div class="skin-views">${[['', 'Todas'], ...poses].map(([k, label]) =>
      `<button class="chip toggle ${k === progPose ? 'on' : ''}" data-action="prog-filter" data-k="${k}">${label}</button>`).join('')}</div>` : '';

    // Comparar: por defecto la última foto y la primera con la misma pose
    let cmp = '';
    if (list.length >= 2) {
      const ids = list.map(x => x.id), last = list[list.length - 1];
      const first = list.find(x => x.pose === last.pose && x !== last) || list[0];
      if (!progCmp || !ids.includes(progCmp[0]) || !ids.includes(progCmp[1])) progCmp = [first.id, last.id];
      const pick = (k, label) => `<select data-bind="prog-cmp" data-k="${k}" aria-label="${label}">${list.map(x =>
        `<option value="${x.id}" ${x.id === progCmp[k] ? 'selected' : ''}>${shortDate(x.date)}${progPose ? '' : ` · ${poseName(x.pose)}`}</option>`).join('')}</select>`;
      const [a, b] = progCmp.map(id => list.find(x => x.id === id));
      const side = (x, k, label) => {
        const kg = weightOn(x.date);
        return `<div class="cmp-side">
          <span class="muted small">${label}</span>
          ${pick(k, `Foto ${label.toLowerCase()}`)}
          <button class="cmp-img" data-action="prog-open" data-id="${x.id}" aria-label="Ver en grande"><img src="${progSrc(x)}" alt=""></button>
          <span class="muted small">${kg != null ? fmtKg(kg) : 'Sin peso ese día'}</span>
        </div>`;
      };
      const ka = weightOn(a.date), kb = weightOn(b.date), d = Math.abs(daysBetween(a.date, b.date));
      cmp = `<h2>Comparar</h2>
        <section class="card stack">
          <div class="cmp-row">${side(a, 0, 'Antes')}${side(b, 1, 'Después')}</div>
          <span class="muted small cmp-diff">${d ? `${plural(d, 'día')} entre las fotos` : 'Mismo día'}${ka != null && kb != null && d ? ` · ${signed(b.date >= a.date ? kb - ka : ka - kb)} kg` : ''}</span>
        </section>`;
    }
    const grid = list.slice().reverse().map(x => `<button class="prog-thumb" data-action="prog-open" data-id="${x.id}" aria-label="Foto del ${bwDate(x.date)}">
        <img src="${x.url}" alt="" loading="lazy"><span>${shortDate(x.date)}${progPose ? '' : ` · ${esc(poseName(x.pose))}`}</span>
      </button>`).join('');
    body = `${filter}${cmp}<h2>Todas (${list.length})</h2><div class="prog-grid">${grid}</div>`;
  }
  return `${header('Cuerpo', {})}${bodyTabs('fotos')}
    <p class="muted small prog-note">Fotos de progreso privadas: solo tú las ves.</p>
    ${add}
    ${body}
    ${progNew ? progressNewHtml() : ''}
    ${progOpen ? progressViewerHtml() : ''}`;
}

// ---------- Sueño ----------
// Un registro por día: { date: 'AAAA-MM-DD', h } con las horas que dormiste la noche anterior
let sleepRange = 'mes';
let sleepAsk = false;   // ventana "¿Cuántas horas dormiste anoche?" abierta
const fmtH = h => `${fmtNum(round1(h))} h`;
const sleepAskedKey = () => `desdel-sueno-pregunta-${user.uid}`;

// Acepta "7", "7,5" o "7:30"
function parseHours(text) {
  const t = String(text).trim().replace(',', '.');
  const m = t.match(/^(\d{1,2}):(\d{1,2})$/);
  if (m) return +m[1] + +m[2] / 60;
  const n = Number(t);
  return t && Number.isFinite(n) ? n : null;
}

function sleepAvg(days) {
  const since = Date.now() - days * 86400000;
  const list = db.sleep.filter(e => Date.parse(bwIso(e.date)) >= since);
  return list.length ? list.reduce((a, e) => a + e.h, 0) / list.length : null;
}

// ---------- Tutorial ----------
// Bienvenida de 5 pantallas: se abre sola al crear la cuenta y se puede ver de nuevo en Cuenta.
// A quien ya usaba la app se le ofrece una vez en el inicio. Se guarda en este teléfono.
const tourKey = () => `desdel-tour-${user.uid}`;
const tipsKey = () => `desdel-tips-${user.uid}`;
let tourOpen = false, tourStep = 0;
const tourSeen = () => { try { return !!localStorage.getItem(tourKey()); } catch (e) { return true; } };
function setTourSeen() { try { localStorage.setItem(tourKey(), 'done'); } catch (e) { /* sin almacenamiento */ } }
const TOUR = [
  { icon: '💪', title: 'Bienvenido a Desdel', text: 'Anota tu entreno y mira si de verdad estás progresando. Gratis y con todo en un solo lugar.' },
  { icon: '📅', title: 'Rutinas y splits', text: 'Elige un split listo según los días que tienes y tu nivel, o arma tu propia rutina. Si prefieres, también puedes entrenar sin rutina.' },
  { icon: '🏋️', title: 'Entrenar', text: 'Toca Empezar y anota el peso y las repeticiones de cada serie. Te muestra lo que hiciste la vez anterior para que lo superes, y en el descanso te hace preguntas para aprender.' },
  { icon: '📈', title: 'Progreso', text: 'Mira el gráfico de cada ejercicio y tus récords: así sabes si estás subiendo o si te estancaste.' },
  { icon: '🧩', title: 'Todo lo demás', text: 'Peso, medidas, % de grasa y fotos. Dieta, agua y sueño. Y tus gymbros: chat, rutinas compartidas y récords. Todo está en el inicio.' },
];
function tourHtml() {
  const t = TOUR[tourStep], last = tourStep === TOUR.length - 1;
  return `<div class="modal-wrap tour-wrap">
    <div class="modal-back"></div>
    <section class="modal card tour" role="dialog" aria-modal="true" aria-labelledby="tour-title">
      <div class="tour-top">
        <span class="muted small">${tourStep + 1} de ${TOUR.length}</span>
        ${last ? '' : '<button class="link small" data-action="tour-close">Saltar</button>'}
      </div>
      <div class="tour-icon" aria-hidden="true">${t.icon}</div>
      <h2 id="tour-title">${t.title}</h2>
      <p class="tour-text">${t.text}</p>
      <div class="tour-dots" aria-hidden="true">${TOUR.map((_, k) => `<span class="${k === tourStep ? 'on' : ''}"></span>`).join('')}</div>
      ${last ? `
        <button class="btn primary block" data-action="tour-go" data-to="free">Entrenar sin rutina</button>
        <button class="btn block" data-action="tour-go" data-to="#/listos">Elegir un split</button>
        <button class="btn ghost block" data-action="tour-close">Explorar la app</button>`
      : `<div class="tour-nav">
          ${tourStep ? '<button class="btn" data-action="tour-prev">‹ Atrás</button>' : '<span></span>'}
          <button class="btn primary" data-action="tour-next">Siguiente ›</button>
        </div>`}
    </section>
  </div>`;
}
function openTour() { tourOpen = true; tourStep = 0; setTourSeen(); render(); }
function closeTour() { tourOpen = false; setTourSeen(); render(); }

// Consejo la primera vez que entras a una sección (se cierra con ✕ y no vuelve a salir)
const TIPS = {
  rutinas: 'Toca una rutina para editarla y Empezar para entrenarla. Si tienes un split activo, la que te toca hoy aparece marcada.',
  entrenar: 'En gris está el peso de la vez anterior y tu objetivo de repeticiones. Si anotas solo el peso o solo las repeticiones, lo otro se completa con lo de la vez anterior. Toca 2 veces una casilla vacía para copiar el número en gris. Una serie en la que no anotas nada no se guarda, como si no la hubieras hecho. Al lado de cada serie, un gráfico chico: sube si superaste tu mejor serie, plano si la igualaste, baja si quedaste bajo.',
  programas: 'Los splits listos traen la semana armada según tus días y nivel. El split activo es el que te dice qué rutina te toca cada día.',
  historial: 'Toca un día del calendario para ver lo que entrenaste. Desde cada entreno lo puedes editar o compartir.',
  progreso: 'Toca un ejercicio para ver su gráfico y tus récords.',
  peso: 'Pésate en ayunas, varias veces por semana: el promedio de la semana dice más que un día suelto.',
  grasa: 'Anota tu % de grasa (o calcúlalo con pliegues) y mira tu FFMI: cuánto músculo tienes para tu estatura.',
  medidas: 'Mide cada 2 a 4 semanas, siempre en las mismas condiciones: así los gráficos muestran cambios reales.',
  fotos: 'Sácate las fotos con la misma luz, ropa y pose cada vez: así se nota el cambio.',
  nutricion: 'Arma tu dieta con alimentos y cantidades, y marca cada día las comidas que te comiste. Las calorías y proteínas se suman solas.',
  agua: 'Toca los botones para sumar lo que tomas. La meta se calcula con tu peso, y la puedes cambiar.',
  sueno: 'Anota cuántas horas dormiste. Cada mañana, al abrir la app, te lo pregunta.',
  social: 'Con tus gymbros pueden chatear, mandarse rutinas, dietas y splits, y ver sus récords. Para sumar a otro, toca "Agregar gymbro" y mándale tu link.',
};
function tipsClosed() { try { return JSON.parse(localStorage.getItem(tipsKey())) || []; } catch (e) { return []; } }
function closeTip(k) { try { localStorage.setItem(tipsKey(), JSON.stringify([...new Set([...tipsClosed(), k])])); } catch (e) { /* sin almacenamiento */ } }
const TIP_READY = {
  rutinas: () => db.routines.length, programas: () => db.programs.length, historial: () => db.workouts.length,
  progreso: () => db.workouts.length, peso: () => db.bodyweight.length, grasa: () => currentBf() != null,
  medidas: () => db.measures.length, fotos: () => progList && progList.length, nutricion: () => N().diets.length,
  sueno: () => db.sleep.length, social: () => chats.length,
};
function tipHtml(screen, arg) {
  const k = screen === 'entrenar' ? (arg ? null : 'entrenar') : screen === 'progreso' && arg ? null : screen;
  if (!k || !TIPS[k] || tourOpen || tipsClosed().includes(k)) return '';
  if (TIP_READY[k] && !TIP_READY[k]()) return '';
  return `<div class="card tip-card" data-tip="${k}"><span>💡 ${TIPS[k]}</span>
    <button class="icon small" data-action="tip-close" data-k="${k}" aria-label="Cerrar consejo">✕</button></div>`;
}

// Una vez al día, la primera vez que abres la app (en la pantalla que sea, salvo entrenando o en un chat),
// pregunta cuántas horas dormiste si todavía no lo anotas. Antes de las 4 AM no pregunta (todavía es "anoche").
function maybeAskSleep() {
  if (tourOpen || new Date().getHours() < 4) return;
  if (localStorage.getItem(sleepAskedKey()) === todayKey()) return;
  localStorage.setItem(sleepAskedKey(), todayKey());
  if (!db.sleep.some(e => e.date === todayKey())) sleepAsk = true;
}

const sleepQuick = () => `<div class="sleep-quick">${[5, 6, 7, 8, 9].map(h =>
  `<button type="button" class="btn" data-action="sleep-set" data-h="${h}">${h} h</button>`).join('')}</div>`;

function sleepModal() {
  return `<div class="modal-wrap">
    <div class="modal-back" data-action="sleep-skip"></div>
    <section class="modal card" role="dialog" aria-modal="true" aria-labelledby="sleep-title">
      <h2 id="sleep-title">😴 ¿Cuántas horas dormiste anoche?</h2>
      ${sleepQuick()}
      <form class="stack" data-form="sleep" novalidate>
        <div class="add-row" style="margin-top:0">
          <input name="h" inputmode="decimal" placeholder="Otra (ej. 7,5)" autocomplete="off" aria-label="Horas de sueño">
          <button class="btn primary">Guardar</button>
        </div>
        <p class="form-msg" hidden></p>
      </form>
      <button class="btn ghost block" data-action="sleep-skip">Ahora no</button>
    </section>
  </div>`;
}

function saveSleep(h, f) {
  if (h == null || h <= 0 || h > 16) return f ? formMsg(f, 'Escribe las horas que dormiste (ej. 7,5).') : null;
  const date = todayKey();
  const entry = db.sleep.find(e => e.date === date);
  if (entry) entry.h = round1(h);
  else db.sleep.push({ date, h: round1(h) });
  db.sleep.sort((a, b) => (a.date < b.date ? -1 : 1));
  sleepAsk = false;
  save();
  render();
  const form = $app.querySelector('.sleep-today[data-form="sleep"]');
  if (form) formMsg(form, `Guardado: ${fmtH(h)} anoche`, true);
}

function sleepCard() {
  const last = db.sleep[db.sleep.length - 1], avg = sleepAvg(7);
  const today = last && last.date === todayKey();
  return `<a class="card hub" href="#/sueno">
      <div class="hub-top"><span class="hub-icon">😴</span><strong>Sueño</strong></div>
      ${last
        ? `<div class="hub-value"><strong>${fmtH(last.h)}</strong> ${today ? 'anoche' : `· ${bwDate(last.date)}`}</div>
           <span class="muted">${today ? '' : 'Toca para anotar hoy · '}${avg != null ? `Promedio 7 días: ${fmtH(avg)}` : ''}</span>`
        : '<span class="muted">Anota cuántas horas duermes cada noche</span>'}
    </a>`;
}

function viewSleep() {
  const today = db.sleep.find(e => e.date === todayKey());
  const days = RANGES.find(r => r[0] === sleepRange)[2];
  const since = Date.now() - days * 86400000;
  const points = db.sleep
    .map(e => ({ t: Date.parse(bwIso(e.date)), date: bwIso(e.date), y: e.h, tip: fmtH(e.h) }))
    .filter(pt => pt.t >= since);
  chart = null;

  const form = `<section class="card stack">
      <span class="muted">${today ? `Anoche: <strong>${fmtH(today.h)}</strong> (puedes corregirlo)` : 'Horas que dormiste anoche'}</span>
      ${sleepQuick()}
      <form class="stack sleep-today" data-form="sleep" novalidate>
        <div class="add-row" style="margin-top:0">
          <input name="h" inputmode="decimal" placeholder="Otra (ej. 7,5 o 7:30)" autocomplete="off" aria-label="Horas de sueño">
          <button class="btn primary">Guardar</button>
        </div>
        <p class="form-msg" hidden></p>
      </form>
    </section>`;

  let body;
  if (!points.length) {
    body = `<p class="empty">${db.sleep.length ? 'No hay registros en este período.' : 'Todavía no anotas tu sueño. Empieza hoy arriba 👆'}</p>`;
  } else {
    const ys = points.map(pt => pt.y), avg = ys.reduce((a, v) => a + v, 0) / ys.length;
    body = `<div class="stats">
        <div class="stat"><span class="muted">Promedio</span><strong>${fmtH(avg)}</strong></div>
        <div class="stat"><span class="muted">Mínimo</span><strong>${fmtH(Math.min(...ys))}</strong></div>
        <div class="stat"><span class="muted">Máximo</span><strong>${fmtH(Math.max(...ys))}</strong></div>
      </div>
      <section class="card chart-card">
        ${chartSvg(points, 'h', days, 'Horas de sueño por noche')}
        <div class="tip" hidden></div>
      </section>`;
  }

  const allSl = openSections.has('sueno-lista');
  const list = db.sleep.slice().reverse().slice(0, allSl ? undefined : 7).map(e => `
    <div class="prog-row">
      <span class="muted">${bwDate(e.date)}</span>
      <span class="bw-right">${fmtH(e.h)}
        <button class="icon small danger" data-action="del-sleep" data-date="${e.date}" aria-label="Borrar registro">${TRASH_ICON}</button>
      </span>
    </div>`).join('');

  return `${header('Sueño', { back: true, sub: 'Horas que dormiste cada noche' })}
    ${form}
    ${rangeButtons(RANGES, sleepRange, 'sl')}
    ${body}
    ${list ? `<h2>Registros</h2><section class="card">${list}</section>${moreBtn('sueno-lista', db.sleep.length)}` : ''}`;
}

function viewProgressExercise(id) {
  const rows = historyFor(id);
  if (!rows.length) { location.replace('#/progreso'); return ''; }
  const name = rows[0].ex.name;
  const days = EX_RANGES.find(r => r[0] === progressRange)[2];
  // Rutinas donde lo hiciste: si son varias, se puede ver cada una por separado (al principio o al final de la rutina rindes distinto)
  if (progressRid.ex !== id) progressRid = { ex: id, r: '' };
  const rids = new Map();
  for (const { w } of rows) if (!rids.has(ridKey(w))) rids.set(ridKey(w), (db.routines.find(r => r.id === w.routineId) || {}).name || w.routineName || 'Sin rutina');
  if (!rids.has(progressRid.r)) progressRid.r = '';
  const rid = progressRid.r;
  // Máquina o polea en varios gimnasios: el gráfico de uno a la vez (cada máquina pesa distinto)
  const gyms = gymSplitEx(id, rows[0].ex) ? [...new Set(rows.map(r => gymOf(r.w)))] : [];
  if (progressGym.ex !== id) progressGym = { ex: id, g: gyms.includes(curGym()) ? curGym() : gyms[0] || '' };
  const gym = gyms.length > 1 ? progressGym.g : '';
  // Otra máquina igual (2 pec decks…): el gráfico de una a la vez, partiendo por la principal
  const machs = [...new Set(rows.map(r => r.ex.machine || ''))];
  if (progressMach.ex !== id || !machs.includes(progressMach.m)) progressMach = { ex: id, m: machs.includes('') ? '' : machs[0] };
  const mach = machs.length > 1 ? progressMach.m : null;
  const { unit, points } = progressPoints(id, days, rid, gym, mach);
  chart = null;

  const range = rangeButtons(EX_RANGES, progressRange, 'ex') + (rids.size > 1 ? `<div class="prog-rids" role="group" aria-label="Rutina">
      ${[['', 'Todas'], ...rids].map(([k, n]) => `<button class="chip toggle ${rid === k ? 'on' : ''}" data-action="prog-rid" data-r="${esc(k)}" aria-pressed="${rid === k}">${esc(n)}</button>`).join('')}</div>` : '')
    + (machs.length > 1 ? `<div class="prog-rids" role="group" aria-label="Máquina">
      ${machs.map(k => `<button class="chip toggle ${mach === k ? 'on' : ''}" data-action="prog-mach" data-m="${esc(k)}" aria-pressed="${mach === k}">${esc(k ? machineName(id, k) : 'Principal')}</button>`).join('')}</div>` : '')
    + (gyms.length > 1 ? `<div class="prog-rids" role="group" aria-label="Gimnasio">
      ${gyms.map(k => `<button class="chip toggle ${gym === k ? 'on' : ''}" data-action="prog-gym" data-g="${esc(k)}" aria-pressed="${gym === k}">${esc(gymName(k))}</button>`).join('')}</div>` : '');
  const bwEx = isBwEx({ exerciseId: id, bw: rows[0].ex.bw });
  const sub = bwEx ? 'Lastre máximo estimado' : 'Tu fuerza estimada (1RM)';
  const gidOf = () => (guideFor(name, (rows.find(r => r.ex.guide) || { ex: {} }).ex.guide) || {}).id;

  if (!points.length) {
    return `${header(name, { back: true, sub })}${range}
      <p class="empty">${rows.some(r => Date.parse(r.w.date) >= Date.now() - days * 864e5) ? 'En este período no tiene peso anotado, así que no hay gráfico de fuerza.'
        : `No entrenaste este ejercicio en este período${rows.some(r => r.ex.sets.some(s => s.w != null)) ? '' : ' (o no tiene peso anotado)'}.`}</p>
      ${strengthCard(gidOf(), { unit: rows[0].ex.unit, rows, days })}`;
  }

  const max = points.reduce((a, p) => (p.y > a.y ? p : a));
  const first = points[0], last = points[points.length - 1];
  const diff = round1(last.y - first.y);
  const stats = `<div class="stats">
    <div class="stat"><span class="muted">${bwEx ? 'Mejor lastre del período' : `Mejor 1RM ${infoBtn('rm')}`}</span><strong>${bwEx ? '+' : ''}${fmtNum(max.y)} ${unit}</strong><span class="muted">${fmtDate(max.date)}</span></div>
    ${points.length > 1 ? `<div class="stat"><span class="muted">Cambio</span><strong>${diff > 0 ? '+' : ''}${fmtNum(diff)} ${unit}</strong><span class="muted">desde ${fmtDate(first.date)}</span></div>` : ''}
  </div>${bwEx ? '' : infoBox('rm')}`;

  const table = points.slice().reverse().map(p => `
    <div class="prog-row"><span class="muted">${fmtDate(p.date)}${rids.size > 1 && !rid ? `<br><span class="small">${esc(p.rname)}</span>` : ''}</span><span>${setText(p.set, p.set.unit)} <span class="muted">→ ${bwEx ? '+' : ''}${fmtNum(p.y)} ${unit}</span></span></div>`).join('');

  return `${header(name, { back: true, sub })}
    ${range}
    ${stats}
    <section class="card chart-card">
      ${chartSvg(points, unit, days, sub)}
      <div class="tip" hidden></div>
    </section>
    <p class="muted hint">${bwEx
      ? 'Es el lastre máximo que podrías levantar 1 vez, calculado con la 1ª serie y tu peso de ese día.<br>Ej: pesando 90 kg, 30 kg × 7 ≈ +54 kg de lastre'
      : 'Es una estimación del peso máximo que podrías levantar, calculada con la 1ª serie.<br>Ej: 100 kg × 8 con RIR 2 ≈ 133 kg'}</p>
    ${strengthCard(gidOf(), { rm: max.y, unit, rows, days })}
    ${bwEx ? '' : `<h2>Tabla de cargas</h2>
    <section class="card stats-card">${rmTable(max.y, unit)}
      <p class="muted small" style="margin:6px 0 8px">Con tu mejor 1RM del período (${fmtNum(max.y)} ${unitShort(unit)}): cuánto podrías mover para cada cantidad de repeticiones.</p></section>`}
    <h2>Sesiones</h2>
    <section class="card">${table}</section>`;
}

// Tooltip: al pasar o tocar el gráfico se marca la sesión más cercana
function showChartTip(e) {
  const svg = e.target.closest('svg.chart');
  if (!svg || !chart) return;
  const box = svg.getBoundingClientRect();
  const px = ((e.clientX - box.left) / box.width) * chart.W;
  const k = chart.points.reduce((best, p, i) => (Math.abs(p.x - px) < Math.abs(chart.points[best].x - px) ? i : best), 0);
  const p = chart.points[k];
  const cross = svg.querySelector('.cross');
  cross.setAttribute('x1', p.x); cross.setAttribute('x2', p.x); cross.setAttribute('visibility', 'visible');
  svg.querySelectorAll('.dot').forEach(d => d.setAttribute('r', +d.dataset.k === k ? 6 : d.dataset.r));
  const tip = svg.parentElement.querySelector('.tip');
  tip.innerHTML = `<span class="muted">${fmtDate(p.date)}</span><strong>${p.tip}</strong>`;
  tip.hidden = false;
  const left = (p.x / chart.W) * box.width, half = tip.offsetWidth / 2;
  tip.style.left = `${Math.min(Math.max(left, half + 4), box.width - half - 4)}px`;
  tip.style.top = `${(p.yPx / chart.H) * box.height - 12}px`;
}
$app.addEventListener('pointermove', e => { if (e.target.closest('svg.chart')) showChartTip(e); });
$app.addEventListener('pointerdown', e => { if (e.target.closest('svg.chart')) showChartTip(e); });
$app.addEventListener('pointerleave', e => {
  if (e.pointerType !== 'mouse') return;
  const svg = $app.querySelector('svg.chart');
  if (!svg) return;
  svg.querySelector('.cross').setAttribute('visibility', 'hidden');
  svg.querySelectorAll('.dot').forEach(d => d.setAttribute('r', d.dataset.r));
  svg.parentElement.querySelector('.tip').hidden = true;
}, true);

function viewExercise(id) {
  const rows = historyFor(id);
  if (!rows.length) { location.replace('#/historial'); return ''; }
  const name = rows[0].ex.name;
  const blocks = rows.map(({ w, ex }) => `
    <section class="card">
      <div class="ex-head"><strong>${fmtDate(w.date)}</strong><span class="muted">${esc(w.routineName)}</span></div>
      ${setsChips(ex)}
    </section>`).join('');
  return `${header(name, { back: true, sub: plural(rows.length, 'sesión', 'sesiones') })}
    <a class="btn block center" href="#/progreso/${encodeURIComponent(id)}" style="margin:0 0 12px">📈 Ver gráfico de progreso</a>
    ${blocks}`;
}

// ---------- Render / navegación ----------
function render() {
  const [screen, arg = ''] = routeParts();
  const authScreen = screen === 'login' || screen === 'registro';
  if (inApp) { $app.innerHTML = viewInApp(); $tabs.hidden = true; return; }
  if (handoffCode) { $app.innerHTML = viewHandoff(); $tabs.hidden = true; return; }

  // Sin sesión: solo pantallas de acceso. Cargando o con error: pantalla de estado.
  if (status !== 'ready') {
    $app.innerHTML = status === 'signed-out' ? viewAuth(screen === 'registro' ? 'registro' : 'login') : viewStatus();
    $tabs.hidden = true;
    return;
  }
  if (authScreen) { location.replace('#/'); return; }
  // Viendo a un atleta: Social, Cuenta, etc. vuelven a tus datos; entrenar o editar sus entrenos no se puede
  if (viewing && !VIEW_OK.includes(screen)) {
    if (VIEW_EXIT.includes(screen)) exitViewing();
    else { notice(viewOnlyMsg()); history.back(); return; }
  }

  if (screen !== 'editar') editBuf = null;
  else if (!editBuf || editBuf.editOf !== arg) editBuf = makeEditBuf(arg);
  if (screen !== 'rutina') { altEdit = null; editReturn = false; }
  if (screen !== 'sesion' || arg !== justFinished) justFinished = null;
  if (screen !== 'chat') { attach = null; editingMsg = null; selectedMsg = null; }
  if (screen !== 'agua') waterEditing = null;
  if (screen !== 'peso') goalEditing = false;
  if (screen !== 'rutina') openEx = null;
  if (screen !== 'rutinas') routineSort = false;
  if (screen !== 'perfil' && photoEdit) { URL.revokeObjectURL(photoEdit.src); photoEdit = null; }
  if (screen !== 'perfil') photoView = false;
  if (screen !== 'fotos') { closeProgressNew(); progOpen = null; }
  const hadModal = !!guidePick || guideView != null || exploreOpen;
  if (screen !== 'entrenar' && screen !== 'editar') guideView = null;
  if (exploreFor === 'entreno' ? screen !== 'entrenar' && screen !== 'editar' : screen !== 'rutina') { exploreOpen = false; exploreView = null; }
  if (screen !== 'rutina' && screen !== 'entrenar' && screen !== 'editar') guidePick = null;
  if (hadModal && !guidePick && guideView == null && !exploreOpen) modalPushed = false;   // se cerró por salir de la pantalla
  if (screen !== 'nutricion') extraMode = null;
  if (screen !== 'chat' && screen !== 'perfil') closeMessages();   // el perfil muestra lo compartido en el chat

  let html, tab = null;
  switch (screen) {
    case 'rutina': html = viewRoutine(); break;
    case 'entrenar':
    case 'editar': html = viewWorkout(); break;
    case 'historial': html = viewHistory(); tab = 'historial'; break;
    case 'progreso':
      html = arg ? viewProgressExercise(decodeURIComponent(arg)) : viewProgress();
      tab = arg ? null : 'progreso';
      break;
    case 'sesion': html = viewSession(arg); break;
    case 'ejercicio': html = viewExercise(decodeURIComponent(arg)); break;
    case 'cuenta': html = viewAccount(); break;
    case 'estadisticas': html = viewStats(); break;
    case 'eliminar-cuenta': html = viewDeleteAccount(); break;
    case 'agua': html = viewWater(); break;
    case 'rutinas': html = viewHome(); tab = 'rutinas'; break;
    case 'peso': html = viewBodyweight(); break;
    case 'sueno': html = viewSleep(); break;
    case 'objetivo': html = viewTarget(); break;
    case 'nutricion': html = viewNutrition(arg); break;
    case 'alimento': html = viewFoodForm(arg, routeParts()[2]); break;
    case 'dieta': if (itemSwap && itemSwap.diet !== arg) itemSwap = null; html = viewDietEditor(arg); break;
    case 'compras': html = viewShopping(); break;
    case 'social': html = viewSocial(); break;
    case 'alumnos': html = viewStudents(); break;
    case 'coach': html = viewMyCoach(); break;
    case 'asignar': html = viewAssign(); break;
    case 'planes': html = viewPlans(); break;
    case 'checkin': html = viewCheckin(); break;
    case 'gymbro': html = viewAddGymbro(); break;
    case 'chat': html = viewChat(arg); break;
    case 'ia': html = viewAiCoach(); break;
    case 'perfil': html = viewProfile(arg); break;
    case 'privacidad': html = viewPrivacy(); break;
    case 'plan': location.replace(activeProgram() ? `#/miprograma/${activeProgram().id}` : '#/programas'); return;   // antes: pantalla Mi plan
    case 'grasa': html = viewBodyFat(); break;
    case 'pliegues': html = viewSkinfolds(); break;
    case 'programas': html = viewPrograms(); tab = 'programas'; break;
    case 'ejercicios': location.replace('#/rutinas'); return;   // antes: pestaña Ejercicios (ahora está al editar una rutina)
    case 'miprograma': html = viewMyProgram(arg); break;
    case 'listos': html = viewReadyPrograms(); break;
    case 'rutinas-listas': html = viewReadyRoutines(); break;
    case 'programa': html = viewProgram(arg); break;
    case 'medidas': html = viewMeasures(); break;
    case 'fotos': html = viewProgressPhotos(); break;
    default: html = viewHub();   // Inicio: sin pestañas
  }
  const stepsLeft = $app.querySelector('.steps')?.scrollLeft;   // fila de ejercicios del entrenamiento
  const tip = viewing ? '' : tipHtml(screen, arg);
  if (tip) {
    let at = html.indexOf('</header>') + '</header>'.length;
    const tabsAt = html.indexOf('<div class="range" role="tablist">', at);
    if (tabsAt >= 0 && !html.slice(at, tabsAt).trim()) at = html.indexOf('</div>', tabsAt) + '</div>'.length;
    html = html.slice(0, at) + tip + html.slice(at);
  }
  if (!viewing && !['entrenar', 'editar', 'chat'].includes(screen)) maybeAskSleep();
  if (sleepAsk && !tourOpen && !viewing && !['entrenar', 'editar', 'chat'].includes(screen)) html += sleepModal();
  if (shareSheet && shareSheet.at !== location.hash) shareSheet = null;   // cambiaste de pantalla
  if (shareSheet && !viewing) html += shareSheetHtml();
  if (tourOpen) html += tourHtml();
  if (viewing && screen !== 'chat') html = viewBarHtml() + html;
  document.body.classList.toggle('viewing', !!viewing && screen !== 'chat');
  document.body.classList.toggle('viewing-chat', !!viewing && screen === 'chat');   // su chat: sin enviar tus rutinas o dietas
  $app.innerHTML = html;
  if (viewing && screen !== 'chat') document.body.style.setProperty('--viewbar', `${$app.querySelector('.view-bar').offsetHeight}px`);   // el título queda bajo la barra azul
  // Viendo a un atleta: fuera del editor de rutinas solo se mira (los buscadores sí funcionan)
  if (viewing && screen !== 'chat') povTexts();
  if (viewing && !['rutina', 'rutinas', 'miprograma', 'dieta', 'objetivo', 'chat'].includes(screen)) {
    $app.querySelectorAll('#app input, #app select, #app textarea').forEach(x => {
      if (x.type === 'search' || /(-search|-q)$/.test(x.dataset.bind || '') || x.closest('[data-form="coach-comment"]')) return;
      x.disabled = true;
    });
  }
  const steps = $app.querySelector('.steps');
  if (steps) {
    const chip = steps.querySelector('.step.on');
    if (stepsLeft != null) steps.scrollLeft = stepsLeft;
    else if (chip) steps.scrollLeft = chip.offsetLeft - (steps.clientWidth - chip.offsetWidth) / 2;
  }
  const NAV = {
    rutinas: 'entreno', rutina: 'entreno', programas: 'entreno', miprograma: 'entreno', listos: 'entreno', programa: 'entreno', 'rutinas-listas': 'entreno',
    historial: 'entreno', sesion: 'entreno', progreso: 'entreno', ejercicio: 'entreno',
    nutricion: 'nutricion', alimento: 'nutricion', dieta: 'nutricion', objetivo: 'nutricion', compras: 'nutricion',
    peso: 'cuerpo', grasa: 'cuerpo', pliegues: 'cuerpo', medidas: 'cuerpo', fotos: 'cuerpo',
    social: 'inicio', gymbro: 'inicio', alumnos: 'inicio', coach: 'inicio', asignar: 'inicio', planes: 'inicio',
    perfil: arg === 'yo' ? 'perfil' : 'inicio', privacidad: 'perfil', cuenta: 'perfil', estadisticas: 'perfil', 'eliminar-cuenta': 'perfil',
  };
  tab = ['entrenar', 'editar', 'chat', 'ia'].includes(screen) ? null : NAV[screen] || 'inicio';
  $tabs.hidden = !tab;
  $tabs.querySelectorAll('a').forEach(a => { a.classList.toggle('active', a.dataset.tab === tab); a.toggleAttribute('aria-current', a.dataset.tab === tab); });
  if (screen === 'progreso' && !arg && progressQuery) filterProgress();
  if (screen === 'nutricion' && arg === 'alimentos' && foodQuery) filterFoods();   // al volver, mantiene la búsqueda aplicada
  if (screen === 'gymbro') ensureInvite();
  if (screen === 'alumnos' && coachOn()) ensureCoachCode();
  if (screen === 'chat' || screen === 'ia') scrollChatBottom();
  paintTimer();
  paintQuiz();
  // Animación de técnica (si la guía abierta tiene una)
  const anim = $app.querySelector('.guide-anim');
  if (anim) mountAnim(anim, anim.dataset.anim);
}

const go = hash => { location.hash = hash; };

// Al volver atrás, la pantalla queda donde la dejaste; al entrar a una pantalla nueva, parte arriba
const scrollPos = new Map(), visited = [location.hash];
window.addEventListener('scroll', () => scrollPos.set(visited[visited.length - 1], window.scrollY), { passive: true });
window.addEventListener('hashchange', () => {
  hideToast();
  const back = visited.length > 1 && visited[visited.length - 2] === location.hash;
  if (back) visited.pop(); else visited.push(location.hash);
  render();
  window.scrollTo(0, back ? scrollPos.get(location.hash) || 0 : 0);
});

// Pantalla "de arriba" de cada pantalla (para volver cuando no hay historial)
function parentRoute() {
  const [screen, arg] = routeParts();
  return {
    rutina: '#/rutinas', plan: '#/rutinas', editar: '#/historial', sesion: '#/historial',
    progreso: arg ? '#/progreso' : '#/', ejercicio: '#/progreso',
    listos: '#/programas', programa: '#/listos', miprograma: '#/programas',
    alimento: '#/nutricion/alimentos', dieta: '#/nutricion/dietas', objetivo: '#/nutricion/dietas',
    chat: '#/social', gymbro: '#/social', perfil: '#/social', privacidad: '#/perfil/yo', pliegues: '#/grasa',
    cuenta: arg ? '#/cuenta' : '#/',
  }[screen] || '#/';
}
// Volver atrás. Si no hay pantalla anterior (ej. la app se reabrió directo en el entrenamiento),
// va a la pantalla de arriba en vez de quedarse sin hacer nada.
function goBack() {
  const fallback = parentRoute();
  let moved = false;
  const onPop = () => { moved = true; };
  window.addEventListener('popstate', onPop, { once: true });
  history.back();
  setTimeout(() => {
    window.removeEventListener('popstate', onPop);
    if (!moved) location.replace(fallback);
  }, 350);
}

// Bienvenida: deslizar a la izquierda avanza, a la derecha vuelve
let tourTouch = null;
$app.addEventListener('touchstart', e => { tourTouch = e.target.closest('.tour') ? e.touches[0].clientX : null; }, { passive: true });
$app.addEventListener('touchend', e => {
  if (tourTouch == null || !tourOpen) return;
  const dx = e.changedTouches[0].clientX - tourTouch;
  tourTouch = null;
  if (Math.abs(dx) < 50) return;
  const next = Math.min(Math.max(tourStep + (dx < 0 ? 1 : -1), 0), TOUR.length - 1);
  if (next !== tourStep) { tourStep = next; render(); }
});

// Deslizar a la derecha = volver (lo mismo que la flecha ‹ de arriba).
// No cuenta si empiezas en una casilla, un gráfico, un video o una fila que se desliza de lado, ni con una ventana abierta
let swipe = null;
const $swipeHint = document.createElement('div');
$swipeHint.className = 'swipe-hint'; $swipeHint.textContent = '‹'; $swipeHint.setAttribute('aria-hidden', 'true');
document.body.appendChild($swipeHint);
const swipeBackBtn = () => $app.querySelector('header.bar [data-action="back"], header.bar a.home');
const scrollsX = el => {
  for (; el && el !== $app; el = el.parentElement) if (el.scrollWidth > el.clientWidth + 2 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
  return false;
};
const swipeHint = dx => { const k = Math.max(0, Math.min(1, (dx - 20) / 60)); $swipeHint.style.opacity = k; $swipeHint.style.transform = `translate(${-44 + 56 * k}px, -50%)`; };
document.addEventListener('touchstart', e => {
  swipe = null;
  if (e.touches.length !== 1 || tourOpen || document.querySelector('.modal-back') || !swipeBackBtn()) return;
  const t = e.target;
  if (!$app.contains(t) || t.closest('input, textarea, select, video, svg.chart, [contenteditable]') || scrollsX(t)) return;
  swipe = { x: e.touches[0].clientX, y: e.touches[0].clientY, at: Date.now(), hash: location.hash };
}, { passive: true });
document.addEventListener('touchmove', e => {
  if (!swipe) return;
  const dx = e.touches[0].clientX - swipe.x, dy = e.touches[0].clientY - swipe.y;
  if (Math.abs(dy) > 30 && Math.abs(dy) > dx) { swipe = null; swipeHint(0); return; }   // estás bajando o subiendo
  swipeHint(dx);
}, { passive: true });
document.addEventListener('touchend', e => {
  const sw = swipe; swipe = null; swipeHint(0);
  if (!sw || location.hash !== sw.hash) return;   // el teléfono ya volvió con su propio gesto
  const dx = e.changedTouches[0].clientX - sw.x, dy = e.changedTouches[0].clientY - sw.y;
  if (dx > 80 && Math.abs(dy) < dx * 0.5 && Date.now() - sw.at < 800) { const b = swipeBackBtn(); if (b) b.click(); }
});
document.addEventListener('touchcancel', () => { swipe = null; swipeHint(0); });

// ---------- Avisos y confirmaciones ----------
// Reemplazan a alert() y confirm() del navegador (que en el teléfono muestran "simondesol.github.io dice…").
// Van fuera de #app para que un render() no los borre. Uno a la vez: si llega otro, espera su turno.
const $dialog = document.createElement('div');
$dialog.className = 'dlg-wrap';
$dialog.hidden = true;
document.body.appendChild($dialog);
let dlgQueue = Promise.resolve();
function dialog(msg, { ok = 'Aceptar', cancel = null, danger = false } = {}) {
  const run = () => new Promise(resolve => {
    $dialog.innerHTML = `<div class="modal-back"></div>
      <section class="modal card dlg" role="alertdialog" aria-modal="true"><p class="dlg-msg"></p>
        <div class="dlg-btns">${cancel ? `<button class="btn" data-r="0">${esc(cancel)}</button>` : ''}<button class="btn ${danger ? 'dlg-danger' : 'primary'}" data-r="1">${esc(ok)}</button></div>
      </section>`;
    $dialog.querySelector('.dlg-msg').textContent = msg;
    $dialog.hidden = false;
    const key = e => { if (e.key === 'Escape') done(false); };
    const done = r => { $dialog.hidden = true; $dialog.innerHTML = ''; $dialog.onclick = null; document.removeEventListener('keydown', key); resolve(r); };
    $dialog.onclick = e => {
      const b = e.target.closest('[data-r]');
      if (b) done(b.dataset.r === '1');
      else if (e.target.classList.contains('modal-back')) done(false);
    };
    document.addEventListener('keydown', key);
    $dialog.querySelector('[data-r="1"]').focus({ preventScroll: true });
  });
  const pr = dlgQueue.then(run);
  dlgQueue = pr.catch(() => {});
  return pr;
}
// Aviso con un solo botón (no hace falta esperarlo)
const notice = msg => dialog(msg);
// Pregunta Sí/No: el botón dice lo que va a pasar ("Eliminar", "Descartar"…); lo que borra va en rojo
function ask(msg, okLabel) {
  const m = /^¿(Eliminar|Borrar|Descartar|Quitar|Cerrar sesión|Agregar|Usar|Dejar de usar)/.exec(msg);
  const danger = !!m && /^(Eliminar|Borrar|Descartar|Quitar|Cerrar sesión)$/.test(m[1]);
  return dialog(msg, { ok: okLabel || (m ? m[1] : 'Aceptar'), cancel: 'Cancelar', danger });
}

// ---------- Aviso con "Deshacer" ----------
const $toast = document.createElement('div');
$toast.className = 'toast';
$toast.hidden = true;
document.body.appendChild($toast);
let undoFn = null, toastTimer = null;

function showUndo(text, fn) {
  undoFn = fn;
  $toast.innerHTML = `<span>${esc(text)}</span><button class="btn ghost" data-undo>Deshacer</button>`;
  $toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, 5000);
}
// Borrar al tiro con "Deshacer": restore() lo deja como estaba. wait: si la pantalla cambia al borrar, el aviso sale después
function undoDel(text, restore, wait = 0) {
  const f = () => showUndo(text, () => { restore(); save(); render(); });
  if (wait) setTimeout(f, wait); else f();
}
// Aviso corto sin "Deshacer"
function showNote(text) {
  undoFn = null;
  $toast.innerHTML = `<span>${esc(text)}</span>`;
  $toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, 5000);
}
function hideToast() {
  $toast.hidden = true;
  undoFn = null;
  clearTimeout(toastTimer);
}
$toast.addEventListener('click', e => {
  if (e.target.closest('[data-undo]') && undoFn) undoFn();
  hideToast();
});

// ---------- Entrenamiento ----------
// Firma de la rutina (para saber si la editaste con el entreno en curso)
const routineSig = r => { const t = stable(r.exercises); let h = 0; for (let k = 0; k < t.length; k++) h = (h * 31 + t.charCodeAt(k)) | 0; return String(h); };
const draftEx = (ex, last, rid, gym = curGym()) => progDraft({
  exerciseId: ex.id, name: ex.name, unit: ex.unit, rest: ex.rest || 0, rir: !!ex.rir, ...planFields(ex),
  ...(last ? { ssNext: false } : {}),   // el último no se une con nada
  sets: prefillSets(lastFor(ex.id, db.workouts.length, rid, gym), ex.rir, ex.goalSets),
}, ex);
// Editaste la rutina del entreno en curso: el entreno toma los cambios sin perder lo que ya anotaste
function syncDraftRoutine() {
  const d = db.draft;
  if (!d || !d.routineId || d.free) return;
  const r = db.routines.find(x => x.id === d.routineId);
  if (!r) return;
  const sig = routineSig(r);
  if (d.rsig === sig) return;
  const first = d.rsig == null; d.rsig = sig;
  if (first) return;   // entreno empezado con la versión anterior de la app
  const used = s => typedSet(s) || (s.rir !== '' && s.rir != null);
  const posId = (d.exercises[d.pos || 0] || {}).exerciseId, timerId = d.timer ? (d.exercises[d.timer.i] || {}).exerciseId : null;
  const old = new Map(d.exercises.map(e => [e.swapOf || e.exerciseId, e])), lastK = r.exercises.length - 1;
  const out = r.exercises.map((ex0, k) => {
    const o = old.get(ex0.id), ap = o && o.swapOf ? altPlan(ex0, o.exerciseId) : null;
    const ex = ap ? { ...ap, ssNext: ex0.ssNext } : ex0, fresh = draftEx(ex, k === lastK, r.id, draftGym(d));
    if (!o) return fresh;
    let sets = o.sets;
    if (fresh.progAt != null || o.progAt != null) {   // con progresión: las series que no anotaste toman la sesión nueva
      sets = fresh.sets.map((x, j) => (o.sets[j] && used(o.sets[j]) ? o.sets[j] : x));
      o.sets.slice(fresh.sets.length).forEach(x => { if (used(x)) sets.push(x); });
    } else if ((o.goalSets || 0) !== (ex.goalSets || 0) && ex.goalSets) {   // cambió el número de series
      sets = [...sets];
      while (sets.length < ex.goalSets) sets.push(fresh.sets[sets.length] || nextSet(sets, ex.rir));
      while (sets.length > ex.goalSets && !used(sets[sets.length - 1])) sets.pop();
    }
    if (ex.rir && !o.rir) sets = sets.map(x => ({ rir: '', ...x }));
    const { sets: _, ...plan } = fresh;
    const keep = { ...(o.swapOf ? { exerciseId: o.exerciseId, name: o.name, unit: o.unit, swapOf: o.swapOf, ...(o.guide ? { guide: o.guide } : {}) } : {}), ...(o.machine ? { machine: o.machine } : {}) };
    return { ...plan, ...keep, sets };
  });
  // Los que sacaste de la rutina: se quedan si ya anotaste algo (o si los agregaste mientras entrenabas)
  d.exercises.forEach((e, k) => {
    if (r.exercises.some(x => x.id === (e.swapOf || e.exerciseId)) || !(e.extra || touchedEx(e))) return;
    out.splice(Math.min(k, out.length), 0, { ...e, extra: true, ssNext: false });
  });
  d.exercises = out;
  const at = id => out.findIndex(e => e.exerciseId === id);
  d.pos = Math.max(0, Math.min(posId != null && at(posId) >= 0 ? at(posId) : d.pos || 0, out.length - 1));
  if (d.timer) { const t = timerId != null ? at(timerId) : -1; if (t >= 0) d.timer.i = t; else d.timer = null; }
}
// Vuelta de una pausa: 14 días o más sin entrenar. Los 3 entrenos siguientes: los ejercicios que no hiciste desde la pausa
// traen pesos de referencia 15% más bajos, y nada se compara con tus marcas (como la semana de descarga)
const PAUSE_DAYS = 14, COMEBACK_N = 3;
const comebackOn = () => !!(db.body.comeback && db.body.comeback.left > 0);
async function maybeComeback() {
  if (viewing || deloadOn() || comebackOn()) return;
  let last = null;
  for (let k = db.workouts.length - 1; k >= 0 && !last; k--) if (!db.workouts[k].deload) last = db.workouts[k].date;
  if (!last || db.body.comebackAsked === last) return;
  const days = Math.floor((Date.now() - Date.parse(last)) / 864e5);
  if (days < PAUSE_DAYS) return;
  db.body.comebackAsked = last;   // se pregunta una sola vez por pausa
  const yes = await dialog(`Llevas ${days >= 21 ? plural(Math.floor(days / 7), 'semana') : plural(days, 'día')} sin entrenar. ¿Vuelves de una pausa?\n\nLos próximos ${COMEBACK_N} entrenos te sugiero pesos un 15% más bajos y no se comparan con tus marcas, para que vuelvas de a poco.`,
    { ok: 'Sí, volver de a poco', cancel: 'No' });
  if (yes) db.body.comeback = { left: COMEBACK_N, since: last };
  save();
}
const cutW = (v, unit, k) => {
  const n = num(v);
  if (n == null || n <= 0) return v;
  if (unit === 'placas') return toField(Math.max(1, Math.floor(n * k)));
  const step = unit === 'lb' ? (n >= 40 ? 5 : 1) : n >= 20 ? 2.5 : 0.5;
  return toField(Math.round((n * k) / step) * step);
};
// Un ejercicio del entreno de vuelta: si lo último que tienes es de antes de la pausa, 15% menos
function comebackEx(d, ex) {
  const cb = db.body.comeback, pv = lastFor(ex.exerciseId, db.workouts.length, null, draftGym(d));
  if (!cb || !pv || pv.date > cb.since) return;
  for (const st of ex.sets) {
    if (st.pw !== undefined) st.pw = cutW(st.pw, ex.unit, 0.85);
    for (const x of st.drops || []) if (x.pw !== undefined) x.pw = cutW(x.pw, ex.unit, 0.85);
  }
}
function comebackDraft(d) {
  d.comeback = COMEBACK_N - db.body.comeback.left + 1;   // entreno n.º 1, 2 o 3 de la vuelta
  for (const ex of d.exercises) comebackEx(d, ex);
}

function startWorkout(r) {
  db.draft = {
    routineId: r.id,
    routineName: r.name,
    start: new Date().toISOString(),
    timer: null,
    rsig: routineSig(r),
    gym: curGym(),
    exercises: r.exercises.map((ex, k) => draftEx(ex, k === r.exercises.length - 1, r.id, curGym())),
  };
  if (deloadOn()) deloadDraft(db.draft);
  else if (comebackOn()) comebackDraft(db.draft);
  save();
  go('#/entrenar');
}

// Convierte las series escritas en números y quita las vacías
const touchedEx = ex => ex.sets.some(s => typedSet(s) || (s.rir !== '' && s.rir != null) || (s.drops || []).some(x => x.w !== '' || x.r !== ''));
const cleanExercises = d => d.exercises
  .filter(touchedEx)   // si no anotaste nada en un ejercicio, no se guarda (ni siquiera lo de la vez pasada)
  .map(ex => ({
    exerciseId: ex.exerciseId,
    name: ex.name,
    unit: ex.unit,
    ...(ex.rir ? { rir: true } : {}),
    ...(ex.bw ? { bw: true } : {}),
    ...(ex.guide && ex.guide !== 'none' ? { guide: ex.guide } : {}),   // su técnica: así se reconoce aunque lo saques de la rutina
    ...(ex.side ? { side: true } : {}),
    ...(ex.machine ? { machine: ex.machine } : {}),   // otra máquina igual (sin machine = la principal)
    // Serie sin peso ni repeticiones anotados = no la hiciste (no se guarda). Si anotaste uno, el otro sale de la vez pasada
    sets: ex.sets
      .filter(s => typedSet(s) && (!lastreEx(ex) || bwEff(s, true).r !== ''))
      .map(s => {
        const e = bwEff(s, lastreEx(ex));
        const set = { w: num(e.w), r: num(e.r) }; const rir = num(e.rir); if (ex.rir && rir != null) set.rir = rir;
        if (s.note && s.note.trim()) set.note = s.note.trim().slice(0, 140);   // nota de la serie
        if (s.video) set.video = s.video;   // video de técnica { path, at, title }
        if (ex.side) {   // r = izquierda, r2 = derecha
          const typed = v => v !== '' && v != null, tL = typed(s.r), tR = typed(s.r2);
          if (tL || tR) { set.r = tL ? num(s.r) : null; set.r2 = tR ? num(s.r2) : null; }
          else set.r2 = num(e.r2 != null && e.r2 !== '' ? e.r2 : e.r);
        }
        const drops = (s.drops || []).map(x => {
          const e = effSet(x), o = x.rp ? { w: set.w, r: num(e.r), rp: true } : { w: num(e.w), r: num(e.r) };
          if (ex.side) {
            const typed = v => v !== '' && v != null, tL = typed(x.r), tR = typed(x.r2);
            if (tL || tR) { o.r = tL ? num(x.r) : null; o.r2 = tR ? num(x.r2) : null; }
            else o.r2 = num(e.r2 != null && e.r2 !== '' ? e.r2 : e.r);
          }
          return o;
        }).filter(x => (x.rp ? x.r != null || x.r2 != null : x.w != null || x.r != null || x.r2 != null));
        if (drops.length) set.drops = drops;   // bajadas del dropset
        return set;
      })
      .filter(s => s.w != null || s.r != null || s.r2 != null),
  }))
  .filter(ex => ex.sets.length);

function finishWorkout() {
  const d = db.draft;
  const exercises = cleanExercises(d);
  if (!exercises.length) { notice('No hay series anotadas todavía.'); return; }
  setTimer(null);
  const id = uid();
  const durationSec = Math.max(0, Math.round((Date.now() - new Date(d.start).getTime()) / 1000));
  const w = { id, routineId: d.routineId, routineName: d.routineName, date: d.start, durationSec, exercises, ...(d.free ? { free: true } : {}), ...(d.deload ? { deload: true } : {}), ...(d.gym && d.gym !== GYM0 ? { gym: d.gym } : {}), ...(d.comeback ? { comeback: true } : {}) };
  db.workouts.push(w);
  if (pushState() === 'on' && pushPref('remind')) cloud.putPush(user.uid, { done: todayKey() }).catch(() => {});
  const recs = progAdvance(d, w);
  if (d.comeback && db.body.comeback) {   // un entreno menos de la vuelta
    db.body.comeback.left -= 1;
    if (db.body.comeback.left <= 0) delete db.body.comeback;
  }
  db.draft = null;
  save();
  announcePRs(w);
  justFinished = id;
  location.replace('#/sesion/' + id);
  const notes = progNotes; progNotes = [];
  if (recs.length || notes.length) setTimeout(async () => { if (notes.length) await notice(notes.join('\n\n')); if (recs.length) progAskBase(recs); }, 450);
}
let progNotes = [];   // avisos de la progresión con peso fijo (repetir sesión / subir el peso), al terminar el entreno
function progAdvance(d, w) {
  const r = !d.free && db.routines.find(x => x.id === d.routineId), recs = [];
  if (!r || d.deload) return recs;   // semana de descarga: la progresión espera
  for (const e of d.exercises) {
    if (e.progAt == null || e.swapOf) continue;
    const done = w.exercises.find(x => x.exerciseId === e.exerciseId), rex = r.exercises.find(x => x.id === e.exerciseId);
    if (!done || !rex || !rex.prog) continue;
    const steps = progSteps(rex), n = steps.length;
    if (!n) continue;
    const step = steps[e.progAt], need = step && step.kind === 'sets' ? step.sets.filter(x => x.fixed) : [];
    if (need.length) {   // peso fijo: avanzas solo si completaste todas las series con tu peso de trabajo
      if (d.comeback) continue;   // vuelta de una pausa: la progresión espera
      const fw = rex.prog.w > 0 ? rex.prog.w : 0, u = unitShort(rex.unit);
      const got = done.sets.filter(x => x.w != null && convertWeight(x.w, done.unit, rex.unit) >= fw - 0.01).map(x => repsMin(x) || 0).sort((a, b) => b - a);
      const ok = need.map(x => x.r).sort((a, b) => b - a).every((r, j) => (got[j] || 0) >= r);
      if (!ok) { progNotes.push(`${rex.name}: no completaste las ${plural(need.length, 'serie')} de ${need[0].r}${fw ? ` con ${fmtNum(fw)} ${u}` : ''}. La próxima vez repites esta sesión.`); continue; }
      if (e.progAt + 1 >= n) {
        rex.prog.pos = 0;
        if (fw) { rex.prog.w = round1(fw + progInc(rex)); progNotes.push(`¡Terminaste la progresión de ${rex.name}! Partes de nuevo desde la primera sesión con ${fmtNum(rex.prog.w)} ${u} (antes ${fmtNum(fw)} ${u}).`); }
      } else rex.prog.pos = e.progAt + 1;
      continue;
    }
    rex.prog.pos = (e.progAt + 1) % n;
    if (e.progRecord && rex.unit !== 'placas') {
      const best = Math.max(...done.sets.filter(x => x.w != null && x.r != null).map(x => e1rmEx(done, x, w.date)));
      if (best > 0 && best > (rex.prog.base || 0) + 0.05) recs.push({ rid: r.id, id: rex.id, best: round1(best) });
    }
  }
  return recs;
}
async function progAskBase(recs) {
  for (const x of recs) {
    const r = db.routines.find(y => y.id === x.rid), rex = r && r.exercises.find(y => y.id === x.id);
    if (!rex || !rex.prog) continue;
    const u = unitShort(rex.unit);
    if (await ask(`¡Récord en ${rex.name}! Tu 1RM estimado de hoy es ${fmtNum(x.best)} ${u}${rex.prog.base ? ` (antes ${fmtNum(rex.prog.base)} ${u})` : ''}.

¿Usarlo como tu nuevo 1RM base? Los pesos de la progresión se calculan con él.`, 'Sí, actualizar')) {
      rex.prog.base = x.best;
      save(); render();
    }
  }
}

// Entreno libre → rutina: mismos ejercicios (mismo historial) y sus series como objetivo
function saveFreeAsRoutine(id, title) {
  const w = db.workouts.find(x => x.id === id);
  if (!w) return;
  const rests = new Map();
  for (const r of db.routines) for (const ex of r.exercises) if (ex.rest && !rests.has(ex.id)) rests.set(ex.id, ex.rest);
  const r = {
    id: uid(), name: uniqueRoutineName(title),
    exercises: w.exercises.map(ex => ({
      id: ex.exerciseId, name: ex.name, unit: ex.unit, rest: rests.get(ex.exerciseId) || FREE_REST, goalSets: ex.sets.length,
      ...(ex.rir ? { rir: true } : {}), ...(ex.bw ? { bw: true } : {}),
    })),
  };
  const before = { routineId: w.routineId, routineName: w.routineName };
  db.routines.push(r);
  w.routineId = r.id;
  w.routineName = r.name;
  save();
  go('#/rutinas');
  setTimeout(() => showUndo(`Rutina "${r.name}" guardada`, () => {
    db.routines = db.routines.filter(x => x !== r);
    Object.assign(w, before);
    save(); render();
  }), 100);
}

function makeEditBuf(id) {
  const w = db.workouts.find(x => x.id === id);
  if (!w) return null;
  return {
    editOf: w.id,
    ...(w.deload ? { deload: true } : {}),
    ...(w.gym ? { gym: w.gym } : {}),
    ...(w.comeback ? { comeback: true } : {}),
    routineId: w.routineId,
    routineName: w.routineName,
    start: w.date,
    exercises: w.exercises.map(ex => ({
      exerciseId: ex.exerciseId, name: ex.name, unit: ex.unit, rest: 0,
      rir: !!ex.rir, ...(ex.bw ? { bw: true } : {}), ...(ex.side ? { side: true } : {}), ...(ex.guide ? { guide: ex.guide } : {}), ...(ex.machine ? { machine: ex.machine } : {}),
      sets: ex.sets.map(s => ({
        w: toField(s.w), r: toField(s.r), ...(isSideSet(s) ? { r2: toField(s.r2) } : {}), ...(s.note ? { note: s.note } : {}), ...(s.video ? { video: s.video } : {}), ...(ex.rir ? { rir: toField(s.rir) } : {}),
        ...(s.drops ? { drops: s.drops.map(x => ({ w: toField(x.w), r: toField(x.r), ...(isSideSet(x) ? { r2: toField(x.r2) } : {}), ...(x.rp ? { rp: true } : {}) })) } : {}),
      })),
    })),
  };
}

function saveEdit() {
  const w = db.workouts.find(x => x.id === editBuf.editOf);
  const exercises = cleanExercises(editBuf);
  if (!exercises.length) { notice('El entrenamiento quedó sin series. Si quieres borrarlo, usa "Eliminar este entrenamiento".'); return; }
  w.exercises = exercises;
  save();
  goBack();
}

// Ejercicio nuevo en una rutina: si ya lo tienes en otra (mismo nombre), es el mismo (historial y progreso juntos).
// Repetido en esta misma rutina ("Agregar igual"): uno aparte. Si lo tienes con OTRO nombre y la misma técnica (y con
// historial), pregunta si es el mismo: "Abs colgado" → "Elevación de piernas colgado" sigue con su historial
async function exIdForAdd(name, r, gid = null) {
  if (!r.exercises.some(e => sameName(e.name, name)) && findExercise(name)) return findExercise(name).id;
  const g = gid ? GUIDE_BY_ID.get(gid) : guideFor(name);
  const cand = g && (myGuideMap().get(g.id) || []).find(c => c.hist && !sameName(c.name, name) && !r.exercises.some(e => e.id === c.id));
  if (cand && await dialog(`Ya tienes "${cand.name}" con esta misma técnica. ¿Es el mismo ejercicio?

Si es el mismo, sigue con su historial.`, { ok: 'Sí, es el mismo', cancel: 'No, es otro' })) return cand.id;
  return uid();
}
// Busca un ejercicio que ya exista con ese nombre (en rutinas o historial) para mantener su historial
function findExercise(name) {
  for (const r of db.routines) {
    const ex = r.exercises.find(e => sameName(e.name, name));
    if (ex) return { id: ex.id, name: ex.name, unit: ex.unit, rest: ex.rest || 0, rir: !!ex.rir };
  }
  for (let i = db.workouts.length - 1; i >= 0; i--) {
    const ex = db.workouts[i].exercises.find(e => sameName(e.name, name));
    if (ex) return { id: ex.exerciseId, name: ex.name, unit: ex.unit, rest: 0, rir: !!ex.rir };
  }
  return null;
}

function addExtraExercise(name, unit, gid = null) {
  const d = cur(), busy = new Set(d.exercises.map(e => e.exerciseId)), free = x => (x && !busy.has(x.id) ? x : null);
  const found = findExercise(name) || (gid && free(mineFor(myGuideMap(), gid)));
  const id = found ? found.id : uid();
  if (d.exercises.some(e => e.exerciseId === id)) { notice(`"${name}" ya está en este entrenamiento.`); return; }
  const before = beforeIndex(d);
  d.exercises.push({
    exerciseId: id,
    name: found ? found.name : name,
    unit: found ? found.unit : unit,
    rest: found ? found.rest : 0,
    rir: found ? found.rir : false,
    extra: true,   // agregado mientras entrenabas: se puede quitar
    ...(gid ? { guide: gid } : {}),
    sets: prefillSets(lastFor(id, before, null, draftGym(d)), found && found.rir),
  });
  if (d.comeback) comebackEx(d, d.exercises[d.exercises.length - 1]);
  d.pos = d.exercises.length - 1;
  save(); render();
  $app.querySelector(`[data-ex="${d.exercises.length - 1}"]`)?.scrollIntoView({ block: 'center' });
}

// ---------- Cronómetro de descanso ----------
let wakeLock = null;
async function keepScreenOn(on) {
  try {
    if (on && !wakeLock && 'wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch (e) { /* el navegador no lo permite; no pasa nada */ }
}

function setTimer(t) {
  if (db.draft) { db.draft.timer = t; save(); }
  keepScreenOn(!!t);
  if (!t) quizCur = null;   // terminó el descanso: se va la pregunta
  paintTimer();
  paintQuiz();
}

// ---------- Mis programas (creados por ti: tus rutinas ordenadas por día) ----------
// db.programs = [{ id, name, weeks: 1–4, days: [{ r: [id de rutina o null ×7] }], from?: quién te lo envió }]
// Se pueden usar como tu plan, enviar por el chat o compartir con código. Al recibir uno, sus rutinas quedan
// marcadas con prog = id del programa: si te mandan una versión nueva, reemplaza a la anterior (el historial se mantiene).
const myProgDays = days => (days[0] ? days[0].r.filter(Boolean).length : 0);
const myWeekLine = p => (p.days[0] ? p.days[0].r : []).map((id, d) => {
  const r = id && db.routines.find(x => x.id === id);
  return r ? `${DAY_SHORT[d]} ${r.name || '(sin nombre)'}` : null;
}).filter(Boolean).join(' · ');
const uniqueRoutineName = name => { let n = name || 'Rutina'; for (let k = 2; db.routines.some(r => sameName(r.name, n)); k++) n = `${name} ${k}`; return n; };

// Lo que viaja al compartir: las rutinas (sin pesos ni historial) y en qué día va cada una (por posición)
function programPayload(p) {
  const days = p.days.slice(0, p.weeks);
  const ids = [...new Set(days.flatMap(w => w.r).filter(id => id && db.routines.some(r => r.id === id && r.exercises.length)))];
  return {
    pid: p.id, name: p.name || 'Split', weeks: days.length,
    routines: ids.map(id => routinePayload(db.routines.find(r => r.id === id))),
    days: days.map(w => ({ r: w.r.map(id => { const k = ids.indexOf(id); return k >= 0 ? k : null; }) })),
  };
}
const payloadWeekLine = pr => ((pr.days[0] || {}).r || []).map((k, d) => (k != null && pr.routines[k] ? `${DAY_SHORT[d]} ${pr.routines[k].name}` : null)).filter(Boolean).join(' · ');
const payloadDays = pr => ((pr.days[0] || {}).r || []).filter(k => k != null).length;

// Programa recibido (por chat o código): agrega sus rutinas y queda en Mis programas.
// Si ya tenías una versión anterior, se reemplaza (y si era tu programa activo, sigue activo con los cambios).
async function useSharedProgram(pr, from) {
  if (!pr || !Array.isArray(pr.routines) || !Array.isArray(pr.days) || !pr.routines.length) { notice('Este split no trae rutinas.'); return; }
  const prev = db.routines.filter(r => r.prog && r.prog === pr.pid);
  if ((prev.length || db.programs.some(p => p.id === pr.pid))
    && !await ask(`Ya tienes "${pr.name}" en Mis splits. ¿Reemplazarlo por esta versión${from ? ` de ${from}` : ''}?\n\nTu historial se mantiene.`)) return;
  const before = { routines: clone(db.routines), plan: db.plan ? clone(db.plan) : null, programs: clone(db.programs) };
  const oldEx = new Map();
  for (const r of prev) for (const ex of r.exercises) oldEx.set(guideKey(ex.name), ex);
  db.routines = db.routines.filter(r => !(r.prog && r.prog === pr.pid));
  const ids = pr.routines.map(rt => {
    const used = new Set();
    const r = {
      id: uid(), name: uniqueRoutineName(rt.name), prog: pr.pid,
      exercises: (rt.exercises || []).map(ex => {
        const old = oldEx.get(guideKey(ex.name));
        const found = old ? { id: old.id, name: old.name, unit: old.unit } : findExercise(ex.name);
        const mine = found && !used.has(found.id) ? found : null;
        if (mine) used.add(mine.id);
        return { id: mine ? mine.id : uid(), name: mine ? mine.name : ex.name, unit: mine ? mine.unit : ex.unit, rest: ex.rest || 0, rir: !!ex.rir, ...planFields(ex) };
      }),
    };
    db.routines.push(r);
    return r.id;
  });
  const days = pr.days.slice(0, 4).map(w => ({ r: Array.from({ length: 7 }, (_, d) => { const k = (w.r || [])[d]; return k == null ? null : ids[k] || null; }) }));
  const prog = { id: pr.pid, name: pr.name, weeks: days.length || 1, days: days.length ? days : [{ r: Array(7).fill(null) }], ...(from ? { from } : {}) };
  db.programs = db.programs.filter(p => p.id !== pr.pid);
  db.programs.push(prog);
  planFromProgram(prog);   // si era tu split activo, tu semana se actualiza
  save();
  go('#/miprograma/' + prog.id);
  // Después de cambiar de pantalla (al cambiar de pantalla se esconden los avisos)
  setTimeout(() => showUndo(prev.length ? `"${pr.name}" actualizado` : `Añadido a Mis splits con ${plural(ids.length, 'rutina')}`, () => {
    db.routines = before.routines; db.plan = before.plan; db.programs = before.programs;
    save();
    history.back();
  }), 100);
}

// El programa activo ES tu plan: db.plan.prog = id del programa. Lo que cambias en uno se ve en el otro.
const activeProgram = () => (db.plan && db.plan.prog && db.programs.find(p => p.id === db.plan.prog)) || null;
const planIsLoose = () => !!(db.plan && !activeProgram() && db.plan.days.some(w => w.r.some(Boolean)));   // plan sin split guardado
const validDays = days => days.map(w => ({ r: w.r.map(id => (id && db.routines.some(r => r.id === id) ? id : null)) }));
function activateProgram(p) {
  const start = db.plan && db.plan.start ? db.plan.start : dayKeyOf(mondayOf(new Date()));
  db.plan = { weeks: p.weeks, start, days: validDays(clone(p.days)), prog: p.id };
}
// Cambiaste el programa activo: tu plan se actualiza
function planFromProgram(p) {
  if (!db.plan || db.plan.prog !== p.id) return;
  db.plan.weeks = p.weeks;
  db.plan.days = validDays(clone(p.days));
}
const nextProgramName = () => { let n = db.programs.length + 1; while (db.programs.some(p => sameName(p.name, `Split ${n}`))) n++; return `Split ${n}`; };
// Quien ya tenía su plan armado (antes de existir los programas): se guarda solo como programa activo
// Una alternativa elegida de la lista (se llama igual que la guía) que quedó separada de tu ejercicio con esa misma
// técnica ("Prensa de piernas" nuevo, cuando ya tenías "Prensa"): pasa a ser tu ejercicio y sus series se juntan con su historial
function splitSwapClashes() {
  // Técnica de cada ejercicio en cada rutina: la misma identidad puede estar en otra rutina con otra técnica
  const mainOf = new Map();   // id de rutina → (id de ejercicio → técnica)
  for (const r of db.routines) {
    const m = new Map(); mainOf.set(r.id, m);
    for (const e of r.exercises) { const g = guideFor(e.name, e.guide); if (g) m.set(e.id, g.id); }
  }
  const moved = new Map();  // "id|técnica" → id nuevo
  const target = (id, gid) => { const k = `${id}|${gid}`; if (!moved.has(k)) moved.set(k, uid()); return moved.get(k); };
  let changed = false;
  const fixList = (list, rid) => {
    const main = mainOf.get(rid);
    if (!main) return;
    const n = new Map();
    for (const e of list) n.set(e.exerciseId, (n.get(e.exerciseId) || 0) + 1);
    for (const e of list) {
      const gid = main.get(e.exerciseId), g = e.guide && GUIDE_BY_ID.get(e.guide);
      if (n.get(e.exerciseId) < 2 || !gid || !g || e.guide === gid) continue;
      e.exerciseId = target(e.exerciseId, e.guide); e.name = g.name; delete e.swapOf; changed = true;
    }
  };
  for (const w of db.workouts) fixList(w.exercises, w.routineId);
  if (db.draft) fixList(db.draft.exercises, db.draft.routineId);
  for (const r of db.routines) for (const e of r.exercises) for (const a of e.alts || []) {
    const gid = mainOf.get(r.id).get(a.id), g = a.guide && GUIDE_BY_ID.get(a.guide);
    if (!gid || !g || a.guide === gid || a.id === e.id) continue;
    a.id = target(a.id, a.guide); a.name = g.name; changed = true;
  }
  return changed;
}
function fixJalonGironda() {
  const J = 'mun8no7a8ffyj', JN = 'mvpdhl72zvyu6';
  const w24 = db.workouts.find(w => w.exercises.some(e => e.exerciseId === JN && e.guide === 'jalon-unilateral')
    && w.exercises.some(e => e.exerciseId === J && e.guide === 'remo-polea'));
  if (!w24) return false;
  // Ids fijos: si la reparación corre en dos teléfonos, queda igual en los dos
  const G = 'mvpdgironda01', jal = GUIDE_BY_ID.get('jalon-unilateral').name, gir = GUIDE_BY_ID.get('remo-polea').name;
  for (const e of w24.exercises) {
    if (e.exerciseId === J && e.guide === 'remo-polea') Object.assign(e, { exerciseId: G, name: gir });   // el cambio de ese día
    else if (e.exerciseId === JN) Object.assign(e, { exerciseId: J, name: jal });
  }
  for (const w of db.workouts) for (const e of w.exercises) {
    if (e.exerciseId === JN) Object.assign(e, { exerciseId: J, name: jal });
    else if (e.exerciseId === J) Object.assign(e, { name: jal, guide: 'jalon-unilateral' });   // tu historial de jalón
  }
  for (const r of db.routines) for (const e of r.exercises) {
    for (const a of e.alts || []) if (a.id === J && a.guide === 'remo-polea') Object.assign(a, { id: G, name: gir });
    if (e.id === J && e.guide === 'remo-polea') e.id = G;                          // "Remo gironda" de otra rutina: el mismo gironda
    else if (e.id === J && e.guide && e.guide !== 'jalon-unilateral') e.id = `mvpd${e.guide.replace(/-/g, '').slice(0, 9)}`;   // otro ejercicio (sin historial)
  }
  return true;
}
function relinkGuideAlts() {
  let changed = false;
  for (const r of db.routines) for (const ex of r.exercises) for (const a of ex.alts || []) {
    const g = a.guide && GUIDE_BY_ID.get(a.guide);
    if (!g || a.name !== g.name) continue;   // las creadas a mano ("Pec deck · máquina 2") quedan aparte a propósito
    const mine = (myGuideMap().get(g.id) || []).find(c => c.id !== a.id && c.hist && unitKind(c.unit) === unitKind(a.unit));
    if (!mine || mine.id === ex.id || ex.alts.some(x => x.id === mine.id)) continue;
    const from = a.id;
    Object.assign(a, { id: mine.id, name: mine.name, unit: mine.unit });
    for (const w of db.workouts) {
      if (w.exercises.some(e => e.exerciseId === mine.id)) continue;   // ese día hiciste los dos: quedan separados
      for (const e of w.exercises) if (e.exerciseId === from) { e.exerciseId = mine.id; e.name = mine.name; }
    }
    if (db.draft) for (const e of db.draft.exercises) if (e.exerciseId === from) { e.exerciseId = mine.id; e.name = mine.name; }
    changed = true;
  }
  return changed;
}
// Mismo nombre en distintas rutinas (o en tu historial) con ids distintos: pasan a ser uno (el con más sesiones).
// No se juntan: dos iguales dentro de una misma rutina, ni dos iguales dentro de un mismo entreno.
function unifyExerciseIds() {
  const key = n => normText(String(n || '').trim()), groups = new Map(), inGroups = new Map();
  const note = (name, id, n) => {
    const k = key(name);
    if (!k || !id) return;
    const g = groups.get(k) || new Map(); g.set(id, (g.get(id) || 0) + n); groups.set(k, g);
    (inGroups.get(id) || inGroups.set(id, new Set()).get(id)).add(k);
  };
  for (const r of db.routines) for (const e of r.exercises) note(e.name, e.id, 0);
  for (const w of db.workouts) for (const e of w.exercises) note(e.name, e.exerciseId, 1);
  const to = new Map();
  for (const g of groups.values()) {
    if (g.size < 2) continue;
    const ids = [...g.keys()].filter(id => inGroups.get(id).size === 1);   // uno renombrado (aparece con 2 nombres) queda como está
    if (ids.length < 2) continue;
    const keep = ids.reduce((a, b) => (g.get(b) > g.get(a) ? b : a));
    for (const id of ids) if (id !== keep) to.set(id, keep);
  }
  // Dos de ellos en la misma rutina: ese nombre no se junta
  for (const r of db.routines) {
    const seen = new Map();
    for (const e of r.exercises) {
      const t = to.get(e.id) || e.id;
      if (seen.has(t) && seen.get(t) !== e.id) for (const [a, b] of [...to]) if (b === t) to.delete(a);
      seen.set(t, e.id);
    }
  }
  if (!to.size) return false;
  const m = id => to.get(id) || id;
  for (const r of db.routines) for (const e of r.exercises) {
    e.id = m(e.id);
    if (e.alts) { e.alts = e.alts.filter((a, k, all) => (a.id = m(a.id)) !== e.id && all.findIndex(x => m(x.id) === a.id) === k); if (!e.alts.length) delete e.alts; }
  }
  const remap = list => { const ids = list.map(e => m(e.exerciseId)); list.forEach((e, k) => { if (ids.indexOf(ids[k]) === ids.lastIndexOf(ids[k])) e.exerciseId = ids[k]; }); };
  for (const w of db.workouts) remap(w.exercises);
  if (db.draft) { remap(db.draft.exercises); for (const e of db.draft.exercises) if (e.swapOf) e.swapOf = m(e.swapOf); }
  for (const [a, b] of to) {
    for (const k of Object.keys(db.notes)) {   // también las notas de cada gimnasio (id@gimnasio)
      if (k !== a && !k.startsWith(`${a}@`)) continue;
      const nk = b + k.slice(a.length);
      if (!db.notes[nk]) db.notes[nk] = db.notes[k];
      delete db.notes[k];
    }
  }
  if (db.body.prPick) db.body.prPick = [...new Set(db.body.prPick.map(m))];
  return true;
}
// Ejercicios con el nombre antiguo de una guía que cambiamos de nombre: pasan al nombre nuevo (mismo ejercicio, mismo
// historial). Así al agregarlo de nuevo desde la lista se reconoce como el mismo
const OLD_GUIDE_NAMES = { 'press declinado': 'press-declinado', 'escaladores': 'escaladores', 'curl bayesiano en polea': 'curl-bayesiano',
  'sentadilla bulgara': 'sentadilla-bulgara', 'zancada hacia atras': 'zancada-inversa', 'zancada estatica (split squat)': 'split-squat',
  'zancadas': 'zancadas', 'jalon a una mano en polea': 'jalon-unilateral', 'press frances': 'press-frances', 'press de pecho en maquina hammer': 'press-pecho-hammer',
  'curl predicador a una mano': 'curl-predicador-unilateral', 'extension de triceps a una mano en polea': 'triceps-polea-unilateral', 'elevacion posterior a una mano en polea': 'posterior-polea-unilateral', 'remo en polea a una mano': 'remo-polea-unilateral', 'encogimiento lateral a una mano en polea': 'encogimiento-lateral-polea-unilateral', 'encogimiento a una mano inclinado hacia el lado': 'encogimiento-inclinado-lado', 'peso muerto a una pierna': 'peso-muerto-unilateral', 'hip thrust a una pierna': 'hip-thrust-una-pierna', 'pantorrilla a una pierna en escalon': 'pantorrilla-una-pierna', 'puente de gluteo a una pierna': 'puente-gluteo-una-pierna',
  'curl invertido': 'curl-invertido', 'extension de triceps sobre la cabeza con barra': 'triceps-sobre-cabeza-barra', 'peso muerto desde soportes': 'rack-pull', 'sissy squat': 'sissy-squat' };
function renameOldGuideNames() {
  let changed = false;
  const fix = e => {
    const gid = OLD_GUIDE_NAMES[normText(String(e.name || '').trim())];
    if (!gid || (e.guide && e.guide !== gid)) return;
    e.name = GUIDE_BY_ID.get(gid).name; changed = true;
  };
  for (const r of db.routines) for (const e of r.exercises) { fix(e); (e.alts || []).forEach(fix); }
  for (const w of db.workouts) w.exercises.forEach(fix);
  if (db.draft) db.draft.exercises.forEach(fix);
  return changed;
}
// Le cambiaste el nombre a un ejercicio de tu rutina ("Dips" → "Fondos en paralelas"): su historial pasa a llamarse igual,
// así lo encuentras con el nombre nuevo en Historial y Progreso. Si el mismo ejercicio tiene nombres distintos en dos
// rutinas, no se toca
// Ejercicios de tus rutinas cuyo nombre no es el de su guía de técnica ("Laterales mancuerna" → Elevaciones laterales).
// No se tocan las alternativas ni los que chocarían con otro ejercicio tuyo que ya se llama así (ej. "Pec deck · máquina 2")
function guideRenames() {
  const taken = new Map();   // nombre → ids que ya lo usan
  const note = (id, n) => { const k = normText(String(n || '').trim()); (taken.get(k) || taken.set(k, new Set()).get(k)).add(id); };
  for (const r of db.routines) for (const e of r.exercises) { note(e.id, e.name); for (const a of e.alts || []) note(a.id, a.name); }
  const out = [];
  for (const r of db.routines) for (const e of r.exercises) {
    if (e.guide === 'none') continue;
    const g = guideFor(e.name, e.guide);
    if (!g || normText(e.name.trim()) === normText(g.name)) continue;
    const users = taken.get(normText(g.name));
    if (users && [...users].some(id => id !== e.id)) continue;
    out.push({ e, to: g.name, gid: g.id });
  }
  return out;
}
function syncHistoryNames() {
  const name = new Map(), clash = new Set();
  const note = (id, n) => { n = String(n || '').trim(); if (!n) return; if (name.has(id) && name.get(id) !== n) clash.add(id); else name.set(id, n); };
  for (const r of db.routines) for (const e of r.exercises) { note(e.id, e.name); for (const a of e.alts || []) note(a.id, a.name); }
  let changed = false;
  for (const w of db.workouts) for (const e of w.exercises) {
    const n = name.get(e.exerciseId);
    if (n && !clash.has(e.exerciseId) && e.name !== n) { e.name = n; changed = true; }
  }
  return changed;
}
function backfillWorkoutGuides() {
  const guide = new Map();
  for (const r of db.routines) for (const e of r.exercises) {
    if (e.guide && e.guide !== 'none') guide.set(e.id, e.guide);
    for (const a of e.alts || []) if (a.guide) guide.set(a.id, a.guide);
  }
  let changed = false;
  for (const w of db.workouts) for (const e of w.exercises) if (!e.guide && guide.has(e.exerciseId)) { e.guide = guide.get(e.exerciseId); changed = true; }
  return changed;
}
function migrateLoosePlan() {
  if (!planIsLoose()) return;
  let name = 'Mi split';
  for (let n = 2; db.programs.some(x => sameName(x.name, name)); n++) name = `Mi split ${n}`;
  const p = { id: uid(), name, weeks: db.plan.weeks, days: clone(db.plan.days) };
  db.programs.push(p);
  db.plan.prog = p.id;
  save();
}

// Uno tuyo: pasa a ser el activo (tu plan)
async function useMyProgram(p) {
  if (!myProgDays(p.days)) { notice('Elige al menos una rutina en algún día.'); return; }
  const act = activeProgram();
  if (!await ask(`¿Usar "${p.name || 'este split'}" como tu split activo?${act ? `\n\nDejarás de usar "${act.name || 'tu split actual'}" (no se borra, sigue en Mis splits).` : ''}`)) return;
  const before = db.plan ? clone(db.plan) : null;
  activateProgram(p);
  save(); render();
  showUndo(`"${p.name || 'Split'}" es tu split activo`, () => { db.plan = before; save(); render(); });
}

function checkSendable(p) {
  const pr = programPayload(p);
  if (!pr.routines.length) { notice('El split no tiene rutinas con ejercicios. Elige qué rutina va cada día.'); return null; }
  return pr;
}

function viewMyProgram(id) {
  const p = db.programs.find(x => x.id === id);
  if (!p) { location.replace('#/programas'); return ''; }
  const options = sel => `<option value="">Descanso</option>${db.routines.map(r =>
    `<option value="${r.id}" ${r.id === sel ? 'selected' : ''}>${esc(r.name || '(sin nombre)')}</option>`).join('')}`;
  const weeks = p.days.slice(0, p.weeks).map((wk, w) => `
    <h2>${p.weeks > 1 ? `Semana ${w + 1}` : 'Días'}</h2>
    <section class="card plan-week">${DAY_NAMES.map((name, d) => `
      <label class="plan-row"><span>${name}</span>
        <select data-bind="myprog-day" data-w="${w}" data-d="${d}" aria-label="${name}">${options(wk.r[d])}</select>
      </label>`).join('')}
    </section>`).join('');
  const active = activeProgram() === p;
  return `${header('Split', { back: true, sub: `${plural(myProgDays(p.days), 'día')} por semana` })}
    ${active
      ? `<section class="card active-prog"><strong>Split activo</strong><span class="muted small">Es el que estás usando: lo que cambies aquí se aplica a tu semana.</span>
          <button class="link small" data-action="myprog-stop" style="justify-self:start">Dejar de usar</button></section>`
      : '<button class="btn primary block" data-action="myprog-use" style="margin:0 0 14px">Usar este split</button>'}
    ${p.from ? `<p class="muted small" style="margin:0 0 8px">Te lo envió ${esc(p.from)}</p>` : ''}
    <label class="field"><span>Nombre del split</span>
      <input data-bind="myprog-name" value="${esc(p.name)}" placeholder="ej. Split Juan" autocomplete="off"></label>
    ${!viewing && !myProgDays(p.days) ? aiCard('split') : ''}
    <section class="card stack">
      <div class="pace-sentence">
        <span>Se repite cada</span>
        <button class="btn pace-dir plan-n" data-action="myprog-weeks" data-v="${(p.weeks % 4) + 1}" aria-label="Cambiar cada cuántas semanas se repite">${p.weeks}</button>
        <span>${p.weeks === 1 ? 'semana' : 'semanas'}</span>
      </div>
      <span class="muted small">Toca el número para cambiarlo (de 1 a 4).</span>
    </section>
    ${db.routines.length ? weeks : '<p class="empty">Primero crea tus rutinas en la pestaña Rutinas; después eliges qué día va cada una.</p>'}
    ${(v => volumeHtml(v.planned, v.missing))(myProgVolume(p))}
    ${viewing ? '' : `<button class="btn block" data-action="share-program" data-id="${p.id}" style="margin-top:20px">Compartir split</button>`}
    <button class="btn ghost block danger-text" data-action="myprog-del" ${viewing ? 'style="margin-top:20px"' : ''}>Eliminar split</button>`;
}

// ---------- Calentamiento ----------
// Series de aproximación antes de la primera serie efectiva. Solo se muestran: no se anotan, no se guardan ni cuentan.
// Automático: completo en el primer ejercicio de cada músculo en la rutina (mientras más peso, más series); si ese
// músculo ya trabajó antes, una sola aproximación. Dominadas, fondos…: con lastre, primero sin lastre y después la mitad.
// Según las repeticiones de tu 1.ª serie: pesada (1 a 5) lleva una aproximación más y llega más cerca, con menos
// repeticiones; larga (11 o más) lleva una menos y llega solo al 80%. ex.warm: 'never' = apagado (sin = automático)
const WARM_SCHEMES = [[], [[0.6, 8]], [[0.5, 8], [0.75, 4]], [[0.5, 8], [0.7, 5], [0.85, 2]], [[0.4, 8], [0.6, 5], [0.75, 3], [0.9, 1]]];
const WARM_HEAVY = [[], [[0.6, 5], [0.85, 2]], [[0.5, 5], [0.75, 3], [0.9, 1]], [[0.45, 5], [0.65, 3], [0.8, 2], [0.92, 1]],
  [[0.42, 5], [0.58, 3], [0.71, 2], [0.83, 1], [0.92, 1]]];
const WARM_LONG = [[], [[0.6, 8]], [[0.6, 8]], [[0.5, 8], [0.75, 4]], [[0.5, 8], [0.67, 5], [0.8, 3]]];
function warmupFor(d, i) {
  const ex = d.exercises[i];
  const bw = lastreEx(ex);   // lo anotado es el lastre (con placas es una máquina asistida: sin calentamiento)
  if (ex.warm === 'never' || (isBwEx(ex) && !bw)) return [];
  const s0 = ex.sets[0] || {}, num = v => (v === '' || v == null ? NaN : +String(v).replace(',', '.'));
  const W = Number.isFinite(num(s0.w)) && num(s0.w) > 0 ? num(s0.w) : num(s0.pw);   // lo que anotaste, o lo de la vez pasada
  if (!(W > 0)) return [];
  const plates = ex.unit === 'placas', kg = ex.unit === 'lb' ? W / 2.2 : W;
  // Repeticiones de tu 1.ª serie: las que anotaste, las de la vez pasada o las del objetivo (sin nada: 8)
  const reps = [s0.r, s0.pr, (String(repsFor(ex, 0)).match(/\d+/) || [])[0]].map(num).find(x => x > 0) || 8;
  const zone = zoneOf(ex);
  const warmed = !!zone && d.exercises.slice(0, i).some(e => zoneOf(e) === zone);
  const scheme = bw ? (warmed ? [[0, 4]] : kg >= 30 ? [[0, 5], [0.5, 3], [0.75, 2]] : [[0, 5], [0.5, 3]])
    : warmed ? [[0.7, 4]]
    : (reps <= 5 ? WARM_HEAVY : reps >= 11 ? WARM_LONG : WARM_SCHEMES)[plates ? (W <= 3 ? 1 : W <= 8 ? 2 : 3) : kg < 15 ? 1 : kg < 50 ? 2 : kg < 100 ? 3 : 4];
  const step = plates ? 1 : ex.unit === 'lb' ? 5 : 2.5;
  const out = [];
  for (const [pct, r] of scheme) {
    const v = Math.round((W * pct) / step) * step;
    if ((v > 0 || (bw && pct === 0)) && v < W && !out.some(x => x.w === v)) out.push({ w: v, r });
  }
  return out;
}
const warmLine = (d, i) => {
  const list = warmupFor(d, i);
  return list.length ? `<span class="warm-k">Calentamiento (${d.exercises[i].unit}):</span> ${list.map(x => (x.w ? `${fmtNum(x.w)}×${x.r}` : `sin lastre ×${x.r}`)).join(' · ')}` : '';
};

// ---------- Series por músculo a la semana (en los programas) ----------
// Cada ejercicio suma sus series objetivo a su músculo principal (el de su guía de técnica)
const VOL_RANGE = [6, 15];   // series por semana por músculo: lo típico para hipertrofia
const VOL_MAX = 20;          // tope de la barra
const zoneOfEx = (name, guide) => { const g = guideFor(name, guide); return g ? g.zone : ''; };
const addTo = (m, k, n) => m.set(k, (m.get(k) || 0) + n);
// Lo que planifica uno de tus programas (si se repite cada 2+ semanas, el promedio por semana)
function myProgVolume(p) {
  const planned = new Map(); let missing = 0;
  for (const wk of p.days.slice(0, p.weeks)) for (const rid of wk.r) {
    const r = rid && db.routines.find(x => x.id === rid);
    for (const e of r ? r.exercises : []) { if (e.goalSets) addTo(planned, zoneOfEx(e.name, e.guide), e.goalSets / p.weeks); else missing++; }
  }
  return { planned, missing };
}
// Series por semana de cada músculo, agrupadas: pocas, en rango y muchas (sin barras: se lee de un vistazo); en cada grupo, de menos a más
function volumeHtml(planned, missing = 0) {
  const zones = [...Object.keys(GUIDE_ZONES), ''].filter(z => planned.get(z));
  if (!zones.length) return '';
  const groups = { low: [], ok: [], high: [], none: [] };
  for (const z of zones) {
    const n = round1(planned.get(z) || 0);
    groups[!z ? 'none' : n < VOL_RANGE[0] ? 'low' : n > VOL_RANGE[1] ? 'high' : 'ok'].push([z ? GUIDE_ZONES[z] : 'Sin músculo', n]);
  }
  const block = (key, title, sub) => (groups[key].length ? `<div class="vol-group ${key}">
      <div class="vol-head"><strong>${title}</strong><span class="muted small">${sub}</span></div>
      ${groups[key].slice().sort((x, y) => x[1] - y[1]).map(([name, n]) => `<div class="vol-row"><span>${name}</span><span class="vol-n">${fmtNum(n)}</span></div>`).join('')}
    </div>` : '');
  return `<h2>Series por semana</h2>
    <section class="card vol-card">
      <p class="muted small" style="margin:0">Para crecer, lo típico es entre ${VOL_RANGE[0]} y ${VOL_RANGE[1]} series por semana de cada músculo.</p>
      ${block('low', 'Pocas series', `menos de ${VOL_RANGE[0]}`)}
      ${block('ok', 'En rango', `de ${VOL_RANGE[0]} a ${VOL_RANGE[1]}`)}
      ${block('high', 'Muchas series', `más de ${VOL_RANGE[1]}`)}
      ${groups.none.length ? `<p class="muted small" style="margin:0">${fmtNum(groups.none[0][1])} series de ejercicios sin guía de técnica no suman a ningún músculo (elige su guía en Editar rutina).</p>` : ''}
      <p class="muted small" style="margin:0">Cada ejercicio suma a su músculo principal: el press banca suma a pecho, no a hombro ni a tríceps.${missing ? ` ${plural(missing, 'ejercicio')} sin series objetivo no se ${missing === 1 ? 'cuenta' : 'cuentan'}.` : ''}</p>
    </section>`;
}

// ---------- Programas (rutinas listas + plan semanal) ----------
let progDays = 0;      // filtro por días a la semana (0 = todos)
let progLevel = 'p';   // Principiante o Intermedio
const BW_GUIDES = new Set(['dominadas', 'dominadas-supinas', 'fondos']);   // se anota el lastre
const DAY_SHORT = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
const progById = id => PROGRAMS.find(p => p.id === id);
const progKeys = lv => [...new Set(lv.week.filter(Boolean))];   // rutinas en el orden de la semana
const weekLine = lv => lv.week.map((k, d) => (k ? `${DAY_SHORT[d]} ${lv.routines[k].name}` : null)).filter(Boolean).join(' · ');
const levelToggle = () => `<div class="range" role="group" aria-label="Nivel">${Object.entries(LEVELS).map(([k, name]) =>
  `<button class="${k === progLevel ? 'on' : ''}" data-action="prog-level" data-l="${k}">${name}</button>`).join('')}</div>`;

function viewPrograms() {
  const act = activeProgram();
  const mine = db.programs.slice().sort((a, b) => (b === act) - (a === act)).map(p => `<a class="card prog-item ${p === act ? 'active-prog' : ''}" href="#/miprograma/${p.id}">
      <div class="grow"><strong>${esc(p.name || '(sin nombre)')}</strong>
        <span class="prog-badges">${p === act ? '<span class="badge on">Activo</span>' : ''}<span class="badge">${plural(myProgDays(p.days), 'día')}</span></span>
        ${p.from ? `<span class="muted small">De ${esc(p.from)}</span>` : ''}
        <span class="muted small prog-week">${esc(myWeekLine(p)) || 'Sin días todavía'}</span></div>
      <span class="chev">›</span></a>`).join('');
  return `${header('Entreno', {})}${entrenoTabs('programas')}
    <div class="rt-actions"><button class="btn" data-action="myprog-new">Crear split</button>
      <a class="btn center" href="#/listos">Splits listos</a></div>
    <h2>Mis splits</h2>
    <p class="muted small split-help">Qué rutina toca cada día</p>
    ${mine || '<p class="muted small" style="margin:0 0 8px">Elige uno listo o arma el tuyo con tus rutinas, para usarlo como tu plan o enviárselo a un gymbro.</p>'}`;
}

// Programas listos (hechos por un coach): se abren desde el botón en Programas
function viewReadyPrograms() {
  const list = PROGRAMS.filter(p => !progDays || p.days === progDays);
  const days = [...new Set(PROGRAMS.map(p => p.days))].sort((a, b) => a - b);
  return `${header('Splits listos', { back: true, sub: 'Hechos por un coach' })}
    <p class="muted" style="margin:0 0 12px">Elige tu nivel y cuántos días puedes entrenar. Añádelo a Mis splits para usarlo como tu plan, o cámbialo y envíaselo a un atleta.</p>
    ${levelToggle()}
    <div class="skin-views">${[0, ...days].map(n => `<button class="chip toggle ${n === progDays ? 'on' : ''}" data-action="prog-days" data-n="${n}">${n ? `${n} días` : 'Todos'}</button>`).join('')}</div>
    ${list.map(p => `<a class="card prog-item" href="#/programa/${p.id}">
      <div class="grow"><strong>${esc(p.name)}</strong><span class="badge on">${p.days} días</span>
        <span class="muted small">${esc(p.desc)}</span>
        <span class="muted small prog-week">${esc(weekLine(p.levels[progLevel]))}</span></div>
      <span class="chev">›</span></a>`).join('')}`;
}

function viewProgram(id) {
  const p = progById(id);
  if (!p) { location.replace('#/programas'); return ''; }
  const lv = p.levels[progLevel];
  const week = `<div class="prog-days">${lv.week.map((k, d) => `<div class="${k ? 'on' : ''}"><b>${DAY_SHORT[d]}</b><span>${k ? esc(lv.routines[k].name) : '–'}</span></div>`).join('')}</div>`;
  const routines = progKeys(lv).map(k => {
    const rt = lv.routines[k];
    return `<section class="card prog-routine">
      <div class="goal-top"><strong>${esc(rt.name)}</strong><span class="muted small">${plural(rt.ex.length, 'ejercicio')}</span></div>
      <ul class="prog-ex">${rt.ex.map(([gid, sets, reps, rir, rest]) => `<li><span>${esc(GUIDE_BY_ID.get(gid).name)}</span>
        <span class="muted small">${sets} × ${reps} · RIR ${rir} · ${fmtRest(rest)}</span></li>`).join('')}</ul>
      <button class="link small" data-action="prog-add-one" data-k="${k}">Agregar solo esta rutina</button>
    </section>`;
  }).join('');
  return `${header(p.name, { back: true, sub: `${p.days} días por semana` })}
    <p class="muted" style="margin:0 0 12px">${esc(p.desc)}</p>
    ${levelToggle()}
    ${week}
    <button class="btn primary block" data-action="prog-add" style="margin:0 0 16px">Añadir a mis splits</button>
    ${(() => { const planned = new Map();
      for (const k of lv.week) if (k) for (const [gid, sets] of lv.routines[k].ex) addTo(planned, GUIDE_BY_ID.get(gid).zone, sets);
      return volumeHtml(planned); })()}
    ${routines}
    <p class="muted small">Queda en Mis programas: desde ahí lo usas como tu plan, o lo cambias y se lo envías a un atleta. Cada ejercicio trae sus series, repeticiones, RIR, descanso y guía de técnica.</p>
    <button class="btn primary block" data-action="prog-add">Añadir a mis splits</button>`;
}

// Copia una rutina del programa a tus rutinas (si ya hiciste ese ejercicio, se usa el tuyo para mantener tu historial)
// ---------- Rutinas listas: todas las rutinas de los splits listos, para buscarlas sin pasar por un split ----------
const RT_TYPES = [['full', 'Cuerpo completo', /cuerpo completo/i], ['torso', 'Torso', /torso/i], ['pierna', 'Pierna', /pierna|cu[aá]driceps|cadena posterior|gl[uú]teo/i],
  ['empuje', 'Empuje', /empuje/i], ['tiron', 'Tirón', /tir[oó]n/i], ['brazo', 'Brazo y hombro', /brazo/i], ['grupos', 'Por grupos', /./]];
let rtType = '', rtQ = '';
const rtOpen = new Set();
let readyRtCache = null;
// [{ key, level, rt, type, from: [nombres de splits], zones: [músculos] }] sin repetidas (la misma rutina está en varios splits)
function readyRoutines() {
  if (readyRtCache) return readyRtCache;
  const out = [], byObj = new Map();
  for (const p of PROGRAMS) for (const [lvl, lv] of Object.entries(p.levels)) for (const rt of Object.values(lv.routines)) {
    let it = byObj.get(rt);
    if (!it) {
      const sets = new Map();
      for (const [gid, n] of rt.ex) { const g = GUIDE_BY_ID.get(gid); if (g) sets.set(g.zone, (sets.get(g.zone) || 0) + n); }
      const zones = [...sets].sort((a, b) => b[1] - a[1]).map(([z]) => GUIDE_ZONES[z]);
      it = { key: `${lvl}${out.length}`, level: lvl, rt, type: RT_TYPES.find(t => t[2].test(rt.name))[0], from: [], zones };
      byObj.set(rt, it); out.push(it);
    }
    const label = `${p.name} (${p.days} días)`;
    if (!it.from.includes(label)) it.from.push(label);
  }
  // Rutinas sueltas: no vienen de ningún split
  for (const [lvl, list] of Object.entries(LOOSE_ROUTINES)) for (const rt of list) {
    const sets = new Map();
    for (const [gid, n] of rt.ex) { const g = GUIDE_BY_ID.get(gid); if (g) sets.set(g.zone, (sets.get(g.zone) || 0) + n); }
    out.push({ key: `${lvl}${out.length}`, level: lvl, rt, type: RT_TYPES.find(t => t[2].test(rt.name))[0], from: [], zones: [...sets].sort((a, b) => b[1] - a[1]).map(([z]) => GUIDE_ZONES[z]) });
  }
  return (readyRtCache = out);
}
function readyRtListHtml() {
  const q = normText(rtQ.trim());
  const list = readyRoutines().filter(x => x.level === progLevel && (!rtType || x.type === rtType)
    && (!q || normText(`${x.rt.name} ${x.zones.join(' ')} ${x.rt.ex.map(([gid]) => (GUIDE_BY_ID.get(gid) || {}).name || '').join(' ')}`).includes(q)));
  if (!list.length) return '<p class="empty">Ninguna rutina coincide. Prueba con otro tipo o nivel.</p>';
  return list.map(x => { const open = rtOpen.has(x.key);
    return `<section class="card prog-routine rt-ready">
      <button type="button" class="rt-head" data-action="rt-open" data-k="${x.key}" aria-expanded="${open}">
        <span class="grow"><strong>${esc(x.rt.name)}</strong>
          <span class="muted small">${plural(x.rt.ex.length, 'ejercicio')} · ${esc(x.zones.slice(0, 4).join(', '))}</span>
          <span class="muted small">${x.from.length ? `De: ${esc(x.from.join(' · '))}` : 'Rutina suelta'}</span></span>
        <span class="chev">${open ? '▴' : '▾'}</span></button>
      ${open ? `<ul class="prog-ex">${x.rt.ex.map(([gid, sets, reps, rir, rest]) => `<li><span>${esc((GUIDE_BY_ID.get(gid) || {}).name || gid)}</span>
        <span class="muted small">${sets} × ${reps} · RIR ${rir} · ${fmtRest(rest)}</span></li>`).join('')}</ul>` : ''}
      <button class="btn block" data-action="rt-add" data-k="${x.key}">Agregar a mis rutinas</button>
    </section>`; }).join('');
}
function viewReadyRoutines() {
  return `${header('Rutinas listas', { back: true, sub: 'Hechas por un coach' })}
    <p class="muted" style="margin:0 0 12px">Busca una rutina y agrégala a las tuyas: trae sus series, repeticiones, RIR, descanso y la técnica de cada ejercicio.</p>
    ${levelToggle()}
    <div class="skin-views rt-types">${[['', 'Todas'], ...RT_TYPES.map(([k, n]) => [k, n])].map(([k, n]) => `<button class="chip toggle ${k === rtType ? 'on' : ''}" data-action="rt-type" data-t="${k}" aria-pressed="${k === rtType}">${n}</button>`).join('')}</div>
    <input class="search" type="search" data-bind="rt-q" value="${esc(rtQ)}" placeholder="🔍 Buscar (ej. glúteo, banca)" autocomplete="off" aria-label="Buscar rutina">
    <div class="rt-list">${readyRtListHtml()}</div>`;
}

function routineFromProgram(rt) {
  const used = new Set();
  const taken = name => db.routines.some(r => sameName(r.name, name));
  let name = rt.name;
  for (let n = 2; taken(name); n++) name = `${rt.name} ${n}`;
  return {
    id: uid(), name,
    exercises: rt.ex.map(([gid, sets, reps, rir, rest]) => {
      const g = GUIDE_BY_ID.get(gid), found = findExercise(g.name), mine = found && !used.has(found.id) ? found : null;
      if (mine) used.add(mine.id);
      return { id: mine ? mine.id : uid(), name: mine ? mine.name : g.name, unit: mine ? mine.unit : 'kg', rest,
        rir: true, goalSets: sets, goalReps: reps, goalRir: rir, guide: gid, ...(BW_GUIDES.has(gid) ? { bw: true } : {}) };
    }),
  };
}

// ---------- Armar con IA (Gemini, en el servidor: Servidor/functions/plan.js) ----------
// En una rutina o un split vacío aparece un recuadro: escribes qué quieres y la IA lo arma solo con ejercicios de Desdel
// (series, repeticiones, RIR y descanso, como los splits listos). Lo revisas, pides cambios ("Rehacer") y se guarda con
// routineFromProgram (si ya hiciste un ejercicio, sigue con su historial). Máximo 5 por persona al día (lo cuenta el servidor).
const AI_IDEAS = {
  rutina: ['Pierna con foco en glúteo, 1 hora en gimnasio', 'Torso en casa con mancuernas, 45 minutos', 'Espalda y bíceps, soy principiante'],
  split: ['4 días, foco en glúteo, 1 hora por día', '3 días cuerpo completo en casa con mancuernas', 'Torso pierna 4 días, quiero más brazo'],
};
const aiDraft = { rutina: '', split: '' };   // lo que vas escribiendo (no se pierde al redibujar)
let aiCtx = null, aiPushed = false;          // { kind, target, frase, state: 'busy' | 'done' | 'error', plan, msg, left }
const $ai = document.createElement('div');
$ai.hidden = true;
document.body.appendChild($ai);
const aiCard = kind => `<section class="card stack ai-card">
    <strong>Armar con IA</strong>
    <span class="muted small">${kind === 'split' ? 'Escribe cuántos días entrenas, cuánto tiempo tienes, dónde y qué quieres mejorar: te armo el split con sus rutinas.'
      : 'Escribe qué quieres entrenar, cuánto tiempo tienes y dónde: te armo la rutina.'} Usa solo ejercicios de Desdel, con su video. O ${kind === 'split' ? 'elige tú los días abajo' : 'agrega tú los ejercicios abajo'}.</span>
    <textarea data-bind="ai-frase" data-kind="${kind}" rows="3" maxlength="500" placeholder="${kind === 'split' ? 'Ej. 4 días, foco en glúteo, 1 hora por día, gimnasio normal' : 'Ej. pierna con foco en glúteo, 1 hora, gimnasio normal'}" aria-label="Qué quieres entrenar">${esc(aiDraft[kind])}</textarea>
    <div class="ai-chips">${AI_IDEAS[kind].map(t => `<button type="button" class="chip" data-action="ai-idea" data-kind="${kind}" data-t="${esc(t)}">${esc(t)}</button>`).join('')}</div>
    <button class="btn primary block" data-action="ai-make" data-kind="${kind}" style="margin-top:0">${kind === 'split' ? 'Armar mi split' : 'Armar mi rutina'}</button>
  </section>`;
const aiList = () => GUIDES.map(g => `${g.id}|${g.name}|${GUIDE_ZONES[g.zone] || ''}`);
const aiTpl = d => ({ name: d.nombre, ex: d.ejercicios.filter(e => GUIDE_BY_ID.has(e.id)).map(e => [e.id, e.series, e.reps, e.rir, e.descanso]) });
const aiErr = e => {
  const code = String((e && e.code) || '').replace('functions/', ''), m = String((e && e.message) || '');
  return { stop: code === 'resource-exhausted' || m === 'cupo',
    msg: code === 'resource-exhausted' ? 'Ya usaste todas las de hoy. Mañana puedes pedir más.'
      : m === 'cupo' ? 'La IA de Desdel está muy ocupada o se acabó su cupo gratis de hoy. Prueba en un rato o mañana.'
      : !navigator.onLine ? 'Se cortó el internet. Revisa tu conexión e intenta de nuevo.' : 'No se pudo. Intenta de nuevo en un rato.' };
};
async function aiMake(kind, target, cambio = '') {
  if (!navigator.onLine) return notice('Necesitas internet para armarla con IA.');
  const frase = aiDraft[kind].trim();
  if (frase.length < 3) return notice(`Escribe qué quieres entrenar (ej. "${AI_IDEAS[kind][0].toLowerCase()}").`);
  const prev = cambio && aiCtx && aiCtx.plan;
  const ctx = aiCtx = { kind, target, frase, state: 'busy', redo: !!prev, plan: prev || null, left: aiCtx && aiCtx.left };
  openAi();
  try {
    const res = await cloud.aiPlan({ kind, frase, lista: aiList(), ...(prev ? { cambio, previo: prev } : {}) });
    if (aiCtx !== ctx) return;
    Object.assign(ctx, { state: 'done', plan: res.plan, left: res.left });
  } catch (e) {
    if (aiCtx !== ctx) return;
    Object.assign(ctx, { state: 'error' }, aiErr(e));
  }
  drawAi();
}
function aiHtml() {
  const c = aiCtx, split = c.kind === 'split', what = split ? 'split' : 'rutina';
  const head = `<div class="guide-head"><h2>${c.state === 'done' ? `Tu ${what}` : 'Armar con IA'}</h2><button class="icon small" data-ai="close" aria-label="Cerrar">✕</button></div>`;
  if (c.state === 'busy') return `${head}<p class="ai-quote">${esc(c.frase)}</p>
    <div class="ph-busy"><span class="ph-spin"></span>${c.redo ? 'Haciendo los cambios…' : `Armando tu ${what}…`}</div>
    <p class="muted small ph-center">Tarda entre 10 segundos y un minuto.</p>`;
  if (c.state === 'error') return `${head}<p class="ph-msg">${esc(c.msg)}</p>
    ${c.plan ? `<button class="btn block" data-ai="back">Volver a la propuesta</button>` : c.stop ? '' : '<button class="btn primary block" data-ai="retry">Intentar de nuevo</button>'}
    <button class="btn ghost block" data-ai="close">Cerrar</button>`;
  const p = c.plan;
  const day = d => `<section class="card ai-day"><h3>${esc(d.nombre)}<span>${plural(d.ejercicios.length, 'ejercicio')} · ${d.ejercicios.reduce((a, e) => a + e.series, 0)} series</span></h3>
    ${d.ejercicios.map(e => { const g = GUIDE_BY_ID.get(e.id); return g ? `<div class="ai-ex">${g.video ? `<img src="${thumbOf(g)}" alt="" loading="lazy">` : '<span class="noimg"></span>'}<span><b>${esc(g.name)}</b>
      <small class="muted">${e.series} × ${esc(e.reps)} · RIR ${esc(e.rir)} · descanso ${fmtRest(e.descanso)}</small></span></div>` : ''; }).join('')}</section>`;
  const week = split && p.semana ? `<p class="ai-wline">${p.semana.map((k, i) => (k < 0 ? '' : `<span><b>${DAY_SHORT[i]}</b> ${esc(p.dias[k].nombre)}</span>`)).filter(Boolean).join(' · ')}</p>` : '';
  return `${head}<p class="ai-name">${esc(p.nombre)}</p>${p.explicacion ? `<p class="muted small" style="margin:0">${esc(p.explicacion)}</p>` : ''}${week}
    ${p.dias.map(day).join('')}
    <p class="ph-note">Hecho con inteligencia artificial: revísalo. Después de guardarlo puedes cambiar cualquier ejercicio, serie o día.</p>
    <form class="ai-change" data-ai-form="redo" novalidate><input name="cambio" maxlength="300" placeholder="¿Cambiar algo? Ej. sin sentadilla, más corta" autocomplete="off" aria-label="Qué cambiar"><button class="btn">Rehacer</button></form>
    <button class="btn primary block" data-ai="save" style="margin-top:0">${split ? 'Guardar split' : 'Usar esta rutina'}</button>
    <div class="ph-foot"><span class="muted small">${c.left != null ? `Te ${c.left === 1 ? 'queda' : 'quedan'} ${c.left} hoy` : ''}</span><button class="link small" data-ai="report">Reportar un error</button></div>`;
}
function drawAi() {
  if (!aiCtx) return;
  $ai.innerHTML = `<div class="modal-wrap scan-wrap"><div class="modal-back" data-ai="close"></div>
    <section class="modal card scan-modal ai-modal" role="dialog" aria-modal="true" aria-label="Armar con IA">${aiHtml()}</section></div>`;
}
function openAi() {
  $ai.hidden = false;
  if (!aiPushed) { history.pushState({ ai: 1 }, ''); aiPushed = true; }   // "atrás" la cierra
  drawAi();
}
function closeAi() {
  aiCtx = null;
  $ai.hidden = true; $ai.innerHTML = '';
  if (aiPushed) { aiPushed = false; history.back(); }
}
window.addEventListener('popstate', () => { if (aiPushed) { aiPushed = false; closeAi(); } });
function aiSave() {
  const c = aiCtx, p = c && c.plan;
  if (!p) return;
  if (c.kind === 'rutina') {
    const r = db.routines.find(x => x.id === c.target);
    if (!r) { closeAi(); return notice('No encontré la rutina.'); }
    const before = { name: r.name, exercises: r.exercises };
    const tmp = routineFromProgram(aiTpl(p.dias[0]));
    r.exercises = [...r.exercises, ...tmp.exercises];
    if (/^Nueva rutina( \d+)?$/.test(r.name)) r.name = uniqueRoutineName(p.nombre);
    aiDraft.rutina = '';
    closeAi(); save(); render();
    // Al guardar, la app puede volver a cargar los datos: se busca de nuevo por su id
    showUndo(`Rutina "${r.name}" lista, con ${plural(tmp.exercises.length, 'ejercicio')}`, () => { const r2 = db.routines.find(x => x.id === r.id); if (r2) Object.assign(r2, before); save(); render(); });
    return;
  }
  const prog = db.programs.find(x => x.id === c.target);
  if (!prog) { closeAi(); return notice('No encontré el split.'); }
  const before = { name: prog.name, weeks: prog.weeks, days: clone(prog.days), plan: db.plan ? clone(db.plan) : null };
  const ids = p.dias.map(d => { const r = routineFromProgram(aiTpl(d)); db.routines.push(r); return r.id; });
  prog.weeks = 1;
  prog.days = [{ r: p.semana.map(k => (k >= 0 ? ids[k] : null)) }];
  if (/^Split \d+$/.test(prog.name)) { let n = p.nombre; for (let k = 2; db.programs.some(x => x !== prog && sameName(x.name, n)); k++) n = `${p.nombre} ${k}`; prog.name = n; }
  // Si no estás usando otro split, queda activo (así Inicio te dice qué toca hoy)
  if (db.plan && db.plan.prog === prog.id) planFromProgram(prog);
  else if (!(db.plan && db.plan.days.some(w => w.r.some(Boolean)))) activateProgram(prog);
  aiDraft.split = '';
  closeAi(); save(); render();
  showUndo(`Split "${prog.name}" listo, con ${plural(ids.length, 'rutina')}`, () => {
    db.routines = db.routines.filter(r => !ids.includes(r.id));
    const p2 = db.programs.find(x => x.id === prog.id);   // al guardar, la app puede volver a cargar los datos
    if (p2) Object.assign(p2, { name: before.name, weeks: before.weeks, days: before.days });
    db.plan = before.plan;
    save(); render();
  });
}
$ai.addEventListener('click', e => {
  const a = e.target.closest('[data-ai]');
  if (!a || !aiCtx) return;
  const k = a.dataset.ai, c = aiCtx;
  if (k === 'close') closeAi();
  else if (k === 'save') aiSave();
  else if (k === 'retry') aiMake(c.kind, c.target);
  else if (k === 'back') { c.state = 'done'; drawAi(); }
  else if (k === 'report') {
    cloud.aiPlan({ report: { frase: c.frase, plan: c.plan } }).catch(() => {});
    a.outerHTML = '<span class="muted small">Gracias, lo vamos a revisar</span>';
  }
});
$ai.addEventListener('submit', e => {
  e.preventDefault();
  if (!aiCtx || !e.target.matches('[data-ai-form="redo"]')) return;
  const cambio = e.target.elements.cambio.value.trim();
  if (!cambio) { notice('Escribe qué quieres cambiar (ej. "sin sentadilla" o "más corta").'); return; }
  aiMake(aiCtx.kind, aiCtx.target, cambio);
});

// Añade el programa listo a Mis programas (con sus rutinas), sin cambiar tu plan: lo puedes usar o
// tomarlo como base, cambiarlo y enviárselo a un atleta
function addReadyProgram(p) {
  const lv = p.levels[progLevel], keys = progKeys(lv), ids = {};
  for (const k of keys) { const r = routineFromProgram(lv.routines[k]); db.routines.push(r); ids[k] = r.id; }
  let name = `${p.name} ${p.days} días · ${LEVELS[progLevel]}`;
  for (let n = 2; db.programs.some(x => sameName(x.name, name)); n++) name = `${p.name} ${p.days} días · ${LEVELS[progLevel]} ${n}`;
  const prog = { id: uid(), name, weeks: 1, days: [{ r: lv.week.map(k => (k ? ids[k] : null)) }] };
  db.programs.push(prog);
  // Si no tienes un plan en uso, queda activo de una (así Inicio te dice qué toca hoy); si tienes uno, se pregunta
  const before = db.plan ? clone(db.plan) : null;
  const inUse = !!(db.plan && db.plan.days.some(w => w.r.some(Boolean)));
  if (!inUse) activateProgram(prog);
  save();
  go('#/miprograma/' + prog.id);
  const added = Object.values(ids);
  const undo = () => {
    db.routines = db.routines.filter(r => !added.includes(r.id));
    db.programs = db.programs.filter(x => x !== prog);
    db.plan = before;
    save();
    location.replace('#/listos');
  };
  // Después de cambiar de pantalla (al cambiar de pantalla se esconden los avisos)
  setTimeout(async () => {
    if (!inUse) { showUndo(`"${name}" añadido y activado: en Inicio verás qué toca cada día`, undo); return; }
    const act = activeProgram();
    if (await ask(`¿Empezar a usar "${name}" ahora?

Dejarás de usar "${(act && act.name) || 'tu split actual'}" (no se borra, sigue en Mis splits).`, 'Usar este')) {
      activateProgram(prog); save(); render();
      showUndo(`"${name}" es tu split activo`, undo);
    } else showUndo(`Añadido a Mis splits con ${plural(keys.length, 'rutina')}`, undo);
  }, 100);
}

// ---------- Guías de técnica ----------
// Cada ejercicio de la rutina puede tener su guía (ex.guide = id, o 'none' si elegiste "sin guía").
// Si no elegiste ninguna, se busca por el nombre (o sus alias: "Banca" → Press banca).
const GUIDE_BY_ID = new Map(GUIDES.map(g => [g.id, g]));
const GUIDES_MERGED = { 'aperturas-maquina': 'pec-deck' };   // guía eliminada → la que la reemplaza
for (const [a, b] of Object.entries(GUIDES_MERGED)) GUIDE_BY_ID.set(a, GUIDE_BY_ID.get(b));
// Ejercicios de un músculo en orden alfabético (las variantes quedan junto a su ejercicio base)
const guidesOf = z => GUIDES.filter(g => g.zone === z).sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
const guideKey = s => normText(String(s || '')).replace(/[^a-z0-9ñ]+/g, ' ').trim();
let guideNames = null;
function guideByName(name) {
  if (!guideNames) {
    guideNames = new Map();
    for (const g of GUIDES) for (const n of [g.name, ...g.alias]) guideNames.set(guideKey(n), g);
  }
  return guideNames.get(guideKey(name)) || null;
}
const guideFor = (name, chosen) => (chosen === 'none' ? null : GUIDE_BY_ID.get(chosen) || guideByName(name));
// Palabras del músculo de cada guía (su grupo + otros nombres comunes del músculo)
const ZONE_WORDS = { core: 'abdominales abdomen', pantorrilla: 'pantorrillas gemelos', gluteo: 'gluteos', femoral: 'isquiotibiales isquios',
  cuadriceps: 'piernas', aductores: 'aductor', antebrazo: 'antebrazos', 'espalda-baja': 'lumbar lumbares', 'hombro-anterior': 'hombros deltoides',
  'hombro-lateral': 'hombros deltoides', 'hombro-posterior': 'hombros deltoides', espalda: 'dorsal dorsales' };
const zoneWords = z => guideKey(`${GUIDE_ZONES[z] || ''} ${ZONE_WORDS[z] || ''}`).split(' ').filter(Boolean);
// Búsqueda por palabras (sin tildes): "press incl" encuentra Press inclinado. También por músculo: "ante" muestra
// todos los de antebrazo (después de los que coinciden por el nombre)
function searchGuides(q, limit = 6) {
  const words = guideKey(q).split(' ').filter(Boolean);
  if (!words.length) return [];
  const hits = [];
  for (const g of GUIDES) {
    const texts = [g.name, ...g.alias].map(guideKey);
    const all = texts.join(' ').split(' '), zw = zoneWords(g.zone);
    const has = w => all.some(t => t.startsWith(w));
    if (!words.every(w => has(w) || zw.some(t => t.startsWith(w)))) continue;
    // Solo por el músculo: primero el músculo cuyo nombre empieza así ("ante" → Antebrazo antes que Hombro anterior)
    if (!words.every(has)) { hits.push({ g, score: words.every(w => has(w) || zw[0].startsWith(w)) ? 4 : 5 }); continue; }
    // Primero los que coinciden por el nombre principal; después los que coinciden solo por un alias
    const phrase = words.join(' '), nameWords = texts[0].split(' ');
    // Si escribiste justo el nombre o un sinónimo, ese va primero ("curl barra z" → Curl con barra Z)
    const score = texts.includes(phrase) ? -1 : texts[0].startsWith(phrase) ? 0 : words.every(w => nameWords.some(t => t.startsWith(w))) ? 1 : texts.some(t => t.startsWith(phrase)) ? 2 : 3;
    hits.push({ g, score });
  }
  // A igual puntaje, en orden alfabético (cada ejercicio queda junto a sus variantes, como en la lista por músculo)
  return hits.sort((a, b) => a.score - b.score || a.g.name.localeCompare(b.g.name, 'es')).slice(0, limit).map(h => h.g);
}

let guideView = null;   // índice del ejercicio (en el entrenamiento) cuya guía está abierta
let modalPushed = false;   // hay un paso extra en el historial para que "atrás" cierre la ventana
function syncModalHistory() {
  const open = !!guidePick || guideView != null || exploreOpen || !!swapPick;
  if (open && !modalPushed) { history.pushState({ modal: 1 }, ''); modalPushed = true; }
  else if (!open && modalPushed) { modalPushed = false; history.back(); }
}
window.addEventListener('popstate', () => {
  if (!modalPushed) return;
  modalPushed = false;
  if (guidePick || guideView != null || exploreOpen || swapPick) { guidePick = null; guideView = null; exploreOpen = false; exploreView = null; swapPick = null; render(); }
});
let guidePick = null;   // { rid, exId, q } elegir la guía de un ejercicio a mano
const zoneOf = ex => { const g = guideFor(ex.name, ex.guide); return g ? GUIDE_ZONES[g.zone] : ''; };

// Cambiar un ejercicio del entreno (máquina ocupada, otra variante…). Cada alternativa es otro ejercicio con su propio
// historial, así no se mezclan los pesos. La rutina las recuerda en ex.alts = [{ id, name, unit, guide }]
let swapPick = null;   // { i, always, confirm } ejercicio del entreno que vas a cambiar (confirm: el elegido, falta decir hasta cuándo)
const routineExOf = (d, dx) => { const r = d.routineId && !dx.extra && db.routines.find(x => x.id === d.routineId);
  return r ? r.exercises.find(e => e.id === (dx.swapOf || dx.exerciseId)) || null : null; };
const PLAN_KEYS = ['rest', 'rir', 'goalSets', 'goalReps', 'goalRepsBy', 'goalRir', 'goalRirBy', 'dropset', 'bw', 'side'];
const planOf = x => Object.fromEntries(PLAN_KEYS.filter(k => x[k] != null && x[k] !== false).map(k => [k, Array.isArray(x[k]) ? [...x[k]] : x[k]]));
const altOf = x => ({ id: x.id, name: x.name, unit: x.unit, ...(x.guide && x.guide !== 'none' ? { guide: x.guide } : {}), ...planOf(x), own: true });
// Configuración con la que se entrena una alternativa: la suya, o (alternativas antiguas) la del ejercicio de la rutina
const altPlan = (rex, id) => { const a = rex && (rex.alts || []).find(x => x.id === id); return a && a.own ? a : null; };
// El ejercicio pasa a otra máquina (o vuelve a la principal): las referencias en gris son las de esa máquina
function remachine(d, i, machine) {
  const ex = d.exercises[i];
  if (machine) ex.machine = machine; else delete ex.machine;
  if (ex.progAt != null) return;   // con progresión, los pesos salen de la progresión
  const g = draftGym(d), rid = ex.extra ? null : d.routineId;
  const pv = lastFor(ex.exerciseId, beforeIndex(d), rid, g, machine || '') || lastFor(ex.exerciseId, beforeIndex(d), null, g, machine || '');
  const fresh = prefillSets(pv, ex.rir, ex.sets.length);
  ex.sets = ex.sets.map((st, j) => {
    const fr = fresh[j] || {}, o = { ...st };
    for (const k of ['pw', 'pr', 'pr2', 'prir', 'pnote']) { if (fr[k] !== undefined) o[k] = fr[k]; else delete o[k]; }
    return o;
  });
  if (d.comeback) comebackEx(d, ex);
}
function swapSheetHtml() {
  const d = db.draft, dx = swapPick && d && d.exercises[swapPick.i];
  if (!dx) return '';
  const rex = routineExOf(d, dx);
  if (swapPick.confirm && rex) {
    const to = swapPick.confirm.name;
    return `<div class="modal-wrap">
    <div class="modal-back" data-action="swap-confirm-no"></div>
    <section class="modal card swap-confirm" role="dialog" aria-modal="true" aria-label="¿Hasta cuándo?">
      <h2>¿Cambiar ${esc(dx.name)} por ${esc(to)}?</h2>
      <button class="btn block swap-choice" data-action="swap-confirm" data-v="0"><strong>Solo hoy</strong>
        <span>La próxima vez tu rutina vuelve a ${esc(rex.name)}.</span></button>
      <button class="btn block swap-choice" data-action="swap-confirm" data-v="1"><strong>Siempre en la rutina</strong>
        <span>${esc(to)} queda en tu rutina en vez de ${esc(rex.name)}.</span></button>
      <p class="muted small" style="margin:0">Cada uno guarda sus propios pesos.</p>
      <button class="btn ghost block" data-action="swap-confirm-no">Cancelar</button>
    </section>
  </div>`;
  }
  const g = guideFor(dx.name, dx.guide);
  const lastTxt = a => lastSetText(a.id);
  const alts = [...(rex && dx.swapOf ? [{ ...altOf(rex), orig: true }] : []), ...(rex ? rex.alts || [] : [])].filter(a => a.id !== dx.exerciseId);
  const others = swapOthers(dx, alts, rex, g, swapPick.q);
  const altRow = a => pickRow(a, `data-action="swap-to" data-id="${a.id}"`, `${a.orig ? 'Volver a ' : ''}${esc(a.name)}`, lastTxt(a),
    a.orig ? '<span class="chev">›</span>' : `<button class="btn small-btn" data-action="swap-alt-edit" data-id="${a.id}" aria-label="Editar ${esc(a.name)}">Editar</button>
        <button class="icon small danger" data-action="swap-alt-del" data-id="${a.id}" aria-label="Quitar ${esc(a.name)} de tus alternativas">${TRASH_ICON}</button>`);
  return `<div class="modal-wrap">
    <div class="modal-back" data-action="swap-close"></div>
    <section class="modal card guide-modal swap-modal" role="dialog" aria-modal="true" aria-label="Cambiar ejercicio">
      <div class="guide-head"><h2>Cambiar ${esc(dx.name)}</h2><button class="icon small" data-action="swap-close" aria-label="Cerrar">✕</button></div>
      ${(ms => `<h3 class="guide-zone">El mismo ejercicio, en otra máquina</h3>
      <p class="muted small" style="margin:0">¿La tuya está ocupada? Cada máquina guarda sus propios pesos y marcas.</p>
      <div class="gym-chips">${[{ id: '', name: 'Principal' }, ...ms].map(m => { const on = (dx.machine || '') === m.id;
        return `<button class="chip toggle ${on ? 'on' : ''}" data-action="machine-pick" data-id="${m.id}" aria-pressed="${on}">${esc(m.name)}</button>`; }).join('')}
        ${swapPick.newMachine == null ? '<button class="chip" data-action="machine-new">+ Otra máquina</button>' : ''}</div>
      ${swapPick.newMachine != null ? `<div class="add-row" style="margin-top:0"><input data-bind="machine-name" value="${esc(swapPick.newMachine)}" maxlength="30" placeholder="Ej. la del fondo" aria-label="Nombre de la máquina" autocomplete="off"><button class="btn" data-action="machine-create">Usar</button></div>` : ''}`)(machinesOf(dx.exerciseId, draftGym(d)))}
      <hr class="swap-sep">
      <p class="muted small" style="margin:0">O cámbialo por otro ejercicio${rex ? '; después te pregunta si es solo hoy o siempre en la rutina' : ''}.</p>
      ${alts.length ? `<h3 class="guide-zone">Tus alternativas</h3><div class="guide-list">${alts.map(altRow).join('')}</div>` : ''}
      <h3 class="guide-zone">${g ? `Otros de ${GUIDE_ZONES[g.zone]}` : 'Otros ejercicios'}</h3>
      <input data-bind="swap-q" value="${esc(swapPick.q || '')}" placeholder="Buscar cualquier ejercicio" autocomplete="off" aria-label="Buscar ejercicio">
      <div class="guide-list swap-others">${swapOthersHtml(others, swapPick.q)}</div>
      <button class="btn block" data-action="swap-close">Cancelar</button>
    </section>
  </div>`;
}
// Tus ejercicios agrupados por su guía de técnica (rutinas, sus alternativas e historial), para no crear uno nuevo
// cuando ya lo tienes con otro nombre. Cada guía → [{ id, name, unit, hist }] (primero los de tus rutinas)
function myGuideMap() {
  const hist = new Set(db.workouts.flatMap(w => w.exercises.map(e => e.exerciseId)));
  const map = new Map(), seen = new Set();
  const add = (id, name, unit, guide) => {
    if (seen.has(id)) return;
    seen.add(id);
    const g = guideFor(name, guide);
    if (!g) return;
    if (!map.has(g.id)) map.set(g.id, []);
    map.get(g.id).push({ id, name, unit, hist: hist.has(id) });
  };
  for (const r of db.routines) for (const e of r.exercises) { add(e.id, e.name, e.unit, e.guide); for (const a of e.alts || []) add(a.id, a.name, a.unit, a.guide); }
  for (let k = db.workouts.length - 1; k >= 0; k--) for (const e of db.workouts[k].exercises) add(e.exerciseId, e.name, e.unit, e.guide);
  return map;
}
const mineFor = (map, gid) => { const l = map.get(gid) || []; return l.find(c => c.hist) || l[0] || null; };
const lastSetText = id => { const pv = lastFor(id, db.workouts.length, null, curGym()); const st = pv && pv.ex.sets[0];
  return st ? `Última vez ${fmtNum(st.w)} ${pv.ex.unit} × ${repsText(st)}` : 'Sin historial todavía'; };
// Otros ejercicios: los del mismo músculo, o al buscar, cualquiera por su nombre (con tu nombre si ya lo tienes)
function swapOthers(dx, alts, rex, g, q) {
  const map = myGuideMap(), taken = new Set([dx.exerciseId, ...(rex ? [rex.id] : []), ...alts.map(a => a.id)]);
  const busy = new Set(((db.draft || {}).exercises || []).filter(e => e !== dx).map(e => e.exerciseId));   // ya en este entreno
  const mine = gid => { const m = mineFor(map, gid); return m && !busy.has(m.id) ? m : null; };
  const skip = x => sameName(x.name, dx.name) || alts.some(a => sameName(a.name, x.name)) || (rex && sameName(rex.name, x.name))
    || (g && x.id === g.id) || (mine(x.id) && taken.has(mine(x.id).id));
  return (q && q.trim() ? searchGuides(q, 40) : g ? guidesOf(g.zone) : []).filter(x => !skip(x)).map(x => ({ ...x, mine: mine(x.id) }));
}
const swapOthersHtml = (list, q) => (list.length ? list.map(o => pickRow({ name: o.name, guide: o.id }, `data-action="swap-to" data-g="${o.id}"`,
    esc(o.mine ? o.mine.name : o.name), o.mine ? `Tu ejercicio · ${lastSetText(o.mine.id)}` : esc(o.musc))).join('')
  : `<p class="muted small" style="margin:0">${q && q.trim() ? 'No hay ejercicios con ese nombre.' : 'Busca un ejercicio por su nombre.'}</p>`);
// edit: después de cambiarlo se abre su editor (botón Editar de una alternativa)
async function swapExercise(alt, edit = false) {
  const d = db.draft, i = swapPick.i, dx = d && d.exercises[i];
  if (!dx) return;
  if (alt.id === dx.exerciseId) { if (edit) openAltEditor(d.routineId, routineExOf(d, dx), alt.id); return; }
  if (touchedEx(dx) && !await ask(`Ya anotaste series en "${dx.name}". ¿Cambiarlo igual? Esas series no se guardan.`, 'Cambiar')) return;
  const rex = routineExOf(d, dx), always = !!(rex && swapPick.always);
  // Nueva: parte con la configuración del ejercicio que reemplaza, y se abre para ajustarla
  const isNew = !!rex && alt.id !== rex.id && !(rex.alts || []).some(a => a.id === alt.id);
  if (isNew) (rex.alts ||= []).push({ ...planOf(rex), ...altOf(alt), ...planOf(rex), unit: alt.unit, own: true });   // la próxima vez es un toque
  if (always && alt.id !== rex.id) {   // la alternativa pasa a la rutina y el de antes queda como alternativa
    const a = rex.alts.find(x => x.id === alt.id), src = a && a.own ? a : rex;
    const plan = planOf(src);
    rex.alts = [altOf(rex), ...rex.alts.filter(x => x.id !== alt.id)];
    for (const k of PLAN_KEYS) delete rex[k];
    Object.assign(rex, { id: alt.id, name: alt.name, unit: alt.unit }, plan);
    if (alt.guide) rex.guide = alt.guide; else delete rex.guide;
  }
  const plan = (rex && alt.id !== rex.id && altPlan(rex, alt.id)) || rex || dx, { guide: _g, ...pf } = planFields(plan);
  d.exercises[i] = {
    exerciseId: alt.id, name: alt.name, unit: alt.unit, rest: plan.rest || 0, rir: !!plan.rir, ...pf,
    ...(alt.guide ? { guide: alt.guide } : {}), ...('ssNext' in dx ? { ssNext: dx.ssNext } : {}), ...(dx.extra ? { extra: true } : {}),
    ...(rex && alt.id !== rex.id ? { swapOf: rex.id } : {}),
    sets: prefillSets(lastFor(alt.id, db.workouts.length, dx.extra ? null : d.routineId, draftGym(d)) || lastFor(alt.id, db.workouts.length, null, draftGym(d)), dx.rir, plan.goalSets, plan.dropset),
  };
  d.done = (d.done || []).filter(x => x !== dx.exerciseId);
  swapPick = null;
  save();
  showNote(always ? `Ahora tu rutina usa ${alt.name}` : `Hoy haces ${alt.name}`);
  if (isNew || always || edit) return openAltEditor(d.routineId, rex, always ? null : alt.id);   // ajustar series, reps, RIR, descanso…
  render(); syncModalHistory();
}
// Abre el editor de la rutina en ese ejercicio (o su alternativa); "Listo" vuelve al entreno
function openAltEditor(rid, rex, altId) {
  const r = db.routines.find(x => x.id === rid), k = r ? r.exercises.indexOf(rex) : -1;
  if (k < 0) { render(); syncModalHistory(); return; }
  openEx = k; altEdit = altId; editReturn = true; swapPick = null;
  if (modalPushed) { modalPushed = false; location.replace(`#/rutina/${rid}`); }   // reemplaza el paso de la ventana
  else go(`#/rutina/${rid}`);
}
function pickSwap(alt) {
  const d = db.draft, rex = routineExOf(d, d.exercises[swapPick.i]);
  if (rex && alt.id !== rex.id) { swapPick.confirm = alt; render(); return; }
  swapPick.always = false;
  swapExercise(alt);
}
function setGuide(ctx, id) {
  const r = db.routines.find(x => x.id === ctx.rid), ex = r && (r.exercises.find(e => e.id === ctx.exId) || r.exercises.flatMap(e => e.alts || []).find(a => a.id === ctx.exId));
  if (ex) ex.guide = id;
  const d = cur();
  const dx = d && d.exercises.find(e => e.exerciseId === ctx.exId);
  if (dx) dx.guide = id;
  save();
}
const guideItem = g => pickRow({ name: g.name, guide: g.id }, `data-action="guide-set" data-g="${g.id}"`, esc(g.name), esc(g.musc));
function guideListHtml(q) {
  if (q && q.trim()) {
    const res = searchGuides(q, 30);
    return res.length ? res.map(guideItem).join('') : '<p class="muted small">No hay guías con ese nombre todavía.</p>';
  }
  return Object.entries(GUIDE_ZONES).map(([z, name]) => `<h3 class="guide-zone">${name}</h3>${guidesOf(z).map(guideItem).join('')}`).join('');
}
function guidePickerHtml() {
  if (!guidePick) return '';
  return `<div class="modal-wrap">
    <div class="modal-back" data-action="guide-pick-close"></div>
    <section class="modal card guide-modal" role="dialog" aria-modal="true" aria-label="Elegir guía de técnica">
      <div class="picker-top">
        <div class="guide-head"><h2>Elegir guía de técnica</h2><button class="icon small" data-action="guide-pick-close" aria-label="Cerrar">✕</button></div>
        <input data-bind="guide-q" placeholder="Buscar ejercicio" autocomplete="off" value="${esc(guidePick.q || '')}" aria-label="Buscar ejercicio">
      </div>
      <div class="guide-list">${guideListHtml(guidePick.q)}</div>
      <button class="btn ghost block" data-action="guide-set" data-g="none">Sin guía</button>
      <button class="btn block" data-action="guide-pick-close">Cancelar</button>
    </section>
  </div>`;
}
const guideBody = g => `${g.video
    ? `<video class="guide-video${g.sq ? ' sq' : ''}" src="${esc(g.video)}" autoplay muted loop playsinline preload="auto" data-action="vid-toggle" title="Toca para pausar"></video>`
    : ANIMS[g.id] && isLocal ? `<div class="guide-anim" data-anim="${g.id}" title="Toca para pausar"></div>` : ''}
  <h3>Puntos clave</h3>
  <ul class="guide-ul">${g.cues.map(c => `<li>${esc(c)}</li>`).join('')}</ul>
  <h3>Errores comunes</h3>
  <ul class="guide-ul bad">${g.errs.map(c => `<li>${esc(c)}</li>`).join('')}</ul>
  <p class="muted small" style="margin:0">Guía general. Si tienes una lesión o sientes dolor, consulta a un profesional.</p>`;

// ---------- Ver ejercicios por músculo (al editar una rutina): técnica y video antes de añadirlo ----------
let exploreOpen = false, exploreQ = '', exploreZone = '', exploreView = null, exploreScroll = 0, exploreChips = 0;   // lista abierta, búsqueda, grupo, ejercicio abierto
let exploreFor = 'rutina';   // 'rutina' (Editar rutina) o 'entreno' (se suma al entreno en curso)
// Cada ejercicio: video chico (play ahí mismo), nombre (abre su técnica) y Agregar
const inRoutine = g => { const list = exploreFor === 'entreno' ? (cur() || {}).exercises : (curRoutine() || {}).exercises;
  return !!list && list.some(e => sameName(e.name, g.name) || (guideFor(e.name, e.guide) || {}).id === g.id); };
const exploreItem = g => `<div class="explore-item">
    ${exThumb({ name: g.name, guide: g.id })}
    <button type="button" class="explore-name" data-action="explore-open" data-g="${g.id}"><strong>${esc(g.name)}</strong><span class="muted small">${esc(g.musc)}</span></button>
    ${inRoutine(g) ? '<button type="button" class="btn small-btn added" data-action="explore-add" data-g="' + g.id + '">Agregado ✓</button>'
      : `<button type="button" class="btn small-btn primary" data-action="explore-add" data-g="${g.id}">Agregar</button>`}</div>`;
// Lo escrito no es ninguno de la lista: se puede agregar como ejercicio propio
const customAddHtml = q => (q.trim() && !GUIDES.some(g => normText(g.name) === normText(q.trim()))
  ? `<button type="button" class="food-pick custom-add" data-action="explore-add-custom"><span class="grow"><strong>+ Agregar "${esc(q.trim())}"</strong><span class="muted small">Como ejercicio propio (sin video)</span></span></button>` : '');
function exploreListHtml() {
  if (exploreQ.trim()) {   // busca dentro del músculo elegido (o en todos)
    const res = searchGuides(exploreQ, 999).filter(g => !exploreZone || g.zone === exploreZone).slice(0, 60);
    return (res.length ? res.map(exploreItem).join('')
      : `<p class="muted small">No hay ejercicios${exploreZone ? ` de ${GUIDE_ZONES[exploreZone]}` : ''} con ese nombre todavía.</p>`) + customAddHtml(exploreQ);
  }
  return Object.entries(GUIDE_ZONES).filter(([z]) => !exploreZone || z === exploreZone)
    .map(([z, name]) => `<h3 class="guide-zone">${name}</h3>${guidesOf(z).map(exploreItem).join('')}`).join('');
}
function exploreSheetHtml() {
  if (!exploreOpen) return '';
  const g = exploreView && GUIDE_BY_ID.get(exploreView);
  const inner = g
    ? `<div class="guide-head"><button class="icon small" data-action="explore-back" aria-label="Volver a la lista">‹</button><h2 class="grow">${esc(g.name)}</h2><button class="icon small" data-action="explore-close" aria-label="Cerrar">✕</button></div>
       <span class="muted small">Trabaja: ${esc(g.musc)}</span>
       ${guideBody(g)}
       ${inRoutine(g) ? `<button class="btn block added" data-action="explore-add">Agregado ${exploreFor === 'entreno' ? 'al entrenamiento' : 'a la rutina'} ✓</button>`
         : `<button class="btn primary block" data-action="explore-add">Agregar a ${exploreFor === 'entreno' ? 'este entrenamiento' : 'esta rutina'}</button>`}
       <button class="btn block" data-action="explore-back">Volver a la lista</button>`
    : `<div class="picker-top">
         <div class="guide-head"><h2>Agregar ejercicio</h2><button class="icon small" data-action="explore-close" aria-label="Cerrar">✕</button></div>
         <input type="search" data-bind="explore-q" placeholder="Busca o escribe el nombre" value="${esc(exploreQ)}" autocomplete="off" aria-label="Buscar ejercicio">
         <div class="explore-zones">${[['', 'Todos'], ...Object.entries(GUIDE_ZONES)]
           .map(([z, n]) => `<button type="button" class="chip toggle ${z === exploreZone ? 'on' : ''}" data-action="explore-zone" data-z="${z}">${n}</button>`).join('')}</div>
       </div>
       <p class="muted small" style="margin:0">Toca el nombre para ver su técnica, o Agregar para sumarlo ${exploreFor === 'entreno' ? 'al entrenamiento' : 'a la rutina'}.</p>
       <div class="guide-list explore-list">${exploreListHtml()}</div>`;
  return `<div class="modal-wrap">
    <div class="modal-back" data-action="explore-close"></div>
    <section class="modal card guide-modal explore-sheet" role="dialog" aria-modal="true" aria-label="${g ? `Técnica de ${esc(g.name)}` : 'Ejercicios por músculo'}">${inner}</section>
  </div>`;
}

function guideViewHtml() {
  const d = cur(), ex = d && d.exercises[guideView];
  if (!ex) return '';
  const g = guideFor(ex.name, ex.guide);
  const body = g
    ? `<span class="muted small">${guideKey(g.name) === guideKey(ex.name) ? '' : `${esc(g.name)} · `}Trabaja: ${esc(g.musc)}</span>
       ${guideBody(g)}
       ${(ex.guide && ex.guide !== 'none') || guideKey(g.name) === guideKey(ex.name) ? ''   // elegida o con el mismo nombre: es esa
         : '<button class="link small" data-action="guide-change" style="justify-self:start">¿No es este ejercicio? Cambiar guía</button>'}`
    : `<p class="muted" style="margin:0">Todavía no hay guía para este ejercicio.</p>
       <button class="btn block" data-action="guide-change">Elegir una guía</button>
       <a class="btn primary block center" href="https://ig.me/m/${IG_USER}" target="_blank" rel="noopener">Pide esta guía</a>
       <span class="muted small">Se abre un mensaje a @${IG_USER} en Instagram. Cuéntanos qué ejercicio es.</span>`;
  return `<div class="modal-wrap">
    <div class="modal-back" data-action="guide-close"></div>
    <section class="modal card guide-modal" role="dialog" aria-modal="true" aria-label="Técnica de ${esc(ex.name)}">
      <div class="guide-head"><h2>Técnica · ${esc(ex.name)}</h2><button class="icon small" data-action="guide-close" aria-label="Cerrar">✕</button></div>
      ${body}
    </section>
  </div>`;
}

// ---------- Quiz entre series ----------
// Al empezar un descanso aparece una pregunta corta (Quiz Gymbro / Gymsis). Es opcional: se apaga con
// "No mostrar más" o en Cuenta. Lo que ya viste y tu puntaje se guardan en este teléfono.
const quizKey = () => `desdel-quiz-${user.uid}`;
function quizState() { try { return JSON.parse(localStorage.getItem(quizKey())) || {}; } catch (e) { return {}; } }
function saveQuizState(st) { try { localStorage.setItem(quizKey(), JSON.stringify(st)); } catch (e) { /* sin almacenamiento */ } }
const quizOn = () => !quizState().off;
const quizName = () => (db.body.sex === 'h' ? 'Quiz Gymbro' : db.body.sex === 'm' ? 'Quiz Gymsis' : 'Quiz Gym');
let quizCur = null;   // { q, order: orden de las alternativas, picked: alternativa elegida o null, hidden }

// Primero las que nunca viste; después repasa las que fallaste o las que viste hace más tiempo
function pickQuiz() {
  const st = quizState(), seen = st.seen || {}, wrong = st.wrong || [];
  let pool = QUIZ.filter(x => !seen[x[0]]);
  // Entre las nuevas, aprox. 1 de cada 3 es difícil
  const hard = pool.filter(x => x[6] === 2), basic = pool.filter(x => x[6] !== 2);
  if (hard.length && basic.length) pool = Math.random() < 0.35 ? hard : basic;
  if (!pool.length) {
    // Las falladas vuelven para aprenderlas, pero no al tiro: después de 2 días y de otras 20 preguntas
    const recent = new Set(Object.entries(seen).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([id]) => id));
    const missed = QUIZ.filter(x => wrong.includes(x[0]) && !recent.has(x[0]) && Date.now() - (seen[x[0]] || 0) > 2 * 864e5);
    pool = missed.length && Math.random() < 0.6 ? missed : QUIZ.filter(x => !recent.has(x[0])).sort((a, b) => seen[a[0]] - seen[b[0]]).slice(0, 20);
    if (!pool.length) pool = QUIZ;
  }
  const q = pool[Math.floor(Math.random() * pool.length)];
  const order = q[3].map((_, k) => k);
  for (let k = order.length - 1; k > 0; k--) { const j = Math.floor(Math.random() * (k + 1)); [order[k], order[j]] = [order[j], order[k]]; }
  st.seen = { ...seen, [q[0]]: Date.now() };
  saveQuizState(st);
  return { q, order, picked: null, hidden: false };
}
// Al empezar un descanso: pregunta nueva (si la anterior quedó sin responder, se mantiene)
function startQuiz() {
  if (!quizOn()) return;
  if (!quizCur || quizCur.picked != null || quizCur.hidden) quizCur = pickQuiz();
  paintQuiz();
}
function answerQuiz(k) {
  if (!quizCur || quizCur.picked != null) return;
  quizCur.picked = k;
  const st = quizState(), id = quizCur.q[0], ok = k === quizCur.q[4];
  st.n = (st.n || 0) + 1;
  if (ok) st.ok = (st.ok || 0) + 1;
  const wrong = (st.wrong || []).filter(x => x !== id);
  st.wrong = ok ? wrong : [...wrong, id];
  saveQuizState(st);
  paintQuiz();
}
function quizHtml() {
  const [, cat, text, opts, right, why, level] = quizCur.q, picked = quizCur.picked, done = picked != null, st = quizState();
  return `<div class="quiz-top"><strong>${quizName()}</strong><span class="muted small">${QUIZ_CATS[cat]}</span>
      <button class="icon small" data-action="quiz-hide" aria-label="Cerrar pregunta">✕</button></div>
    <p class="quiz-q">${esc(text)}</p>
    <div class="quiz-opts">${quizCur.order.map(k => `<button class="btn quiz-opt ${done && k === right ? 'ok' : done && k === picked ? 'bad' : ''}"
      data-action="quiz-ans" data-k="${k}" ${done ? 'disabled' : ''}>${esc(opts[k])}</button>`).join('')}</div>
    ${done
      ? `<p class="quiz-why"><strong>${picked === right ? '¡Correcto!' : 'Casi.'}</strong> ${esc(why)}</p>
         <div class="quiz-end"><span class="muted small">Llevas ${st.ok || 0} de ${st.n || 0} correctas</span>
           <button class="btn small-btn" data-action="quiz-next">Otra pregunta</button></div>`
      : '<button class="link quiz-off" data-action="quiz-off">No mostrar más</button>'}`;
}
// Se muestra mientras corre el descanso, justo debajo de las series. La primera vez que aparece una pregunta,
// la pantalla baja lo justo para que se vea entera (sin tapar las series).
let quizShown = null;
function paintQuiz() {
  const el = $app.querySelector('#quizcard');
  if (!el) return;
  const show = !!(quizCur && !quizCur.hidden && db.draft && db.draft.timer && routeParts()[0] === 'entrenar');
  el.hidden = !show;
  if (show) el.innerHTML = quizHtml();
  if (show && quizShown !== quizCur) {
    quizShown = quizCur;
    requestAnimationFrame(() => el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  }
}


// Actualiza solo los textos del cronómetro (sin redibujar la pantalla)
const DONE_SHOW = 8;   // segundos que se ve "¡A darle!" antes de desaparecer
function paintTimer() {
  if (viewing) { const el = $app.querySelector('.vt-text'); if (el) el.textContent = viewTrainText(); return; }
  const d = db.draft;
  if (d && d.timer && Date.now() - d.timer.endsAt > DONE_SHOW * 1000) { setTimer(null); return; }
  const t = routeParts()[0] === 'entrenar' && d && d.timer ? d.timer : null;
  const left = t ? Math.ceil((t.endsAt - Date.now()) / 1000) : 0;

  if (!d) return;
  if (routeParts()[0] === 'entrenar') {
    const sub = $app.querySelector('.bar .sub');
    if (sub) sub.textContent = sub.textContent.replace(/Duración .*$/, `Duración ${elapsedClock(d.start)}`);
  }
  $app.querySelectorAll('[data-rest]').forEach(b => {
    const i = +b.dataset.rest;
    if (!d.exercises[i]) return;
    const active = t && t.i === i;
    b.classList.toggle('running', !!active && left > 0);
    b.classList.toggle('done', !!active && left <= 0);
    const pre = b.dataset.pre || '';
    b.textContent = !active ? `Descanso ${pre}${fmtRest(d.exercises[i].rest)}` : left > 0 ? `Descanso ${pre}${fmtRest(left)}` : '¡A darle!';
  });

  const bar = document.getElementById('restbar');
  if (!bar) return;
  bar.hidden = !t;
  if (!t) return;
  const ex = d.exercises[t.i];
  bar.classList.toggle('done', left <= 0);
  bar.querySelector('.rb-text').textContent = left > 0
    ? `Descanso ${fmtRest(left)} · ${ex ? ex.name : ''}`
    : `¡A darle! · ${ex ? ex.name : ''}`;
}

setInterval(paintTimer, 500);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    paintTimer();
    if (db.draft && db.draft.timer) keepScreenOn(true);
    // Si la app quedó abierta y es un día nuevo, vuelve a preguntar por el sueño (en la pantalla en que estés)
    if (status === 'ready' && user && !['entrenar', 'editar', 'chat'].includes(routeParts()[0]) && localStorage.getItem(sleepAskedKey()) !== todayKey()) refresh();
  }
});

// ---------- Sincronización con la nube ----------
// Texto estable de un valor (mismas claves en el mismo orden) para comparar versiones
function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().filter(k => v[k] !== undefined)
      .map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}
const clone = v => JSON.parse(JSON.stringify(v));
// El peso corporal solo se incluye si hay registros: así un teléfono con la versión anterior
// no ve una diferencia y no sobrescribe en la nube los pesos anotados en otro teléfono
const hasWater = w => !!w && (w.goalMl != null || Object.keys(w.days || {}).length > 0 || (w.quick || []).length > 0);
const mainData = () => ({
  routines: db.routines, notes: db.notes,
  ...(db.bodyweight.length ? { bodyweight: db.bodyweight } : {}),
  ...(db.sleep.length ? { sleep: db.sleep } : {}),
  ...(db.skinfolds.length ? { skinfolds: db.skinfolds } : {}),
  ...(db.measures.length ? { measures: db.measures } : {}),
  ...(db.programs.length ? { programs: db.programs } : {}),
  ...(hasBody(db.body) ? { body: db.body } : {}),
  ...(db.plan ? { plan: db.plan } : {}),
  ...(db.planLog && db.planLog.length ? { planLog: db.planLog } : {}),
  ...(hasWater(db.water) ? { water: db.water } : {}),
  ...(hasNutrition(db.nutrition) ? { nutrition: db.nutrition } : {}),
});
function hasNutrition(n) { return !!n && ((n.foods || []).length > 0 || (n.diets || []).length > 0); }
const byDate = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

function hasUnsynced() {
  if (!user) return false;
  if (stable(mainData()) !== synced.main) return true;
  if (db.workouts.some(w => stable(w) !== synced.w[w.id])) return true;
  return Object.keys(synced.w).some(id => !db.workouts.some(w => w.id === id));
}

let syncTimer = null, syncing = false, syncAgain = false;
function scheduleSync() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(sync, 800);
}

// Sube a la nube lo que cambió desde la última vez. Sin internet, Firebase espera y lo sube al volver.
async function sync() {
  if (!user || status !== 'ready' || viewing) return;
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  const uid = user.uid;
  paintSync();
  try {
    const m = stable(mainData());
    if (m !== synced.main) {
      await cloud.putMain(uid, clone(mainData()));
      synced.main = m;
    }
    for (const w of [...db.workouts]) {
      const j = stable(w);
      if (synced.w[w.id] === j) continue;
      await cloud.putWorkout(uid, clone(w));
      synced.w[w.id] = j;
    }
    for (const id of Object.keys(synced.w)) {
      if (db.workouts.some(w => w.id === id)) continue;
      await cloud.removeWorkout(uid, id);
      delete synced.w[id];
    }
  } catch (e) { /* se reintenta en el próximo cambio o al volver internet */ }
  syncing = false;
  if (!user || user.uid !== uid) return;     // se cerró sesión mientras subía
  persistLocal();
  paintSync();
  if (syncAgain) { syncAgain = false; sync(); }
}

// Cambios que llegan desde otro dispositivo. Si aquí hay cambios sin subir, ganan los de aquí.
function applyRemoteMain(data) {
  if (viewing) { viewing.queued.push(() => applyRemoteMain(data)); return; }   // se aplica al volver a tus datos
  const bw = data.bodyweight || [], sl = data.sleep || [], body = data.body || {}, plan = data.plan || null, sk = data.skinfolds || [], ms = data.measures || [], pgs = data.programs || [];
  const water = hasWater(data.water) ? { ...emptyWater(), ...data.water } : emptyWater();
  const remote = {
    routines: data.routines || [], notes: data.notes || {},
    ...(bw.length ? { bodyweight: bw } : {}),
    ...(sl.length ? { sleep: sl } : {}),
    ...(sk.length ? { skinfolds: sk } : {}),
    ...(ms.length ? { measures: ms } : {}),
    ...(pgs.length ? { programs: pgs } : {}),
    ...(hasBody(body) ? { body } : {}),
    ...(plan ? { plan } : {}),
    ...(Array.isArray(data.planLog) && data.planLog.length ? { planLog: data.planLog } : {}),
    ...(hasWater(water) ? { water } : {}),
    ...(hasNutrition(data.nutrition) ? { nutrition: data.nutrition } : {}),
  };
  const r = stable(remote), local = stable(mainData());
  if (local !== synced.main) return;
  synced.main = r;
  if (r !== local) { db.routines = remote.routines; db.notes = remote.notes; db.bodyweight = bw; db.sleep = sl; db.skinfolds = sk; db.measures = ms; db.programs = pgs; db.body = body; db.plan = plan; db.planLog = data.planLog || []; planSeen = stable(plan || null); db.water = water; db.nutrition = hasNutrition(data.nutrition) ? { ...emptyNutrition(), ...data.nutrition } : emptyNutrition(); refresh(); }
  persistLocal();
}

function applyRemoteWorkouts(changes, maxAt = 0) {
  if (viewing) { viewing.queued.push(() => applyRemoteWorkouts(changes, maxAt)); return; }
  let changed = false;
  if (maxAt > (synced.wAt || 0)) synced.wAt = maxAt;
  for (const c of changes) {
    const idx = db.workouts.findIndex(w => w.id === c.id);
    const localJ = idx >= 0 ? stable(db.workouts[idx]) : undefined;
    const dirty = localJ !== synced.w[c.id];
    if (c.type === 'removed') {
      if (idx >= 0 && !dirty) { db.workouts.splice(idx, 1); changed = true; }
      if (!dirty || idx < 0) delete synced.w[c.id];
      continue;
    }
    if (dirty && idx >= 0) continue;
    const j = stable(c.data);
    if (idx < 0) { db.workouts.push(c.data); changed = true; }
    else if (localJ !== j) { db.workouts[idx] = c.data; changed = true; }
    synced.w[c.id] = j;
  }
  if (changed) { db.workouts.sort(byDate); refresh(); }
  persistLocal();
}

// Redibuja con los datos nuevos, salvo que estés escribiendo en ese momento
let refreshPending = false;
function refresh() {
  if (document.activeElement && document.activeElement.matches('#app input')) { refreshPending = true; return; }
  render();
}

// ---------- Sesión ----------
let stopListening = () => {};

// Arma los datos de la app con lo que llega de la nube (tuyos, o de un atleta si eres su coach)
function dbFromCloud(main, workouts) {
  const d = emptyDb();
  if (main) {
    d.routines = main.routines || [];
    d.notes = main.notes || {};
    d.bodyweight = main.bodyweight || [];
    d.sleep = main.sleep || [];
    d.skinfolds = main.skinfolds || [];
    d.measures = main.measures || [];
    d.programs = main.programs || [];
    d.body = main.body || {};
    d.plan = main.plan || null;
    d.planLog = main.planLog || [];
    d.water = hasWater(main.water) ? { ...emptyWater(), ...main.water } : emptyWater();
    d.nutrition = hasNutrition(main.nutrition) ? { ...emptyNutrition(), ...main.nutrition } : emptyNutrition();
  }
  d.workouts = workouts.sort(byDate);
  return d;
}

// Primera vez en este teléfono: descarga todo desde la nube
async function loadFromCloud() {
  const { main, workouts, wAt } = await cloud.fetchAll(user.uid);
  db = dbFromCloud(main, workouts);
  synced = emptySynced();
  if (main) synced.main = stable(mainData());
  for (const w of db.workouts) synced.w[w.id] = stable(w);
  synced.wAt = wAt || 0;
}

// Sube a la cuenta lo que se guardó en este teléfono antes de tener cuenta
function migrateLegacy(legacy) {
  const cloudEmpty = !db.routines.length && !db.workouts.length;
  const merge = cloudEmpty || window.confirm(
    `Este celular tiene ${plural(legacy.routines.length, 'rutina')} y ${plural(legacy.workouts.length, 'entrenamiento')} ` +
    'guardados de antes de tener cuenta.\n\n¿Agregarlos a tu cuenta?');
  if (merge) {
    for (const r of legacy.routines) if (!db.routines.some(x => x.id === r.id)) db.routines.push(r);
    for (const w of legacy.workouts) if (!db.workouts.some(x => x.id === w.id)) db.workouts.push(w);
    db.workouts.sort(byDate);
    db.notes = { ...legacy.notes, ...db.notes };
    if (!db.draft && legacy.draft) db.draft = legacy.draft;
  }
  // Se guarda una copia por si acaso y se deja de usar
  localStorage.setItem(`${LEGACY_KEY}-respaldo`, localStorage.getItem(LEGACY_KEY));
  localStorage.removeItem(LEGACY_KEY);
}

async function handleUser(u) {
  authUser = u;
  stopListening();
  stopListening = () => {};
  stopSocial();
  if (!u) {
    user = null;
    progList = null; progFull.clear(); progUid = null;
    db = emptyDb();
    synced = emptySynced();
    status = 'signed-out';
    render();
    return;
  }

  user = { uid: u.uid, email: u.email, username: u.username || pendingUsername || '' };
  pendingUsername = null;
  let cached = null;
  try { cached = JSON.parse(localStorage.getItem(userKey(u.uid))); } catch (e) { /* sin copia local */ }

  if (cached && cached.db) {
    db = { ...emptyDb(), ...cached.db };
    synced = cached.synced || emptySynced();
  } else {
    status = 'booting';
    render();
    try { await loadFromCloud(); } catch (e) { status = 'load-error'; render(); return; }
  }
  if (authUser !== u) return;            // cambió la sesión mientras descargaba

  const legacy = readLegacy();
  if (legacy) migrateLegacy(legacy);
  // Estatura y sexo que pusiste al crear la cuenta
  const fresh = pendingBody !== null;
  if (pendingBody && Object.keys(pendingBody).length) db.body = { ...pendingBody, ...db.body };
  pendingBody = null;
  if (fresh && !tourSeen()) {
    tourOpen = true; tourStep = 0; setTourSeen();
    try { localStorage.setItem(sleepAskedKey(), todayKey()); } catch (e) { /* sin almacenamiento */ }
  }

  status = 'ready';
  planSeen = stable(db.plan || null);
  migrateLoosePlan();
  if ([unitWeightFoods(), autoUnilateral(), fixJalonGironda(), splitSwapClashes(), renameOldGuideNames(), relinkGuideAlts(), unifyExerciseIds(), backfillWorkoutGuides(), syncHistoryNames()].some(Boolean)) save();
  // Si el teléfono cerró la app en medio del entrenamiento, al abrirla vuelves a él (no al inicio)
  if (firstOpen && db.draft && routeParts()[0] === '') location.replace('#/entrenar');
  firstOpen = false;
  persistLocal();
  stopListening = cloud.listen(u.uid, applyRemoteMain, applyRemoteWorkouts, synced.wAt || 0);
  startSocial(u.uid);
  startCoach(u.uid);
  startPush();
  loadMyPhoto(u.uid);
  sync();
  render();
  if (db.draft && db.draft.timer) keepScreenOn(true);
  importFromLink();
}

async function logout() {
  const pending = hasUnsynced();
  const msg = pending
    ? 'Hay cambios que todavía no se suben a la nube (sin internet). Si cierras sesión ahora, se pierden.\n\n¿Cerrar sesión igual?'
    : `¿Cerrar sesión?${db.draft ? ' Se descarta el entrenamiento en curso.' : ''} Tus datos quedan guardados en tu cuenta.`;
  if (!await ask(msg)) return;
  keepScreenOn(false);
  if (user) await disablePush();          // este teléfono deja de recibir los avisos de esta cuenta
  stopListening();
  stopSocial();
  if (user) localStorage.removeItem(userKey(user.uid));
  user = null;
  await cloud.logout();                  // Firebase avisa y se muestra la pantalla de acceso
  location.replace('#/');
}

const AUTH_ERRORS = {
  'auth/email-already-in-use': 'Ya existe una cuenta con ese correo. Inicia sesión.',
  'auth/invalid-email': 'El correo no es válido.',
  'auth/missing-email': 'Escribe tu correo.',
  'auth/weak-password': 'La contraseña debe tener al menos 6 caracteres.',
  'auth/missing-password': 'Escribe tu contraseña.',
  'auth/invalid-credential': 'Correo o contraseña incorrectos.',
  'auth/wrong-password': 'Correo o contraseña incorrectos.',
  'auth/user-not-found': 'Correo o contraseña incorrectos.',
  'auth/too-many-requests': 'Demasiados intentos. Espera unos minutos y vuelve a intentar.',
  'auth/network-request-failed': 'Sin conexión a internet.',
};
const authError = e => AUTH_ERRORS[e && e.code] || 'Algo salió mal. Intenta de nuevo.';

async function submitAuth(f) {
  const reg = f.dataset.form === 'register';
  const email = f.elements.email.value.trim();
  const password = f.elements.password.value;
  const username = reg ? f.elements.username.value.trim() : '';
  const $err = f.querySelector('.auth-error'), $btn = f.querySelector('button');
  const showError = text => { $err.textContent = text; $err.hidden = false; };

  if (!email) return showError('Escribe tu correo.');
  if (reg && !username) return showError('Escribe un nombre de usuario.');
  if (!password) return showError('Escribe tu contraseña.');
  const hText = reg ? f.elements.height.value.trim() : '', h = num(hText), sex = reg ? f.elements.sex.value : '';
  if (hText && (h == null || h < 100 || h > 250)) return showError('Escribe tu estatura en cm (ej. 175) o déjala vacía.');
  const yText = reg ? f.elements.birth.value.trim() : '', year = num(yText), thisYear = new Date().getFullYear();
  if (yText && (year == null || year < thisYear - 100 || year > thisYear - 10)) return showError('Escribe tu año de nacimiento (ej. 1998) o déjalo vacío.');

  $err.hidden = true;
  $btn.disabled = true;
  $btn.textContent = reg ? 'Creando cuenta…' : 'Entrando…';
  try {
    if (reg) {
      pendingUsername = username;
      pendingBody = { ...(hText ? { heightCm: Math.round(h) } : {}), ...(yText ? { birthYear: Math.round(year) } : {}), ...(sex ? { sex } : {}) };
      await cloud.register(email, password, username);
    }
    else await cloud.login(email, password);
    // handleUser se encarga del resto cuando Firebase confirma la sesión
  } catch (e) {
    pendingUsername = null;
    pendingBody = null;
    showError(authError(e));
    $btn.disabled = false;
    $btn.textContent = reg ? 'Crear cuenta' : 'Entrar';
  }
}

async function resetPassword() {
  const email = ($app.querySelector('[name="email"]') || {}).value?.trim();
  if (!email) { notice('Escribe tu correo arriba y vuelve a tocar "¿Olvidaste tu contraseña?".'); return; }
  try {
    await cloud.resetPassword(email);
    notice(`Si existe una cuenta con ${email}, te llegará un correo para crear una contraseña nueva. Revisa también la carpeta de spam.`);
  } catch (e) {
    notice(authError(e));
  }
}

// ---------- Acciones ----------
$app.addEventListener('click', async e => {
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled) return;
  const { action, id } = el.dataset;
  const i = +el.dataset.i, j = +el.dataset.j;
  if (action !== 'mark-why') markWhy = null;   // tocar otra cosa cierra la tarjeta del ícono
  if (action !== 'set-menu') setMenuOpen = null;   // elegir una opción (o tocar otra cosa) cierra el menú de la serie
  if (viewing && !viewAllowed(action)) { notice(viewOnlyMsg()); return; }

  switch (action) {
    case 'back':
      goBack();
      break;

    // Modo coach
    case 'view-exit':
      exitViewing();
      break;
    case 'view-train':   // vuelve a tu entreno en curso
      exitViewing();
      location.replace('#/entrenar');
      break;
    case 'coach-on':
      setCoachMode(true);
      break;
    case 'coach-off':
      if (await ask('¿Desactivar el modo coach? Tus atletas siguen vinculados; los vuelves a ver al activarlo de nuevo.', 'Desactivar')) setCoachMode(false);
      break;
    case 'coach-send': {
      const text = coachInviteText(me().body.coachCode);
      if (navigator.share) navigator.share({ text }).catch(() => {});
      else window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank');
      break;
    }
    case 'coach-retry':
      coachCodeError = false;
      render();
      break;
    case 'student-locked':
      go('#/planes');
      break;
    case 'plan-period':
      planPeriod = el.dataset.v === 'anual' ? 'anual' : 'mes';
      render();
      break;
    case 'plan-pay': {
      if (planBusy || androidApp()) return;
      planBusy = el.dataset.plan; payResult = null;
      render();
      try {
        const out = await withTimeout(cloud.mpCheckout(planBusy, planPeriod));
        location.href = out.url;   // Mercado Pago; al terminar vuelve con ?pago=ok | pendiente | no
        return;
      } catch (e) {
        console.warn('mpCheckout', e);
        notice('No se pudo abrir Mercado Pago. Revisa tu internet e intenta de nuevo.');
      }
      planBusy = null;
      render();
      break;
    }
    case 'student-view': {
      const link = students.find(x => x.studentUid === el.dataset.uid);
      if (link) viewStudent(link, el);
      break;
    }
    case 'student-del': {
      const link = students.find(x => x.studentUid === el.dataset.uid);
      if (!link || !await ask(`¿Quitar a ${link.studentName || 'este atleta'} de tus atletas? Dejarás de ver sus datos y de poder cambiar sus rutinas. Siguen siendo gymbros.`, 'Quitar')) return;
      try { await withTimeout(cloud.deleteCoachLink(link.studentUid)); } catch (e) { notice('No se pudo quitar. Revisa tu internet e intenta de nuevo.'); return; }
      if (viewing) exitViewing();
      break;
    }
    case 'coach-hide':
      localStorage.setItem(`desdel-no-coach-${user.uid}`, '1');
      render();
      showNote('Listo. Si algún día eres coach, actívalo en Cuenta.');
      break;
    case 'assign-pick':
      assignSel = { kind: el.dataset.kind, id: el.dataset.id };
      render();
      break;
    case 'assign-to':
      if (assignTo.has(el.dataset.uid)) assignTo.delete(el.dataset.uid); else assignTo.add(el.dataset.uid);
      render();
      break;
    case 'assign-act':
      assignActivate = !assignActivate;
      render();
      break;
    case 'assign-go':
      assignToStudents(el);
      break;
    case 'checkin-set':
      checkinDraft[el.dataset.k] = +el.dataset.v;
      $app.querySelectorAll(`[data-action="checkin-set"][data-k="${el.dataset.k}"]`).forEach(x => x.classList.toggle('on', x === el));
      break;
    case 'checkin-later':
      localStorage.setItem(checkinSnoozeKey(), todayKey());
      render();
      break;
    case 'coach-unlink':
      unlinkCoach();
      break;
    case 'coach-paste': {
      let text = '';
      try { text = await navigator.clipboard.readText(); } catch (e) { /* el teléfono no dejó leer lo copiado */ }
      const f = $app.querySelector('[data-form="coach-code"]'), code = codeFromText(text);
      if (!f) return;
      if (!code) { f.elements.code.focus(); if (text.trim()) formMsg(f, 'Lo que copiaste no es un código de Desdel.'); return; }
      f.elements.code.value = fmtCode(code);
      linkCoachForm(f);
      break;
    }

    case 'start-free':
      startFree();
      break;
    case 'reps-by': {
      const ex = edEx(i);
      if (!repsByOn(ex)) {
        // Activar: cada serie parte con el rango que tenías
        ex.goalRepsBy = Array.from({ length: ex.goalSets || 0 }, () => ex.goalReps || '');
        if (ex.rir) ex.goalRirBy = Array.from({ length: ex.goalSets || 0 }, () => ex.goalRir || '');
        repsByOpen.add(ex.id);
      } else {
        if ((hasRepsBy(ex) || hasRirBy(ex)) && !(await ask('¿Usar lo mismo en todas las series? Se borra lo que pusiste en cada serie.', 'Usar lo mismo'))) return;
        if (!ex.goalReps) { const first = (ex.goalRepsBy || []).find(Boolean); if (first) ex.goalReps = first; }
        if (!ex.goalRir) { const first = (ex.goalRirBy || []).find(Boolean); if (first) ex.goalRir = first; }
        delete ex.goalRepsBy; delete ex.goalRirBy;
        repsByOpen.delete(ex.id);
      }
      save(); render();
      break;
    }
    case 'thumb-play': {   // miniatura en Editar rutina: play / pausa ahí mismo
      const v = el.querySelector('video');
      if (v.paused) { v.play().catch(() => {}); el.classList.add('playing'); } else { v.pause(); el.classList.remove('playing'); }
      break;
    }
    case 'vid-toggle':   // video de técnica: tocar pausa o sigue
      if (el.paused) el.play().catch(() => {}); else el.pause();
      break;
    case 'info':
      if (infoOpen.has(el.dataset.k)) infoOpen.delete(el.dataset.k); else infoOpen.add(el.dataset.k);
      render();
      break;
    case 'restore-open':
      restoreOpen = !restoreOpen;
      render();
      break;
    case 'restore-routine': {
      const r = restoreRoutine(el.dataset.id);
      if (!r) break;
      restoreOpen = false;
      save();
      go('#/rutina/' + r.id);
      setTimeout(() => showNote('Recuperada: revisa las repeticiones y el descanso de cada ejercicio'), 300);
      break;
    }
    case 'rename-to-guides': {
      const list = guideRenames();
      if (!list.length) break;
      const lines = [...new Set(list.map(x => `${x.e.name} → ${x.to}`))];
      const shown = lines.slice(0, 15).join('\n') + (lines.length > 15 ? `\n… y ${lines.length - 15} más` : '');
      if (!await ask(`¿Usar los nombres de la técnica? Tus ejercicios pasan a llamarse como su guía (su historial también):\n\n${shown}`, 'Cambiar nombres')) break;
      for (const { e, to, gid } of list) { e.name = to; e.guide = gid; }
      syncHistoryNames();
      save(); render();
      showNote(`Listo: ${plural(lines.length, 'nombre')} cambiado${lines.length === 1 ? '' : 's'}`);
      break;
    }
    case 'routine-sort':
      routineSort = !routineSort;
      render();
      break;
    case 'tour-open':
      openTour();
      break;
    case 'tour-offer-no':
      setTourSeen();
      render();
      break;
    case 'tour-next':
      tourStep = Math.min(tourStep + 1, TOUR.length - 1);
      render();
      break;
    case 'tour-prev':
      tourStep = Math.max(tourStep - 1, 0);
      render();
      break;
    case 'tour-close':
      closeTour();
      break;
    case 'tour-go':
      tourOpen = false;
      if (el.dataset.to === 'free') startFree();
      else go(el.dataset.to);
      render();
      break;
    case 'tip-close':
      closeTip(el.dataset.k);
      el.closest('.tip-card')?.remove();
      break;
    case 'tips-reset':
      try { localStorage.removeItem(tipsKey()); } catch (e) { /* sin almacenamiento */ }
      notice('Listo: los consejos volverán a aparecer al entrar a cada sección.');
      break;
    case 'free-open':   // mientras eliges el ejercicio no se muestra "Terminar y guardar" (no se toca sin querer)
      freeAdd = {}; freeQ = '';
      render();
      $app.querySelector('.free-pick')?.scrollIntoView({ block: 'start' });
      $app.querySelector('[data-bind="free-q"]')?.focus({ preventScroll: true });
      break;
    case 'free-cancel':
      freeAdd = null;
      render();
      break;
    case 'free-change':
      freeAdd = {};
      render();
      $app.querySelector('[data-bind="free-q"]')?.focus();
      break;
    case 'free-pick': {
      const d = cur(), name = el.dataset.name, g = el.dataset.g, found = findExercise(name);
      const id2 = found && found.id;
      if (d && id2 && d.exercises.some(e => e.exerciseId === id2)) { notice(`"${found.name}" ya está en este entrenamiento.`); return; }
      freeAdd = { name: found ? found.name : name, guide: g || null, known: !!found };
      render();
      $app.querySelector('.free-pick')?.scrollIntoView({ block: 'nearest' });
      break;
    }
    case 'free-sets':
      addFreeExercise(+el.dataset.n);
      break;
    case 'saveas-open':
      saveAsOpen = el.dataset.id;
      render();
      $app.querySelector('[data-form="save-as-routine"] input')?.focus();
      break;
    case 'saveas-no':
      saveAsDone = el.dataset.id;
      render();
      break;
    case 'gym-add': {
      const l = ensureGyms();
      l.push({ id: uid(), name: `Gimnasio ${l.length + 1}` });
      save(); render();
      const ins = $app.querySelectorAll('[data-bind="gym-name"]');
      if (ins.length) { ins[ins.length - 1].focus(); ins[ins.length - 1].select(); }
      break;
    }
    case 'gym-set':
      ensureGyms();
      db.body.gym = el.dataset.id;
      save(); render();
      showNote(`Ahora entrenas en ${gymName(el.dataset.id)}`);
      break;
    case 'gym-del': {
      const g = gymsList().find(x => x.id === el.dataset.id);
      if (!g || !multiGym()) break;
      const n = db.workouts.filter(w => gymOf(w) === g.id).length;
      if (n) { notice(`"${g.name}" tiene ${plural(n, 'entreno')} guardados, así que no se puede eliminar. Si quieres, cámbiale el nombre.`); break; }
      if (!await ask(`¿Eliminar el gimnasio "${g.name}"?`)) break;
      db.body.gyms = gymsList().filter(x => x.id !== g.id);
      for (const r of db.routines) if (r.gym === g.id) delete r.gym;
      if (db.body.gym === g.id) db.body.gym = db.body.gyms[0].id;
      save(); render();
      break;
    }
    case 'routine-gym': {
      const r = curRoutine();
      if (!r) break;
      if (el.dataset.id) r.gym = el.dataset.id; else delete r.gym;
      save(); render();
      break;
    }
    case 'prog-mach':
      progressMach.m = el.dataset.m;
      render();
      break;
    case 'prog-gym':
      progressGym.g = el.dataset.g;
      render();
      break;
    case 'start': {
      const r = db.routines.find(x => x.id === id);
      if (!r) return;
      if (db.draft && !await ask(`Tienes un entrenamiento de "${db.draft.routineName}" sin guardar. ¿Descartarlo y empezar "${r.name}"?`, 'Descartar y empezar')) return;
      await maybeComeback();
      startWorkout(r);
      break;
    }

    // Rutina
    case 'sleep-set':
      saveSleep(+el.dataset.h);
      break;
    case 'sleep-skip':
      sleepAsk = false;
      render();
      break;
    case 'del-sleep': {
      const k = db.sleep.findIndex(e => e.date === el.dataset.date);
      if (k < 0) return;
      const [removed] = db.sleep.splice(k, 1);
      save(); render();
      showUndo(`Registro de ${bwDate(removed.date)} borrado`, () => {
        db.sleep.push(removed);
        db.sleep.sort((a, b) => (a.date < b.date ? -1 : 1));
        save(); render();
      });
      break;
    }
    case 'goal-edit':
      goalEditing = true;
      render();
      { const input = $app.querySelector('[data-form="goal"] input'); if (input) { input.focus(); input.select(); } }
      break;
    case 'goal-cancel':
      goalEditing = false;
      render();
      break;
    case 'goal-by-clear': {
      const inp = $app.querySelector('[data-bind="goal-by"]');
      if (inp) { inp.value = ''; inp.dispatchEvent(new Event('change', { bubbles: true })); }
      el.remove();
      break;
    }
    case 'goal-del': {
      const goal = db.body.goal;
      delete db.body.goal;
      goalEditing = false;
      save(); render();
      if (goal) undoDel('Meta borrada', () => { db.body.goal = goal; });
      break;
    }
    case 'rm-calc':
      rmCalc = rmCalc ? null : { w: '', r: '', rir: '', unit: 'kg' };
      if (rmCalc) lbConv = null;   // una herramienta abierta a la vez
      render();
      if (rmCalc) $app.querySelector('[data-bind="rm-w"]').focus();
      break;
    case 'conv':
      lbConv = lbConv ? null : { lb: '', kg: '' };
      if (lbConv) rmCalc = null;
      render();
      if (lbConv) $app.querySelector('[data-bind="cv-lb"]').focus();
      break;
    case 'rm-unit':
      rmCalc.unit = el.dataset.v;
      render();
      break;
    case 'prog-rid':
      progressRid.r = el.dataset.r;
      render();
      break;
    case 'range':
      if (el.dataset.s === 'bw') bwRange = el.dataset.r;
      else if (el.dataset.s === 'sl') sleepRange = el.dataset.r;
      else if (el.dataset.s === 'sk') skinRange = el.dataset.r;
      else if (el.dataset.s === 'ms') measureRange = el.dataset.r;
      else progressRange = el.dataset.r;
      render();
      break;
    case 'toggle-drop':
    case 'toggle-bw':
    case 'exprog-add': {
      const ex = edEx(i), g = progRmGuess(ex);
      ex.prog = { text: '', pos: 0, ...(g ? { base: g } : {}) };
      exProgOpen.add(ex.id);
      save(); render();
      const ta = $app.querySelector('[data-bind="exprog-text"]');
      if (ta) ta.focus();
      break;
    }
    case 'exprog-rm': {
      const ex = edEx(i), g = progRmGuess(ex);
      if (g) { ex.prog = { text: '', pos: 0, ...(ex.prog || {}), base: g }; save(); render(); }
      break;
    }
    case 'exprog-fuerza': {   // plantilla 3x3 → 5x5 con el mismo peso
      const ex = edEx(i);
      if (ex.prog && (ex.prog.text || '').trim() && !(await ask('¿Reemplazar lo que tienes escrito por la progresión 3x3 a 5x5?', 'Reemplazar'))) break;
      const g = progWGuess(ex);
      ex.prog = { ...(ex.prog || {}), text: PROG_FUERZA, pos: 0, ...(!(ex.prog && ex.prog.w > 0) && g ? { w: g } : {}) };
      exProgOpen.add(ex.id);
      save(); render();
      break;
    }
    case 'exprog-wguess': {
      const ex = edEx(i), g = progWGuess(ex);
      if (g && ex.prog) { ex.prog.w = g; save(); render(); }
      break;
    }
    case 'exprog-pos': {
      const ex = edEx(i);
      if (ex.prog) { ex.prog.pos = +el.dataset.k; save(); render(); }
      break;
    }
    case 'exprog-del': {
      const ex = edEx(i);
      if (!(await ask('¿Quitar la progresión de este ejercicio?'))) break;
      delete ex.prog; exProgOpen.delete(ex.id);
      save(); render();
      break;
    }
    case 'ex-warm': {
      const ex = edEx(i);
      if (ex.warm === 'never') delete ex.warm; else ex.warm = 'never';
      save(); render();
      break;
    }
    case 'toggle-side':
    case 'toggle-ss': {
      const ex = edEx(i), key = { 'toggle-drop': 'dropset', 'toggle-bw': 'bw', 'toggle-side': 'side', 'toggle-ss': 'ssNext' }[action];
      if (key === 'side') ex.side = !ex.side; else if (ex[key]) delete ex[key]; else ex[key] = true;
      save(); render();
      if (ex[key] && action === 'toggle-drop') showNote('Dropset activado: cuando entrenes, la última serie trae una fila para anotar la bajada de peso.');
      if (ex[key] && action === 'toggle-bw') showNote('Peso corporal activado: cuando entrenes, anota solo el lastre (0 si no usas).');
      if (ex[key] && action === 'toggle-side') showNote('Unilateral activado: en cada serie anotas un peso y las repeticiones de la izquierda y de la derecha.');
      break;
    }
    case 'toggle-rir': {
      const ex = edEx(i);
      ex.rir = !ex.rir;
      save(); render();
      if (ex.rir) showNote('RIR activado: cuando entrenes, anotas cuántas repeticiones te quedaban en cada serie. Arriba puedes poner un RIR objetivo.');
      break;
    }
    case 'toggle-unit': {
      const ex = edEx(i);
      ex.unit = UNITS[(UNITS.indexOf(ex.unit) + 1) % UNITS.length];   // kg → lb → placas → kg
      save(); render();
      break;
    }
    case 'move': {
      // Se mueve por bloques: un superset se mueve completo y sus ejercicios siguen unidos
      const r = curRoutine(), opened = openEx != null ? r.exercises[openEx] : null;
      const groups = groupsOf(r).map(g => g.map(k => r.exercises[k]));
      const gi = groups.findIndex(g => g.includes(r.exercises[i])), gj = gi + Number(el.dataset.d);
      if (gj < 0 || gj >= groups.length) return;
      [groups[gi], groups[gj]] = [groups[gj], groups[gi]];
      for (const g of groups) g.forEach((ex, k) => { if (k < g.length - 1) ex.ssNext = true; else delete ex.ssNext; });
      r.exercises = groups.flat();
      if (opened) openEx = r.exercises.indexOf(opened);   // el ejercicio abierto sigue abierto en su nuevo lugar
      save(); render();
      break;
    }
    case 'ex-open':
      openEx = i; altEdit = null; editReturn = false;
      render();
      { const card = $app.querySelector('.ex-open'); if (card) card.scrollIntoView({ block: 'nearest' }); }
      break;
    case 'ex-close':
      if (editReturn) { editReturn = false; openEx = null; altEdit = null; goBack(); break; }   // vuelve al entreno
      if (altEdit) altEdit = null; else openEx = null;
      render();
      break;
    case 'alt-open': {   // editar una alternativa (las antiguas parten con la configuración del ejercicio)
      const ex = curRoutine().exercises[i], a = (ex.alts || []).find(x => x.id === el.dataset.id);
      if (!a) break;
      if (!a.own) Object.assign(a, planOf(ex), { own: true });
      openEx = i; altEdit = a.id;
      render();
      { const card = $app.querySelector('.ex-open'); if (card) card.scrollIntoView({ block: 'nearest' }); }
      break;
    }
    case 'toggle-sec':
      if (!openSections.delete(el.dataset.k)) openSections.add(el.dataset.k);
      render();
      break;
    case 'del-ex': {
      const r = curRoutine();
      if (altEdit) {
        const ex = r.exercises[i], a = (ex.alts || []).find(x => x.id === altEdit);
        if (!a) return;
        const prevAlts = ex.alts.slice();
        ex.alts = ex.alts.filter(x => x !== a);
        if (!ex.alts.length) delete ex.alts;
        altEdit = null;
        save(); render();
        undoDel(`"${a.name}" quitado de tus alternativas`, () => { ex.alts = prevAlts; });
        break;
      }
      const [removed] = r.exercises.splice(i, 1);
      openEx = null;
      save(); render();
      undoDel(`"${removed.name}" quitado de la rutina`, () => { r.exercises.splice(Math.min(i, r.exercises.length), 0, removed); });
      break;
    }
    case 'move-routine': {
      const list = db.routines, k = i + Number(el.dataset.d);
      [list[i], list[k]] = [list[k], list[i]];
      save(); render();
      break;
    }
    case 'dup-routine': {
      // La copia usa los mismos ejercicios, así comparten historial y mejores marcas
      const r = curRoutine();
      const copy = { id: uid(), name: `${r.name} (copia)`, exercises: r.exercises.map(ex => ({ ...ex })) };
      db.routines.splice(db.routines.indexOf(r) + 1, 0, copy);
      save();
      location.replace('#/rutina/' + copy.id);
      setTimeout(() => {
        const input = $app.querySelector('[data-bind="routine-name"]');
        if (input) { input.focus(); input.select(); }
      }, 50);
      break;
    }
    case 'del-routine': {
      const r = curRoutine(), uses = planUses(r.id);
      const warn = uses.length ? `

Está en tu plan: ${uses.join(' · ')}. Esos días quedarán de descanso.` : '';
      if (!await ask(`¿Eliminar la rutina "${r.name}"? Tu historial se mantiene.${warn}`)) return;
      const before = { routines: [...db.routines], plan: db.plan ? clone(db.plan) : null, programs: clone(db.programs) };
      db.routines = db.routines.filter(x => x !== r);
      if (db.plan) for (const wk of db.plan.days) wk.r = wk.r.map(id => (id === r.id ? null : id));
      for (const pg of db.programs) for (const wk of pg.days) wk.r = wk.r.map(id => (id === r.id ? null : id));
      save(); goBack();
      setTimeout(() => showUndo(`Rutina "${r.name}" eliminada`, () => { Object.assign(db, before); save(); render(); hideToast(); }), 450);   // después de volver (al cambiar de pantalla se esconde el aviso)
      break;
    }

    // Entrenamiento (en curso o editando uno guardado)
    case 'go-ex':
    case 'prev-ex':
    case 'next-ex': {
      const d = cur(), groups = groupsOf(d), gi = groupIndex(groups, d.pos);
      const touched = groups[gi].some(k => (d.touched || {})[d.exercises[k].exerciseId]);
      if (action === 'next-ex' || (action === 'go-ex' && touched)) {
        for (const k of groups[gi]) if (!d.done.includes(d.exercises[k].exerciseId)) d.done.push(d.exercises[k].exerciseId);
      }
      d.pos = action === 'go-ex' ? i : groups[Math.min(Math.max(gi + (action === 'next-ex' ? 1 : -1), 0), groups.length - 1)][0];
      hideToast();
      save(); render();
      window.scrollTo(0, 0);
      const chip = $app.querySelector('.step.on');
      if (chip) chip.scrollIntoView({ inline: 'center', block: 'nearest' });
      break;
    }
    case 'del-extra': {
      const d = cur(), ex = d.exercises[i];
      if (!ex) return;
      const prevDone = (d.done || []).slice(), prevPos = d.pos;
      d.exercises.splice(i, 1);
      d.done = (d.done || []).filter(x => x !== ex.exerciseId);
      undoDel(`"${ex.name}" quitado del entrenamiento`, () => {
        if (cur() !== d) return;               // ya no estás en ese entrenamiento
        d.exercises.splice(Math.min(i, d.exercises.length), 0, ex);
        d.done = prevDone; d.pos = prevPos;
        if (d.timer && d.timer.i >= i) d.timer.i++;
      });
      d.pos = Math.max(0, Math.min(i, d.exercises.length - 1));
      // el descanso en curso sigue apuntando a su ejercicio
      if (d.timer) { if (d.timer.i === i) d.timer = null; else if (d.timer.i > i) d.timer.i--; }
      save(); render();
      break;
    }
    case 'set-menu':
      setMenuOpen = setMenuOpen === `${i}-${j}` ? null : `${i}-${j}`;
      render();
      break;
    case 'mark-why':   // tocar el ícono de subiste / igualaste / bajaste
      if (!el.querySelector('.mark')) break;
      markWhy = markWhy === el.dataset.key ? null : el.dataset.key;
      setMenuOpen = null;
      render();
      break;
    case 'mark-why-close':
      markWhy = null;
      render();
      break;
    case 'set-menu-close':   // tocar fuera del cuadro (ya se cerró arriba)
      render();
      break;
    case 'set-note-del': {   // quitar la nota de una serie
      const st = cur().exercises[i].sets[j];
      delete st.note;
      if (setNoteOpen === `${i}-${j}`) setNoteOpen = null;
      save(); render();
      break;
    }
    case 'set-video':   // elegir el video de esta serie
      $app.querySelector('.set-pop-wrap')?.remove();   // cierra el menú sin redibujar (la elección del video sigue abierta)
      pickSetVideo(i, j);
      break;
    case 'video-open': {
      if (el.dataset.path) {
        openVideo({ path: el.dataset.path, title: el.dataset.title, at: +el.dataset.at || 0, mine: el.dataset.path.startsWith(`videos/${user.uid}/`) });
        break;
      }
      const w = el.dataset.wid ? db.workouts.find(x => x.id === el.dataset.wid) : null;
      const st = w ? ((w.exercises[+el.dataset.e] || {}).sets || [])[j] : ((cur() || { exercises: [] }).exercises[i] || { sets: [] }).sets[j];
      if (st && st.video) openVideo({ ...st.video, mine: !viewing });
      break;
    }
    case 'set-note':   // abrir la nota de una serie
      setNoteOpen = `${i}-${j}`;
      render();
      $app.querySelector(`[data-bind="snote"][data-i="${i}"][data-j="${j}"]`)?.focus();
      break;
    case 'add-set': {
      const ex = cur().exercises[i];
      ex.sets.push(nextSet(ex.sets, ex.rir));
      save(); render();
      break;
    }

    case 'del-set': {
      const d = cur(), sets = d.exercises[i].sets;
      const [removed] = sets.splice(j, 1);
      save(); render();
      showUndo('Serie borrada', () => {
        if (cur() !== d) return;               // ya no estás en ese entrenamiento
        sets.splice(Math.min(j, sets.length), 0, removed);
        save(); render();
      });
      break;
    }
    case 'hist-more':
      histShown.set(id, (histShown.get(id) || HIST_FIRST) + 10);
      render();
      break;
    case 'hist-less':   // vuelve a los últimos 5
      histShown.delete(id);
      render();
      break;
    case 'toggle-history': {
      // En un superset se abren o cierran los historiales de todos sus ejercicios
      const d = cur(), ids = (el.dataset.group ? groupsOf(d).find(g => g.includes(i)) : [i]).map(k => d.exercises[k].exerciseId);
      const open = ids.some(x => openHistory.has(x));
      ids.forEach(x => { if (open) { openHistory.delete(x); histShown.delete(x); } else openHistory.add(x); });   // al cerrarlo, la próxima vez parte en 5
      render();
      break;
    }
    case 'add-round': {
      // Superset: una serie más para cada ejercicio
      const d = cur();
      for (const k of groupsOf(d).find(g => g.includes(i))) d.exercises[k].sets.push(nextSet(d.exercises[k].sets, d.exercises[k].rir));
      save(); render();
      break;
    }
    case 'add-drop': {
      const st = cur().exercises[i].sets[j];
      (st.drops ||= []).push({ w: '', r: '', ...(cur().exercises[i].side ? { r2: '' } : {}) });
      save(); render();
      const input = $app.querySelector(`[data-bind="dw"][data-i="${i}"][data-j="${j}"][data-k="${st.drops.length - 1}"]`);
      if (input) input.focus();
      break;
    }
    case 'add-rp': {
      const st = cur().exercises[i].sets[j];
      (st.drops ||= []).push({ w: '', r: '', ...(cur().exercises[i].side ? { r2: '' } : {}), rp: true });
      save(); render();
      const input = $app.querySelector(`[data-bind="dr"][data-i="${i}"][data-j="${j}"][data-k="${st.drops.length - 1}"]`);
      if (input) input.focus();
      break;
    }
    case 'del-drop': {
      const d = cur(), st = d.exercises[i].sets[j], k = +el.dataset.k;
      const [removed] = st.drops.splice(k, 1);
      if (!st.drops.length) delete st.drops;
      save(); render();
      undoDel(removed.rp ? 'Rest pause borrado' : 'Bajada borrada', () => {
        if (cur() !== d) return;
        (st.drops ||= []).splice(Math.min(k, st.drops.length), 0, removed);
      });
      break;
    }
    case 'edit-note': {
      editingNote = cur().exercises[i].exerciseId;
      redrawNote(i);
      const input = $app.querySelector(`[data-note="${i}"] input`);
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      break;
    }
    case 'rest': {
      const t = db.draft.timer;
      if (t && t.i === i && t.endsAt > Date.now()) setTimer(null);    // tocar de nuevo lo detiene (si ya terminó, empieza otro)
      else { setTimer({ i, endsAt: Date.now() + db.draft.exercises[i].rest * 1000 }); startQuiz(); }
      break;
    }
    case 'myprog-new': {
      const p = { id: uid(), name: nextProgramName(), weeks: 1, days: [{ r: Array(7).fill(null) }] };
      db.programs.push(p);
      save();
      go('#/miprograma/' + p.id);
      break;
    }
    case 'myprog-weeks': {
      const p = db.programs.find(x => x.id === routeParts()[1]), n = Number(el.dataset.v);
      if (!p) return;
      while (p.days.length < n) p.days.push({ r: Array(7).fill(null) });
      p.weeks = n;
      planFromProgram(p);
      save(); render();
      break;
    }
    case 'myprog-stop':
      if (!await ask('¿Dejar de usar este split? No se borra; sigue en Mis splits. Mientras no tengas uno activo, la app no te dirá qué te toca cada día.')) return;
      db.plan = null;
      save(); render();
      break;
    case 'myprog-use': {
      const p = db.programs.find(x => x.id === routeParts()[1]);
      if (p) useMyProgram(p);
      break;
    }
    case 'myprog-del': {
      const p = db.programs.find(x => x.id === routeParts()[1]);
      if (!p || !await ask(`¿Eliminar el split "${p.name || '(sin nombre)'}"? Tus rutinas y tu plan no se borran.`)) return;
      db.programs = db.programs.filter(x => x !== p);
      if (db.plan && db.plan.prog === p.id) delete db.plan.prog;   // tu plan sigue igual, pero ya no es de un split
      save();
      location.replace('#/programas');
      break;
    }
    case 'prog-level':
      progLevel = el.dataset.l;
      render();
      break;
    case 'prog-days':
      progDays = +el.dataset.n;
      render();
      break;
    case 'ai-chat-idea': aiCoachSend(el.dataset.t); break;
    case 'ai-chat-retry': aiCoachSend(''); break;
    case 'ai-chat-clear':
      if (await ask('¿Borrar la conversación con el Entrenador IA?', 'Borrar')) { aiChat().length = 0; aiChatErr = null; aiChatSave(); render(); }
      break;
    case 'ai-chat-report': {
      const list = aiChat();
      cloud.aiCoach({ report: { messages: list.slice(-4).map(m => ({ r: m.r, t: m.t })) } }).catch(() => {});
      el.outerHTML = '<span class="muted small ai-report">Gracias, lo vamos a revisar</span>';
      break;
    }
    case 'ai-idea': {
      const k = el.dataset.kind, ta = $app.querySelector(`[data-bind="ai-frase"][data-kind="${k}"]`);
      aiDraft[k] = el.dataset.t;
      if (ta) ta.value = el.dataset.t;
      break;
    }
    case 'ai-make': {
      const k = el.dataset.kind;
      aiMake(k, k === 'split' ? routeParts()[1] : (curRoutine() || {}).id);
      break;
    }
    case 'prog-add': {
      const p = progById(routeParts()[1]);
      if (p) addReadyProgram(p);
      break;
    }
    case 'routine-new': {   // rutina nueva: se abre el editor con el nombre listo para escribir
      const r = { id: uid(), name: uniqueRoutineName('Nueva rutina'), exercises: [] };
      db.routines.push(r);
      save();
      go('#/rutina/' + r.id);
      setTimeout(() => { const inp = $app.querySelector('[data-bind="routine-name"]'); if (inp) { inp.focus(); inp.select(); } }, 250);
      break;
    }
    case 'rt-type':
      rtType = el.dataset.t || '';
      render();
      break;
    case 'rt-open': {
      const k = el.dataset.k;
      if (rtOpen.has(k)) rtOpen.delete(k); else rtOpen.add(k);
      render();
      break;
    }
    case 'rt-add': {
      const x = readyRoutines().find(y => y.key === el.dataset.k);
      if (!x) break;
      const r = routineFromProgram(x.rt);
      db.routines.push(r);
      save(); render();
      showUndo(`Rutina "${r.name}" agregada a tus rutinas`, () => { db.routines = db.routines.filter(y => y.id !== r.id); save(); render(); });
      break;
    }
    case 'prog-add-one': {
      const p = progById(routeParts()[1]), rt = p && p.levels[progLevel].routines[el.dataset.k];
      if (!rt) return;
      const r = routineFromProgram(rt);
      db.routines.push(r);
      save(); render();
      showUndo(`Rutina "${r.name}" agregada a tus rutinas`, () => { db.routines = db.routines.filter(x => x.id !== r.id); save(); render(); });
      break;
    }
    case 'guide-view':
      guideView = i;
      render();
      syncModalHistory();
      break;
    case 'guide-close':
      guideView = null;
      render();
      syncModalHistory();
      break;
    case 'guide-pick': {   // desde el editor de rutina
      const r = curRoutine();
      guidePick = { rid: r.id, exId: edEx(i).id, q: '' };
      render();
      syncModalHistory();
      break;
    }
    case 'guide-change': {   // desde la guía abierta mientras entrenas
      const d = cur(), ex = d.exercises[guideView];
      guidePick = { rid: d.routineId, exId: ex.exerciseId, q: '' };
      render();
      syncModalHistory();
      break;
    }
    case 'guide-set':
      setGuide(guidePick, el.dataset.g);
      guidePick = null;
      render();
      syncModalHistory();
      break;
    case 'explore-zone':   // grupo muscular en Ejercicios (sin redibujar todo, para no perder dónde estabas)
      exploreZone = el.dataset.z;
      $app.querySelectorAll('.explore-zones .chip').forEach(b => b.classList.toggle('on', b.dataset.z === exploreZone));
      $app.querySelector('.explore-list').innerHTML = exploreListHtml();
      break;
    case 'explore-list':   // abrir la lista desde el editor de rutina o desde el entreno (lista para escribir)
      exploreOpen = true; exploreView = null; exploreQ = ''; exploreFor = el.dataset.for || 'rutina';
      render();
      syncModalHistory();
      $app.querySelector('[data-bind="explore-q"]')?.focus();
      break;
    case 'explore-open': {   // ver la técnica de uno (se recuerda dónde ibas en la lista)
      exploreScroll = $app.querySelector('.explore-sheet')?.scrollTop || 0;
      exploreChips = $app.querySelector('.explore-zones')?.scrollLeft || 0;
      exploreView = el.dataset.g;
      render();
      break;
    }
    case 'explore-back': {
      exploreView = null;
      render();
      const sh = $app.querySelector('.explore-sheet'), chips = $app.querySelector('.explore-zones');
      if (sh) sh.scrollTop = exploreScroll;
      if (chips) chips.scrollLeft = exploreChips;   // la fila de músculos queda donde la dejaste
      break;
    }
    case 'explore-close':
      exploreOpen = false; exploreView = null;
      render();
      syncModalHistory();
      break;
    case 'explore-add':   // agregar a la rutina (desde la lista o desde su técnica); la lista sigue abierta para agregar más
    case 'explore-add-custom': {
      const r = curRoutine(), g = action === 'explore-add' ? GUIDE_BY_ID.get(el.dataset.g || exploreView) : null;
      const name = g ? g.name : exploreQ.trim();
      if (exploreFor === 'entreno') {   // en el entreno: se suma al final y se va a él
        if (!name || !cur()) return;
        if (g ? inRoutine(g) : cur().exercises.some(e => sameName(e.name, name))) { notice(`"${name}" ya está en este entrenamiento.`); return; }
        exploreOpen = false; exploreView = null; syncModalHistory();
        addExtraExercise(name, lastUnit, g ? g.id : null);
        showNote(`${name}: agregado al entrenamiento`);
        break;
      }
      if (!r || !name) return;
      const top = $app.querySelector('.explore-sheet')?.scrollTop || 0;
      if (!(await okRepeatedEx(name, g ? g.id : null))) { openEx = null; render(); return; }
      const id = await exIdForAdd(name, r, g ? g.id : null);
      r.exercises.push({ id, name, unit: lastUnit, rest: 0, ...(g ? { guide: g.id } : {}) });
      save(); render();
      const sh = $app.querySelector('.explore-sheet'); if (sh) sh.scrollTop = top;
      showNote(`${name}: agregado a la rutina`);
      break;
    }
    case 'guide-pick-close':
      guidePick = null;
      render();
      syncModalHistory();
      break;
    case 'machine-new': {
      const d = cur(), dx = swapPick && d && d.exercises[swapPick.i];
      if (!dx) break;
      swapPick.newMachine = `Máquina ${machinesOf(dx.exerciseId, draftGym(d)).length + 2}`;
      render();
      const inp = document.querySelector('[data-bind="machine-name"]');
      if (inp) { inp.focus(); inp.select(); }
      break;
    }
    case 'machine-create': {
      const d = cur(), k = swapPick && swapPick.i, dx = d && d.exercises[k];
      if (!dx) break;
      const name = (swapPick.newMachine || '').trim() || `Máquina ${machinesOf(dx.exerciseId, draftGym(d)).length + 2}`;
      const m = { id: uid(), name: name.slice(0, 30), gym: draftGym(d) };
      ((db.body.machines ||= {})[dx.exerciseId] ||= []).push(m);
      remachine(d, k, m.id);
      swapPick = null;
      save(); render(); syncModalHistory();
      showNote(`${dx.name}: ${m.name}`);
      break;
    }
    case 'machine-pick': {
      const d = cur(), k = swapPick && swapPick.i, dx = d && d.exercises[k];
      if (!dx) break;
      remachine(d, k, el.dataset.id || '');
      swapPick = null;
      save(); render(); syncModalHistory();
      showNote(`${dx.name}: ${el.dataset.id ? machineName(dx.exerciseId, el.dataset.id) : 'máquina principal'}`);
      break;
    }
    case 'swap-open':
      swapPick = { i, always: false, q: '' };
      render(); syncModalHistory();
      break;
    case 'swap-close':
      swapPick = null;
      render(); syncModalHistory();
      break;
    case 'swap-confirm': {
      const alt = swapPick.confirm;
      swapPick.confirm = null; swapPick.always = el.dataset.v === '1';
      await swapExercise(alt);
      if (swapPick) { swapPick.always = false; render(); }   // dijiste que no al aviso de series ya anotadas: vuelve a la lista
      break;
    }
    case 'swap-confirm-no':
      swapPick.confirm = null;
      render();
      break;
    case 'swap-to': {
      const d = db.draft, dx = d.exercises[swapPick.i], rex = routineExOf(d, dx);
      let alt;
      if (el.dataset.g) {   // otro ejercicio del mismo músculo (con su guía)
        // Tu ejercicio con ese nombre o esa técnica (con su historial), salvo que ya esté en este entreno: ahí sería otro
        const g = GUIDE_BY_ID.get(el.dataset.g), busy = new Set(d.exercises.filter(e => e !== dx).map(e => e.exerciseId));
        const free = x => (x && !busy.has(x.id) ? x : null);
        const found = free(findExercise(g.name)) || free(mineFor(myGuideMap(), g.id));
        alt = { id: found ? found.id : uid(), name: found ? found.name : g.name, unit: found ? found.unit : dx.unit === 'lb' ? 'lb' : 'kg', guide: g.id };
      } else alt = [...(rex ? [altOf(rex), ...(rex.alts || [])] : [])].find(a => a.id === el.dataset.id);
      if (alt) pickSwap(alt);
      break;
    }
    case 'swap-alt-del': {
      const d = db.draft, rex = routineExOf(d, d.exercises[swapPick.i]), a = rex && (rex.alts || []).find(x => x.id === el.dataset.id);
      if (!a) return;
      const prevAlts = rex.alts.slice();
      rex.alts = rex.alts.filter(x => x !== a);
      if (!rex.alts.length) delete rex.alts;
      save(); render();
      undoDel(`"${a.name}" quitado de tus alternativas`, () => { rex.alts = prevAlts; });
      break;
    }
    case 'swap-alt-edit': {
      const d = db.draft, rex = routineExOf(d, d.exercises[swapPick.i]), a = rex && (rex.alts || []).find(x => x.id === el.dataset.id);
      if (!a) break;
      if (!a.own) Object.assign(a, planOf(rex), { own: true });
      await swapExercise(a, true);   // queda elegida en el entreno y se abre para editarla
      break;
    }
    case 'quiz-ans':
      answerQuiz(+el.dataset.k);
      break;
    case 'quiz-next':   // seguir respondiendo en el mismo descanso
      quizCur = pickQuiz();
      paintQuiz();
      break;
    case 'quiz-hide':
      if (quizCur) quizCur.hidden = true;
      paintQuiz();
      break;
    case 'quiz-off': {
      const st = quizState();
      saveQuizState({ ...st, off: true });
      quizCur = null;
      paintQuiz();
      showUndo('Quiz desactivado. Puedes activarlo en Cuenta', () => { saveQuizState({ ...quizState(), off: false }); });
      break;
    }
    case 'quiz-toggle':
      saveQuizState({ ...quizState(), off: quizOn() });
      render();
      break;
    case 'rest-stop':
      setTimer(null);
      break;
    case 'rest-add': {
      // +30 s al descanso en curso (si ya terminó, cuenta 30 s desde ahora)
      const t = db.draft && db.draft.timer;
      if (t) setTimer({ ...t, endsAt: Math.max(t.endsAt, Date.now()) + 30000 });
      break;
    }
    case 'finish':
      finishWorkout();
      break;
    case 'discard':
      if (!await ask('¿Descartar este entrenamiento? No se guardará nada.')) return;
      setTimer(null);
      db.draft = null;
      save(); location.replace('#/rutinas');
      break;
    case 'save-edit':
      saveEdit();
      break;

    // Historial
    case 'hist-month': {
      const d = new Date(histMonth.y, histMonth.m + Number(el.dataset.d), 1);
      histMonth = { y: d.getFullYear(), m: d.getMonth() };
      histDay = null;
      render();
      break;
    }
    case 'hist-day':
      histDay = el.dataset.date && el.dataset.date !== histDay ? el.dataset.date : null;   // tocar de nuevo = todo el mes
      render();
      break;
    case 'scan': {   // desde una comida de la dieta, los extras de hoy o Mis alimentos
      const form = el.closest('form');
      openScanner(form ? (form.dataset.m != null ? { m: form.dataset.m } : { form: form.dataset.form }) : null);
      break;
    }
    case 'pick-food':
      pickFoodIn(el.closest('form'), id);
      break;
    case 'add-mode': {
      const form = el.closest('form'), food = foodById(form.dataset.food);
      form.dataset.mode = form.dataset.mode === 'u' ? 'g' : 'u';
      setAddMode(form, food);
      form.elements.g.focus();
      break;
    }
    case 'item-mode': {
      // Cambia una fila entre gramos y unidades, convirtiendo la cantidad
      const diet = dietById(routeParts()[1]), it = diet.meals[+el.dataset.m].items[i], food = foodById(it.foodId);
      if (it.n != null) { it.g = Math.round(it.n * food.unitG); delete it.n; }
      else { it.n = Math.max(0.5, Math.round(((it.g || 0) / food.unitG) * 2) / 2); delete it.g; }
      save(); render();
      break;
    }
    case 'nutri-use': {
      const log = N().log[todayKey()];
      N().activeDietId = id;
      setTodayLog(id, (log && log.byDiet && log.byDiet[id]) || []);
      // Elegida a mano (solo por hoy); si elegiste justo la del plan, ya no cuenta como a mano
      const auto = planDietToday(), day = N().log[todayKey()];
      if (auto && auto.id !== id) day.manual = true; else delete day.manual;
      save(); render();
      break;
    }
    case 'skin-view':
      skinView = el.dataset.k;
      render();
      break;
    case 'measure-view':
      measureView = el.dataset.k;
      render();
      break;
    case 'del-measure': {
      const k = db.measures.findIndex(e => e.date === el.dataset.date);
      if (k < 0) return;
      const [removed] = db.measures.splice(k, 1);
      save(); render();
      showUndo(`Medición de ${bwDate(removed.date)} borrada`, () => {
        db.measures.push(removed);
        db.measures.sort((a, b) => (a.date < b.date ? -1 : 1));
        save(); render();
      });
      break;
    }
    case 'prog-cancel':
      closeProgressNew();
      render();
      break;
    case 'prog-pose-new':
      progNew.pose = el.dataset.k;
      render();
      break;
    case 'prog-save':
      saveProgressNew(el);
      break;
    case 'prog-open':
      progOpen = el.dataset.id;
      render();
      break;
    case 'prog-close':
      progOpen = null;
      render();
      break;
    case 'prog-del':
      deleteProgress(el.dataset.id);
      break;
    case 'prog-filter':
      if (progCmp) progCmpBy[progPose] = progCmp;
      progPose = el.dataset.k;
      progCmp = progCmpBy[progPose] || null;
      render();
      break;
    case 'prog-retry':
      loadProgress(true);
      render();
      break;
    case 'week-sum':
      weekOffset = +el.dataset.w;
      render();
      break;
    case 'week-day': {   // un día del resumen semanal: su entreno (o el historial de ese mes)
      const ws = db.workouts.filter(w => dayKeyOf(w.date) === el.dataset.k);
      if (ws.length === 1) go('#/sesion/' + ws[0].id);
      else { histMonth = { y: +el.dataset.k.slice(0, 4), m: +el.dataset.k.slice(5, 7) - 1 }; go('#/historial'); }
      break;
    }
    case 'del-skin': {
      const k = db.skinfolds.findIndex(e => e.date === el.dataset.date);
      if (k < 0) return;
      const [removed] = db.skinfolds.splice(k, 1);
      save(); render();
      showUndo(`Medición de ${bwDate(removed.date)} borrada`, () => {
        db.skinfolds.push(removed);
        db.skinfolds.sort((a, b) => (a.date < b.date ? -1 : 1));
        save(); render();
      });
      break;
    }
    case 'diet-link': {
      // Cada día va con una sola dieta: si estaba en otra, se pasa a esta
      const links = dietLinks(), diet = dietById(routeParts()[1]), k = el.dataset.k;
      if (links[k] === diet.id) delete links[k]; else links[k] = diet.id;
      save(); render();
      break;
    }
    case 'nutri-auto': {
      const log = N().log[todayKey()];
      if (log) delete log.manual;
      save(); render();
      break;
    }
    case 'nutri-done': {
      const t = todayNutrition();
      const done = t.done.includes(id) ? t.done.filter(x => x !== id) : [...t.done, id];
      setTodayLog(t.diet.id, done);
      save(); render();
      break;
    }
    case 'food-del': {
      const food = foodById(routeParts()[1]);
      const uses = N().diets.map(d => ({ d, meals: d.meals.filter(m => m.items.some(it => it.foodId === food.id)) })).filter(x => x.meals.length);
      if (uses.length) {
        const list = uses.map(({ d, meals }) => `• ${d.name || 'Dieta sin nombre'}: ${meals.map(m => m.name || 'Comida').join(', ')}`).join('\n');
        const msg = `"${food.name}" está en ${uses.length === 1 ? 'tu dieta' : `${uses.length} de tus dietas`}:\n${list}\n\nSi lo eliminas, también se quita de ${uses.reduce((n, x) => n + x.meals.length, 0) === 1 ? 'esa comida' : 'esas comidas'}. ¿Eliminarlo de todas formas?`;
        if (!(await dialog(msg, { ok: 'Eliminar', cancel: 'Cancelar', danger: true }))) break;
      }
      const before = { diets: clone(N().diets), foods: [...N().foods] };
      undoDel(`"${food.name}" eliminado`, () => { Object.assign(N(), before); }, 450);
      for (const d of N().diets) for (const m of d.meals) m.items = m.items.filter(it => it.foodId !== food.id);
      N().foods = N().foods.filter(f => f !== food);
      save(); goBack();
      break;
    }
    case 'diet-new': {
      const diet = { id: uid(), name: `Dieta ${N().diets.length + 1}`, meals: [{ id: uid(), name: 'Comida 1', items: [] }] };
      N().diets.push(diet);
      if (!N().activeDietId) N().activeDietId = diet.id;
      save();
      go('#/dieta/' + diet.id);
      break;
    }
    case 'photo-open': openPhotoCam(); break;
    case 'extra-mode':
      extraMode = extraMode === el.dataset.v ? null : el.dataset.v;
      render();
      { const input = $app.querySelector('[data-form="extra-food"] [name="q"], [data-form="extra-manual"] [name="name"]'); if (input) input.focus(); }
      break;
    case 'extra-del': {
      const day = N().log[todayKey()];
      if (!day || !day.extras) return;
      const k = day.extras.findIndex(x => x.id === id);
      if (k < 0) return;
      const [removed] = day.extras.splice(k, 1);
      save(); render();
      showUndo('Extra quitado', () => { (N().log[todayKey()].extras ||= []).splice(k, 0, removed); save(); render(); });
      break;
    }
    case 'pace-dir':
      nextPaceDir();
      save(); render();
      break;
    case 'set-activity':
      db.body.activity = el.dataset.v;
      save(); render();
      break;
    case 'meal-add': {
      const diet = dietById(routeParts()[1]);
      diet.meals.push({ id: uid(), name: `Comida ${diet.meals.length + 1}`, items: [] });
      save(); render();
      break;
    }
    case 'meal-move': {   // sube o baja la comida un lugar
      const diet = dietById(routeParts()[1]), m = +el.dataset.m, to = m + +el.dataset.d;
      if (to < 0 || to >= diet.meals.length) break;
      [diet.meals[m], diet.meals[to]] = [diet.meals[to], diet.meals[m]];
      save(); render();
      const btn = $app.querySelector(`[data-action="meal-move"][data-m="${to}"][data-d="${el.dataset.d}"]`);
      const card = $app.querySelector(`[data-bind="meal-name"][data-m="${to}"]`);
      if (card) card.closest('.meal-edit').scrollIntoView({ block: 'nearest' });
      if (btn && !btn.disabled) btn.focus();
      break;
    }
    case 'meal-dup': {
      // Copia la comida (mismos alimentos y gramos) justo debajo
      const diet = dietById(routeParts()[1]), m = +el.dataset.m, meal = diet.meals[m];
      const copy = { id: uid(), name: `${meal.name} (copia)`, items: meal.items.map(it => ({ ...it })) };
      diet.meals.splice(m + 1, 0, copy);
      save(); render();
      const input = $app.querySelector(`[data-bind="meal-name"][data-m="${m + 1}"]`);
      if (input) { input.scrollIntoView({ block: 'center' }); input.focus(); input.select(); }
      break;
    }
    case 'meal-del': {
      const diet = dietById(routeParts()[1]), meal = diet.meals[+el.dataset.m];
      if (meal.items.length && !await ask(`¿Eliminar "${meal.name}" con sus alimentos?`)) return;
      diet.meals.splice(+el.dataset.m, 1);
      save(); render();
      break;
    }
    case 'shop-days': {
      const st = shopState(), n = Math.round(((+st.days[el.dataset.id] || 0) + +el.dataset.d) * 10) / 10;
      st.days[el.dataset.id] = Math.max(0, Math.min(7, n));
      shopSave(st); render();
      break;
    }
    case 'shop-check': {
      const st = shopState(), k = st.checked.indexOf(el.dataset.id);
      if (k >= 0) st.checked.splice(k, 1); else st.checked.push(el.dataset.id);
      shopSave(st); render();
      break;
    }
    case 'shop-clear': {
      const st = shopState(); st.checked = []; shopSave(st); render();
      break;
    }
    case 'shop-share': {
      const st = shopState(), checked = new Set(st.checked);
      const list = shopList(st).filter(r => !checked.has(r.food.id));
      if (!list.length) { showNote('Ya marcaste todo'); break; }
      sendOut(`Lista de compras (1 semana)\n${list.map(r => `• ${r.food.name}: ${shopAmount(r)}`).join('\n')}`);
      break;
    }
    case 'item-swap': {
      const m = +el.dataset.m, k = +el.dataset.i;
      itemSwap = itemSwap && itemSwap.m === m && itemSwap.i === k ? null : { m, i: k, q: '', diet: routeParts()[1] };
      render();
      const q = $app.querySelector('[data-bind="iswap-q"]');
      if (q) { q.focus(); q.closest('.swap-panel').scrollIntoView({ block: 'nearest' }); }
      break;
    }
    case 'swap-pick': {
      const diet = dietById(routeParts()[1]), it = itemSwap && diet && diet.meals[itemSwap.m]?.items[itemSwap.i];
      if (!it) break;
      const food = foodById(el.dataset.id), by = mainMacro(itemMacros(it));
      // Igualar el macro principal del alimento que sacas; si el nuevo no tiene de ese, las calorías
      itemSwap.foodId = food.id; itemSwap.by = swappedItem(it, food, by) ? by : 'kcal';
      render();
      break;
    }
    case 'swap-by':
      if (itemSwap) { itemSwap.by = el.dataset.k; render(); }
      break;
    case 'swap-again':
      if (itemSwap) { delete itemSwap.foodId; render(); const q = $app.querySelector('[data-bind="iswap-q"]'); if (q) q.focus(); }
      break;
    case 'swap-cancel':
      itemSwap = null; render();
      break;
    case 'swap-ok': {
      const diet = dietById(routeParts()[1]), sw = itemSwap, meal = sw && diet && diet.meals[sw.m], it = meal && meal.items[sw.i];
      const food = it && foodById(sw.foodId), nu = food && swappedItem(it, food, sw.by);
      if (!nu) break;
      const before = { ...it }, oldName = (foodById(it.foodId) || {}).name || 'Alimento';
      meal.items[sw.i] = nu;
      itemSwap = null;
      save(); render();
      showUndo(`${oldName} → ${food.name}`, () => { meal.items[sw.i] = before; save(); render(); });
      break;
    }
    case 'item-del': {
      const meal = dietById(routeParts()[1]).meals[+el.dataset.m], [removed] = meal.items.splice(i, 1);
      save(); render();
      const fd = foodById(removed.foodId);
      undoDel(`${fd ? `"${fd.name}"` : 'Alimento'} quitado`, () => { meal.items.splice(Math.min(i, meal.items.length), 0, removed); });
      break;
    }
    case 'diet-done':
      location.replace('#/nutricion/dietas');
      break;
    case 'diet-dup': {
      // Copia de la dieta (mismas comidas y cantidades) para hacer una parecida; no toma los días de la original
      const diet = dietById(routeParts()[1]);
      let name = `${diet.name} (copia)`;
      for (let n = 2; N().diets.some(d => sameName(d.name, name)); n++) name = `${diet.name} (copia ${n})`;
      const copy = { ...clone(diet), id: uid(), name, meals: diet.meals.map(m => ({ ...clone(m), id: uid() })) };
      N().diets.splice(N().diets.indexOf(diet) + 1, 0, copy);
      save();
      location.replace('#/dieta/' + copy.id);
      setTimeout(() => {
        showNote('Dieta duplicada. Cámbiale el nombre y lo que quieras.');
        const input = $app.querySelector('[data-bind="diet-name"]');
        if (input) { input.scrollIntoView({ block: 'center' }); input.focus(); input.select(); }
      }, 150);
      break;
    }
    case 'diet-del': {
      const diet = dietById(routeParts()[1]);
      if (!await ask(`¿Eliminar la dieta "${diet.name}"?`)) return;
      N().diets = N().diets.filter(d => d !== diet);
      if (N().activeDietId === diet.id) N().activeDietId = N().diets[0] ? N().diets[0].id : null;
      save(); location.replace('#/nutricion/dietas');
      break;
    }
    case 'water-add':
      addWater(Number(el.dataset.ml));
      break;
    case 'water-del': {
      const key = todayKey(), list = db.water.days[key] || [];
      const [removed] = list.splice(Number(el.dataset.k), 1);
      if (!list.length) delete db.water.days[key];
      save(); render();
      if (removed) showUndo(`${removed.ml} ml borrados`, () => {
        (db.water.days[key] ||= []).push(removed);
        db.water.days[key].sort((a, b) => (a.at < b.at ? -1 : 1));
        save(); render();
      });
      break;
    }
    case 'water-edit': {
      waterEditing = Number(el.dataset.k);
      render();
      const input = $app.querySelector('[data-form="water-edit"] input');
      if (input) { input.focus(); input.select(); }
      break;
    }
    case 'water-edit-cancel':
      waterEditing = null;
      render();
      break;
    case 'wq-add': {
      const quick = ensureQuick();
      if (quick.length >= 4) return;
      quick.push({ name: '', ml: 330 });
      save(); render();
      const input = $app.querySelector(`[data-bind="wq-ml"][data-k="${quick.length - 1}"]`);
      if (input) { input.focus(); input.select(); }
      break;
    }
    case 'wq-del': {
      const quick = ensureQuick();
      if (quick.length <= 1) return;
      const k = Number(el.dataset.k), [removed] = quick.splice(k, 1);
      save(); render();
      undoDel(`Botón ${removed.name ? `${removed.name} ` : ''}(${removed.ml} ml) quitado`, () => { const q = ensureQuick(); q.splice(Math.min(k, q.length), 0, removed); });
      break;
    }
    case 'water-auto':
      db.water.goalMl = null;
      save(); render();
      break;
    case 'share-workout':
      openShare('workout', el.dataset.id);
      break;
    case 'share-story':
      shareStory(el.dataset.id);
      break;
    case 'deload-on':
      setDeload(true);
      break;
    case 'deload-set':   // desde Cuenta, cuando tú quieras
      if (!await ask('¿Activar la semana de descarga? Desde hoy hasta el domingo entrenas con la mitad de las series y 10% menos de peso. Tu rutina no cambia.', 'Activar')) return;
      setDeload(true);
      break;
    case 'deload-off':
      if (!viewing && !await ask('¿Terminar la semana de descarga? Tus próximos entrenos vuelven a lo normal.', 'Terminar')) return;
      setDeload(false);
      break;
    case 'deload-no':
      db.body.deloadAsk = dayKeyOf(new Date(Date.now() + 14 * 864e5));
      save(); render();
      break;
    case 'stats-reload':
      stats = { data: stats.data, busy: false, error: '' };
      loadStats(); render();
      break;
    case 'alert-ok': {
      const ok = alertOk();
      ok[el.dataset.uid] = Date.now();
      localStorage.setItem(alertOkKey(), JSON.stringify(ok));
      const st = students.find(x => x.studentUid === el.dataset.uid);
      render();
      showNote(`${(st && st.studentName) || 'Tu atleta'} no aparecerá en el cuadro por 7 días.`);
      break;
    }
    case 'export-excel':
      exportExcel();
      break;
    case 'export-workouts':
      exportWorkouts();
      break;
    case 'export-body':
      exportBody();
      break;
    case 'share-program':
      openShare('program', el.dataset.id);
      break;
    case 'share-to':
      shareToChat(id);
      break;
    case 'share-close':
      shareSheet = null;
      if (el.tagName !== 'A') render();   // el link "Agrega uno" cambia de pantalla solo
      break;
    case 'share-out':
      shareOut();
      break;
    case 'del-session':
      if (!await ask('¿Eliminar este entrenamiento del historial?')) return;
      db.workouts = db.workouts.filter(w => w.id !== id);
      save(); goBack();
      break;

    // Compartir rutinas
    case 'share-routine':
      openShare('routine', curRoutine().id);
      break;
    case 'share-diet':
      openShare('diet', routeParts()[1]);
      break;

    // Social
    case 'auto-pr':
      localStorage.setItem(autoPRKey(), el.checked ? '1' : '0');
      break;
    case 'photo-menu':
      photoMenu = true;
      render();
      break;
    case 'photo-menu-close':
      photoMenu = false;
      render();
      break;
    case 'photo-del':
      photoMenu = false; render();
      if (await ask('¿Quitar tu foto de perfil?')) setMyPhoto(null);
      break;
    case 'photo-view':
      photoMenu = false; photoView = true;
      render();
      break;
    case 'photo-close':
      photoView = false;
      render();
      break;
    case 'crop-cancel':
      closePhotoEditor();
      break;
    case 'crop-use': {
      const url = cropToDataUrl();
      closePhotoEditor();
      setMyPhoto(url);
      break;
    }
    case 'pr-pick': {
      // Récords destacados: hasta FEATURED_MAX
      const pick = (db.body.prPick ||= []), k = pick.indexOf(id);
      if (k >= 0) pick.splice(k, 1); else if (pick.length < FEATURED_MAX) pick.push(id);
      save(); render();
      break;
    }
    case 'profile-field': {
      const hide = (db.body.hide ||= {});
      if (el.checked) delete hide[el.dataset.k]; else hide[el.dataset.k] = true;
      save();   // el perfil se vuelve a publicar solo
      break;
    }
    case 'push-toggle':
      if (pushState() === 'on') { await disablePush(); render(); break; }
      setTimeout(render, 0);   // muestra "Activando…"
      if (await enablePush()) showNote('Avisos activados');
      render();
      break;
    case 'push-ask-yes':
      lsSet(pushAskKey(), '1');
      if (await enablePush()) showNote('Avisos activados');
      render();
      break;
    case 'push-ask-no':
      lsSet(pushAskKey(), '1');
      render();
      showNote('Puedes activarlos en Cuenta → Notificaciones');
      break;
    case 'push-pref':
      setPushPref(el.dataset.k, el.checked);
      if (el.dataset.k === 'remind') render();
      break;
    case 'push-test':
      await busy(el, 'Enviando…', async () => {
        try {
          const r = await withTimeout(cloud.pushTest());
          if (r && r.sent) showNote('Listo: el aviso te llega en unos segundos');
          else notice('No se encontró este teléfono. Desactiva los avisos y vuelve a activarlos.');
        } catch (e) { notice('No se pudo enviar. Revisa tu internet.'); }
      });
      break;
    case 'share-profile':
      setShareProfile(el.checked);
      render();   // muestra u oculta las opciones de qué mostrar
      break;
    case 'make-invite':
      inviteError = false;
      render();
      break;
    case 'send-invite': {
      const text = inviteText(inviteCode());
      if (navigator.share) navigator.share({ text }).catch(() => {});
      else window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank');
      break;
    }
    case 'attach':
      attach = attach ? null : 'menu';
      render();
      break;
    case 'attach-pick':
      attach = el.dataset.kind;
      render();
      break;
    case 'attach-close':
      attach = null;
      render();
      break;
    case 'attach-send':
      sendAttachment(id);
      break;
    case 'msg-add':
      addFromMessage(id);
      break;
    case 'msg-select':
      if (e.target.closest('a, button')) return;
      if (longPressed) { longPressed = false; return; }   // ya se abrió al mantenerlo apretado
      selectedMsg = selectedMsg === id ? null : id;
      paintMessages();
      break;
    case 'msg-edit':
      startMsgEdit(id);
      break;
    case 'msg-edit-cancel':
      cancelMsgEdit();
      break;
    case 'msg-del':
      if (await ask('¿Eliminar este mensaje? Se borra para ti y para tu gymbro.')) deleteMessage(id);
      break;
    case 'gymbro-del': {
      const c = chats.find(x => x.id === routeParts()[1]);
      if (!c || !await ask(`¿Eliminar a ${gymbroName(c)} de tus gymbros? El chat se borra para los dos.`)) return;
      cloud.deleteChat(c.id).then(() => location.replace('#/social'), () => notice('No se pudo eliminar. Revisa tu internet.'));
      break;
    }
    case 'paste-import':
      pasteImport();
      break;

    // Cuenta
    case 'logout':
      logout();
      break;
    case 'reset-pass':
      resetPassword();
      break;
    case 'retry':
      handleUser(authUser);
      break;
    case 'reload':
      location.reload();
      break;
    case 'handoff-copy':
      navigator.clipboard.writeText(fmtCode(handoffCode))
        .then(() => { el.textContent = 'Código copiado. Ahora abre Desdel'; }, () => notice(`Código: ${fmtCode(handoffCode)}`));
      break;
    case 'inapp-copy':
      navigator.clipboard.writeText(inApp.url)
        .then(() => { el.textContent = 'Link copiado'; }, () => prompt('Copia este link:', inApp.url));
      break;
    case 'inapp-stay':
      try { sessionStorage.setItem('desdel-inapp-ok', '1'); } catch (e) { /* sin almacenamiento */ }
      inApp = null;
      render();
      break;
    case 'handoff-here':
      // Sigue el camino normal: inicia sesión aquí y se importa
      localStorage.setItem(PENDING_IMPORT, handoffCode);
      handoffCode = null;
      if (status === 'ready') importFromLink();
      render();
      break;
  }
});

// Escritura en campos: se guarda al instante, sin redibujar (para no perder el foco)
// Nota de una serie vacía: al salir de la casilla, se quita (sin redibujar, para no perder el toque en otro botón)
$app.addEventListener('focusout', e => {
  const el = e.target;
  if (el.dataset && el.dataset.bind === 'snote' && !el.value.trim()) {
    const d = cur(), st = d && d.exercises[+el.dataset.i] && d.exercises[+el.dataset.i].sets[+el.dataset.j];
    if (st) delete st.note;
    if (setNoteOpen === `${el.dataset.i}-${el.dataset.j}`) setNoteOpen = null;
    el.remove();
  }
});

// Foto de perfil elegida
$app.addEventListener('change', async e => {
  const b = e.target.dataset.bind;
  if (b === 'push-hour') { setPushHour(+e.target.value); return; }
  if (b === 'prog-cmp') { progCmp[+e.target.dataset.k] = e.target.value; render(); return; }
  if (b === 'goal-from') {
    const show = e.target.parentElement.querySelector('.date-show');
    if (show && e.target.value) show.textContent = fmtDMY(e.target.value);
    return;
  }
  if (b === 'goal-by') {
    const show = e.target.parentElement.querySelector('.date-show');
    if (show) show.textContent = e.target.value ? fmtDMY(e.target.value) : 'Sin fecha: usa tu ritmo de Nutrición';
    return;
  }
  if (b === 'prog-date') {
    if (progNew && e.target.value) progNew.date = e.target.value;
    const show = e.target.parentElement.querySelector('.date-show');
    if (show && progNew) show.textContent = fmtDMY(progNew.date);
    return;
  }
  if (b === 'prog-file' && e.target.files && e.target.files[0]) { openProgressNew(e.target.files[0]); e.target.value = ''; return; }
  if (e.target.dataset.bind !== 'photo' || !e.target.files || !e.target.files[0]) return;
  photoMenu = false;
  openPhotoEditor(e.target.files[0]);
  e.target.value = '';   // permite elegir la misma foto otra vez
});

$app.addEventListener('input', e => {
  const el = e.target, bind = el.dataset.bind;
  if (el.form && el.form.matches('.food-form')) {
    if (el.name === 'per') convertFoodPer(el.form, el.value === 'unit');
    paintFoodUnitCalc(el.form);
  }
  if (!bind) return;
  if (bind === 'progress-search') { progressQuery = el.value; filterProgress(); return; }
  if (bind === 'rt-q') {   // sin redibujar todo (para no cerrar el teclado)
    rtQ = el.value;
    const box = $app.querySelector('.rt-list');
    if (box) box.innerHTML = readyRtListHtml();
    return;
  }
  if (rmCalc && (bind === 'rm-w' || bind === 'rm-r' || bind === 'rm-rir')) {
    rmCalc[bind.slice(3)] = el.value;
    const out = $app.querySelector('[data-rm-out]');
    if (out) out.innerHTML = rmCalcOut();
    return;
  }
  if (lbConv && (bind === 'cv-lb' || bind === 'cv-kg')) {   // escribes en una casilla y la otra se llena sola
    const toKgSide = bind === 'cv-lb', v = num(el.value), other = $app.querySelector(`[data-bind="${toKgSide ? 'cv-kg' : 'cv-lb'}"]`);
    const out = v == null || !(v >= 0) ? '' : toField(round1(toKgSide ? v * LB : v / LB));
    lbConv = toKgSide ? { lb: el.value, kg: out } : { lb: out, kg: el.value };
    if (other) other.value = out;
    return;
  }
  if (bind === 'machine-name') { if (swapPick) swapPick.newMachine = el.value; return; }
  if (bind === 'gym-name') {
    const g = ensureGyms().find(x => x.id === el.dataset.id);
    if (g) { g.name = el.value.slice(0, 40); save(); }
    return;
  }
  if (bind === 'food-search') { foodQuery = el.value; filterFoods(); return; }
  if (bind === 'free-q') {
    freeQ = el.value;
    const box = $app.querySelector('.free-sugg');
    if (box) box.innerHTML = freeSuggHtml(freeQ);
    return;
  }
  if (bind === 'ai-frase') { aiDraft[el.dataset.kind] = el.value; return; }
  if (bind === 'explore-q') {
    exploreQ = el.value;
    const list = $app.querySelector('.explore-list');
    if (list) list.innerHTML = exploreListHtml();
    return;
  }
  if (bind === 'swap-q') {
    const d = db.draft, dx = swapPick && d && d.exercises[swapPick.i];
    if (!dx) return;
    swapPick.q = el.value;
    const rex = routineExOf(d, dx), alts = [...(rex && dx.swapOf ? [altOf(rex)] : []), ...(rex ? rex.alts || [] : [])];
    const list = $app.querySelector('.swap-others');
    if (list) list.innerHTML = swapOthersHtml(swapOthers(dx, alts, rex, guideFor(dx.name, dx.guide), el.value), el.value);
    return;
  }
  if (bind === 'guide-q') {
    if (guidePick) guidePick.q = el.value;
    const list = $app.querySelector('.guide-list');
    if (list) list.innerHTML = guideListHtml(el.value);
    return;
  }
  if (bind === 'iswap-q' && itemSwap) {
    itemSwap.q = el.value;
    const it = (dietById(routeParts()[1]) || { meals: [] }).meals[itemSwap.m]?.items[itemSwap.i];
    const body = $app.querySelector('.swap-body');
    if (body && it) body.innerHTML = swapResults(el.value, it.foodId);
    return;
  }
  if (bind === 'food-q') {
    const form = el.closest('form');
    delete form.dataset.food;                                   // se cambió el texto: hay que volver a elegir
    const res = searchFoods(el.value);
    form.querySelector('.food-results').innerHTML = el.value.trim()
      ? (res.map(f => foodResultBtn(f, 'pick-food')).join('') || '<p class="muted small">No hay coincidencias. Puedes crearlo en Mis alimentos.</p>')
      : '';
    return;
  }
  if (bind === 'diet-name' || bind === 'meal-name' || bind === 'item-g') {
    const diet = dietById(routeParts()[1]), m = +el.dataset.m;
    if (!diet) return;
    if (bind === 'diet-name') diet.name = el.value;
    else if (bind === 'meal-name') diet.meals[m].name = el.value;
    else { const g = num(el.value), it = diet.meals[m].items[+el.dataset.i]; if (g != null && g >= 0) { if (it.n != null) it.n = g; else it.g = g; paintDietTotals(diet); } }
    save();
    return;
  }
  const i = +el.dataset.i, j = +el.dataset.j;
  if (bind === 'skin') {
    // Vista previa del % mientras escribes
    const f = el.closest('form'), prev = f.querySelector('.skin-preview');
    if (prev) prev.innerHTML = skinPreviewText(SKIN_SITES[db.body.sex].map(([k]) => f.elements[k].value));
    return;
  }
  if (bind === 'crop-zoom') { const c = activeCrop(); if (c) setCropZoom(c, Number(el.value)); return; }
  if (bind === 'myprog-name' || bind === 'myprog-day') {
    const p = db.programs.find(x => x.id === routeParts()[1]);
    if (!p) return;
    if (bind === 'myprog-name') p.name = el.value;
    else {
      p.days[+el.dataset.w].r[+el.dataset.d] = el.value || null;
      planFromProgram(p);
      const sub = $app.querySelector('.bar .sub');
      if (sub) sub.textContent = `${plural(myProgDays(p.days), 'día')} por semana`;
    }
    save();
    return;
  }
  if (bind === 'wq-ml') setQuick(el);
  else if (bind === 'pace-amt') setPaceAmount(el);
  else if (bind === 'routine-name') curRoutine().name = el.value;
  else if (bind === 'ex-name') edEx(i).name = el.value;
  else if (bind === 'ex-rest') {
    const sec = parseRest(el.value);
    if (sec !== null) edEx(i).rest = sec;
  }
  else if (bind === 'ex-repby') {
    const ex = edEx(i), text = el.value.trim();
    const by = Array.from({ length: Math.max(ex.goalSets || 0, j + 1) }, (_, k) => (ex.goalRepsBy || [])[k] || '');
    if (!text) by[j] = '';
    else { const v = parseRange(text, 100); if (v) by[j] = v; }
    ex.goalRepsBy = by;
    repsByOpen.add(ex.id);
  }
  else if (bind === 'ex-rirby') {
    const ex = edEx(i), text = el.value.trim();
    const by = Array.from({ length: Math.max(ex.goalSets || 0, j + 1) }, (_, k) => (ex.goalRirBy || [])[k] || '');
    if (!text) by[j] = '';
    else { const v = parseRange(text, 10); if (v) by[j] = v; }
    ex.goalRirBy = by;
    repsByOpen.add(ex.id);
  }
  else if (bind === 'exprog-text' || bind === 'exprog-base' || bind === 'exprog-w' || bind === 'exprog-inc') {
    const ex = edEx(i);
    ex.prog = { text: '', pos: 0, ...(ex.prog || {}) };
    const key = { 'exprog-base': 'base', 'exprog-w': 'w', 'exprog-inc': 'inc' }[bind];
    if (bind === 'exprog-text') ex.prog.text = el.value;
    else { const v = num(el.value); if (v > 0 && v < 2000) ex.prog[key] = v; else if (!el.value.trim()) delete ex.prog[key]; }
    const prev = $app.querySelector(`.exprog-prev[data-i="${i}"]`);
    if (prev) prev.innerHTML = progPrevHtml(ex, i);   // sin redibujar todo (para no cerrar el teclado)
  }
  else if (bind === 'ex-goal-sets' || bind === 'ex-goal-reps' || bind === 'ex-goal-rir') {
    // Vacío = sin objetivo; si lo escrito no es válido se mantiene lo anterior
    const ex = edEx(i), text = el.value.trim();
    const key = { 'ex-goal-sets': 'goalSets', 'ex-goal-reps': 'goalReps', 'ex-goal-rir': 'goalRir' }[bind];
    if (!text) delete ex[key];
    else if (key === 'goalSets') { const n = parseInt(text, 10); if (n >= 1 && n <= 20 && String(n) === text) ex.goalSets = n; }
    if (key === 'goalSets' && (repsByOpen.has(ex.id) || Array.isArray(ex.goalRepsBy))) {
      // Solo se agregan casillas (las nuevas copian la última); nunca se borran las que ya escribiste,
      // ni siquiera si la casilla de Series queda vacía un momento mientras escribes otro número
      const by = ex.goalRepsBy || [], last = by[by.length - 1] || ex.goalReps || '';
      ex.goalRepsBy = Array.from({ length: Math.max(by.length, ex.goalSets || 0) }, (_, k) => (k < by.length ? by[k] : last));
      // Con 1 serie vuelve la casilla Reps normal, con el rango que tenía esa serie
      if ((ex.goalSets || 0) < 2 && ex.goalRepsBy[0]) ex.goalReps = ex.goalRepsBy[0];
    }
    if (key === 'goalSets' && Array.isArray(ex.goalRirBy)) {   // lo mismo con el RIR de cada serie
      const by = ex.goalRirBy, last = by[by.length - 1] || ex.goalRir || '';
      ex.goalRirBy = Array.from({ length: Math.max(by.length, ex.goalSets || 0) }, (_, k) => (k < by.length ? by[k] : last));
      if ((ex.goalSets || 0) < 2 && ex.goalRirBy[0]) ex.goalRir = ex.goalRirBy[0];
    }
    if (key === 'goalSets') {   // se actualiza sin redibujar todo (para no cerrar el teclado)
      const cell = $app.querySelector(`.reps-cell:not(.rir-cell)[data-i="${i}"]`), wrap = $app.querySelector(`.reps-by-wrap[data-i="${i}"]`);
      const tgl = $app.querySelector(`.reps-by-toggle[data-i="${i}"]`);
      if (cell) cell.innerHTML = repsCell(ex, i);
      const rcell = $app.querySelector(`.rir-cell[data-i="${i}"]`);
      if (rcell) rcell.innerHTML = rirCell(ex, i);
      if (wrap) wrap.innerHTML = repsByOn(ex) ? repsByBlock(ex, i) : '';
      if (tgl) { tgl.hidden = !(ex.goalSets >= 2); tgl.textContent = repsByOn(ex) ? 'Usar un solo rango' : 'Distinto por serie'; }
    }
    else { const v = parseRange(text, key === 'goalReps' ? 100 : 10); if (v) ex[key] = v; }
  }
  else if (bind === 'w' || bind === 'r' || bind === 'r2' || bind === 'rir') {
    const d = cur(), ex = d.exercises[i];
    ex.sets[j][bind] = el.value;
    const cell = $app.querySelector(`[data-mark="${i}-${j}"]`);
    if (cell && !d.deload && !d.comeback) cell.innerHTML = markSpan(liveCmp(ex.sets[j], ex, bestSets(ex.exerciseId, beforeIndex(d), ex.unit, ex.extra ? null : d.routineId, draftGym(d), ex.machine || '')[j]));
    if (bind === 'w') { const v = bwEff(ex.sets[j], lastreEx(ex)).w; $app.querySelectorAll(`[data-rpw="${i}-${j}"]`).forEach(e => { e.textContent = v !== '' ? v : '–'; }); }
    const wl = (bind === 'w' || bind === 'r') && j === 0 && $app.querySelector(`[data-warm="${i}"]`);
    if (wl) wl.innerHTML = warmLine(d, i);
  }
  else if (bind === 'dw' || bind === 'dr' || bind === 'dr2') {
    const d = cur(), ex = d.exercises[i], k = +el.dataset.k, x = ex.sets[j].drops[k];
    x[{ dw: 'w', dr: 'r', dr2: 'r2' }[bind]] = el.value;
    const cell = $app.querySelector(`[data-mark="${i}-${j}-${k}"]`);
    const xc = x.rp ? { ...x, w: bwEff(ex.sets[j], lastreEx(ex)).w } : x;
    if (cell && !d.deload && !d.comeback) cell.innerHTML = markSpan(dropCmp(xc, ex, (bestDrops(ex.exerciseId, beforeIndex(d), ex.unit, ex.extra ? null : d.routineId, draftGym(d), ex.machine || '')[j] || [])[dKey(x, k)]));
  }
  else if (bind === 'snote') cur().exercises[i].sets[j].note = el.value;
  else if (bind === 'note') {
    const key = noteKey(cur().exercises[i].exerciseId, i), text = el.value.trim();
    if (text) db.notes[key] = text; else delete db.notes[key];
  }
  // Anotaste series en este ejercicio: al saltar a otro, queda con ✓
  if (['w', 'r', 'r2', 'rir', 'dw', 'dr', 'dr2'].includes(bind)) { const d = cur(); (d.touched ||= {})[d.exercises[i].exerciseId] = true; }
  save();
});

// Redibuja solo la nota (sin tocar el resto, para no perder el toque en otro botón)
function redrawNote(i) {
  const wrap = $app.querySelector(`[data-note="${i}"]`);
  if (wrap) wrap.outerHTML = noteHtml(cur().exercises[i].exerciseId, i);
}

$app.addEventListener('focusout', e => {
  // Llegaron datos de otro dispositivo mientras escribías: se muestran al terminar
  if (refreshPending) setTimeout(() => {
    if (refreshPending && !(document.activeElement && document.activeElement.matches('#app input'))) {
      refreshPending = false;
      render();
    }
  }, 300);
  const bind = e.target.dataset.bind;
  if (bind === 'note' && editingNote !== null) {
    editingNote = null;
    redrawNote(+e.target.dataset.i);
  } else if (bind === 'ex-name') {
    if (syncHistoryNames()) save();   // al terminar de escribir: el historial toma el nombre nuevo
  } else if (bind === 'ex-rest') {
    const ex = curRoutine() && edEx(+e.target.dataset.i);
    if (ex) e.target.value = ex.rest ? fmtRest(ex.rest) : '';   // muestra el tiempo como m:ss
  } else if (bind === 'pace-amt') {
    refresh();   // al salir del cuadro se recalculan las calorías
  } else if (bind === 'wq-ml') {
    refresh();   // al salir del cuadro se ven los botones rápidos actualizados
  } else if (bind === 'gym-name') {   // vacío: vuelve a un nombre
    const g = gymsList().find(x => x.id === e.target.dataset.id);
    if (g && !g.name.trim()) { g.name = 'Gimnasio'; e.target.value = g.name; save(); }
  } else if (bind === 'exprog-base' || bind === 'exprog-w' || bind === 'exprog-inc') {
    const ex = curRoutine() && edEx(+e.target.dataset.i);
    if (ex && ex.prog) {   // muestra el valor guardado (si escribiste algo inválido vuelve al anterior)
      const k = { 'exprog-base': 'base', 'exprog-w': 'w' }[bind];
      e.target.value = bind === 'exprog-inc' ? toField(progInc(ex)) : ex.prog[k] ? toField(ex.prog[k]) : '';
      refresh();
    }
  } else if (bind === 'exprog-text') {
    if (curRoutine()) refresh();   // aparecen o se esconden "Peso de trabajo" y "1RM base" según lo escrito
  } else if (bind === 'ex-repby' || bind === 'ex-rirby') {
    const ex = curRoutine() && edEx(+e.target.dataset.i);
    if (ex) e.target.value = (ex[bind === 'ex-repby' ? 'goalRepsBy' : 'goalRirBy'] || [])[+e.target.dataset.j] || '';
  } else if (bind && bind.startsWith('ex-goal-')) {
    // Muestra el objetivo guardado ("8 10" queda "8-10"; si no era válido vuelve a lo anterior)
    const ex = curRoutine() && edEx(+e.target.dataset.i);
    if (ex) e.target.value = { 'ex-goal-sets': ex.goalSets, 'ex-goal-reps': ex.goalReps, 'ex-goal-rir': ex.goalRir }[bind] || '';
  }
});

$app.addEventListener('focusin', e => {
  if (e.target.matches('[data-bind="myprog-name"]')) e.target.select();
});

// Entrenando: la tecla → / Enter del teclado salta a la siguiente casilla (peso → repeticiones → RIR → serie siguiente)
const SET_BINDS = ['w', 'r', 'r2', 'rir', 'dw', 'dr'];
$app.addEventListener('keydown', e => {
  const bind = e.target.dataset.bind || '';
  if (e.key === 'Enter' && SET_BINDS.includes(bind)) {
    e.preventDefault();
    const all = [...$app.querySelectorAll(SET_BINDS.map(b => `input[data-bind="${b}"]`).join(','))];
    const next = all[all.indexOf(e.target) + 1];
    if (next) { next.focus(); next.select(); } else e.target.blur();   // la última: cierra el teclado
    return;
  }
  if (e.key === 'Enter' && (bind === 'note' || bind === 'ex-rest' || bind === 'pace-amt' || bind.startsWith('ex-goal-'))) e.target.blur();
});

// Entrenando: doble toque en una casilla vacía copia el número en gris (lo de la vez pasada)
let lastTap = null;
$app.addEventListener('pointerup', e => {
  const el = e.target;
  if (!el.matches || !el.matches('input[data-bind]') || ![...SET_BINDS, 'dr2'].includes(el.dataset.bind)) { lastTap = null; return; }
  const now = Date.now(), prev = lastTap;
  lastTap = { el, t: now, x: e.clientX, y: e.clientY };
  if (!prev || prev.el !== el || now - prev.t > 400 || Math.hypot(e.clientX - prev.x, e.clientY - prev.y) > 30) return;
  lastTap = null;
  const ph = (el.placeholder || '').trim();
  if (el.value !== '' || !/^\d+([.,]\d+)?$/.test(ph)) return;
  el.value = ph;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  try { el.setSelectionRange(ph.length, ph.length); } catch (err) { /* casilla numérica */ }
  if (navigator.vibrate) navigator.vibrate(12);
});

$app.addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target;
  if (viewing && !['new-routine', 'coach-comment', 'add-item', 'chat-send'].includes(f.dataset.form)) { notice(viewOnlyMsg()); return; }
  switch (f.dataset.form) {
    case 'coach-code': linkCoachForm(f); return;
    case 'coach-comment': saveCoachComment(f); return;
    case 'checkin': sendCheckin(f); return;
    case 'login':
    case 'register': submitAuth(f); return;
    case 'profile': saveProfileData(f); return;
    case 'password': submitPassword(f); return;
    case 'delete-account': submitDeleteAccount(f); return;
    case 'import-code': importRoutine(f); return;
    case 'ai-chat': { const t = f.elements.text.value.trim(); if (!t) return; f.elements.text.value = ''; aiCoachSend(t); return; }
    case 'chat-send': sendText(f); return;
    case 'bodyweight': saveBodyweight(f); return;
    case 'goal': saveGoal(f); return;
    case 'bf': saveBf(f); return;
    case 'skin': saveSkinfolds(f); return;
    case 'measures': saveMeasures(f); return;
    case 'sleep': saveSleep(parseHours(f.elements.h.value), f); return;
    case 'food': saveFood(f); return;
    case 'add-item': {
      const diet = dietById(routeParts()[1]), m = +f.dataset.m, item = readFoodForm(f);
      if (!item) return;
      diet.meals[m].items.push(item);
      save(); render();
      return;
    }
    case 'extra-food': {
      const item = readFoodForm(f);
      if (item) addExtra(item);
      return;
    }
    case 'extra-manual': {
      const name = f.elements.name.value.trim(), kcal = num(f.elements.kcal.value);
      const macro = k => { const v = num(f.elements[k].value); return v != null && v >= 0 ? round1(v) : 0; };
      if (!name) return formMsg(f, 'Escribe qué comiste.');
      if (kcal == null || kcal <= 0 || kcal > 5000) return formMsg(f, 'Escribe las calorías (ej. 450).');
      addExtra({ name, kcal: Math.round(kcal), p: macro('p'), c: macro('c'), f: macro('f') });
      return;
    }
    case 'water-edit': {
      const ml = Math.round(num(f.elements.ml.value) || 0), entry = waterDay()[Number(f.dataset.k)];
      if (ml < 10 || ml > 5000) { notice('Escribe una cantidad en ml (ej. 300).'); return; }
      if (entry) entry.ml = ml;
      waterEditing = null;
      save(); render();
      return;
    }
    case 'water-custom': {
      const ml = Math.round(num(f.elements.ml.value) || 0);
      if (ml < 10 || ml > 5000) return formMsgOr(f, 'Escribe una cantidad en ml (ej. 330).');
      addWater(ml);
      return;
    }
    case 'water-goal': {
      const liters = num(f.elements.liters.value);
      if (liters == null || liters < 0.5 || liters > 10) return formMsg(f, 'Escribe tu meta en litros (ej. 3 o 2,5).');
      db.water.goalMl = Math.round(liters * 1000);
      save(); render();
      formMsg($app.querySelector('[data-form="water-goal"]'), `Meta guardada: ${fmtL(db.water.goalMl)} L`, true);
      return;
    }
  }
  const title = f.elements.title.value.trim();
  if (!title) return;
  if (f.dataset.form === 'save-as-routine') saveFreeAsRoutine(f.dataset.id, title);
  else if (f.dataset.form === 'new-routine') {
    const r = { id: uid(), name: title, exercises: [] };
    db.routines.push(r);
    save();
    go('#/rutina/' + r.id);
  }
});

// ---------- Inicio ----------
// Link de rutina compartida (?r=CÓDIGO): se guarda para importarla y se limpia la dirección
const linkParams = new URLSearchParams(location.search);
if (linkParams.get('app') === 'android' || document.referrer.startsWith('android-app://cl.desdel.app')) {
  try { sessionStorage.setItem('desdel-android', '1'); } catch (e) { /* sin almacenamiento */ }
  if (linkParams.has('app')) {
    linkParams.delete('app');
    const qs = linkParams.toString();
    history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`);
  }
}
const isLocal = ['localhost', '127.0.0.1'].includes(location.hostname);
const isIPhone = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isInstalled = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
// Abierta dentro de Instagram, Facebook o TikTok: se avisa que hay que abrirla en Chrome o Safari.
// Se guarda el link completo (con ?g= o ?r=) para no perder la invitación al cambiar de navegador. En local: ?ig
const inAppName = /Instagram/i.test(navigator.userAgent) ? 'Instagram'
  : /FBAN|FBAV|FB_IAB|FBIOS|Messenger/i.test(navigator.userAgent) ? 'Facebook'
  : /TikTok|musical_ly|BytedanceWebview/i.test(navigator.userAgent) ? 'TikTok'
  : isLocal && linkParams.has('ig') ? 'Instagram' : null;
if (inAppName && !isInstalled && sessionStorage.getItem('desdel-inapp-ok') !== '1') {
  const u = new URL(location.href);
  u.searchParams.delete('ig'); u.hash = '';
  inApp = { app: inAppName, url: u.href, android: /Android/i.test(navigator.userAgent) || (isLocal && linkParams.has('android')) };
}
if (linkParams.has('pago')) {
  payResult = ['ok', 'pendiente', 'no'].includes(linkParams.get('pago')) ? linkParams.get('pago') : null;
  for (const k of ['pago', 'collection_id', 'collection_status', 'payment_id', 'status', 'external_reference', 'payment_type', 'merchant_order_id', 'preference_id', 'site_id', 'processing_mode', 'merchant_account_id']) linkParams.delete(k);
  const qs = linkParams.toString();
  history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}#/planes`);
}
const linkCode = linkParams.get('r') || linkParams.get('g') || linkParams.get('k');   // r = rutina o dieta, g = gymbro, k = coach
if (linkCode) {
  // En Safari de iPhone (fuera de la app) se muestra el código para copiarlo; en local se prueba con ?ios
  if ((isIPhone && !isInstalled) || (isLocal && linkParams.has('ios'))) {
    handoffCode = normCode(linkCode);
    handoffGymbro = linkParams.has('g');
    handoffCoach = linkParams.has('k');
  } else localStorage.setItem(PENDING_IMPORT, normCode(linkCode));
  linkParams.delete('r');
  linkParams.delete('g');
  linkParams.delete('k');
  const qs = linkParams.toString();
  history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`);
}

render();   // pantalla de carga

window.addEventListener('online', () => { sync(); paintSync(); });
window.addEventListener('offline', paintSync);

try {
  // En el computador de desarrollo se puede probar sin Firebase con ?fake
  const fake = ['localhost', '127.0.0.1'].includes(location.hostname) && new URLSearchParams(location.search).has('fake');
  cloud = await import(fake ? './cloud-fake.js' : './cloud.js');
  cloud.onUser(handleUser);
} catch (e) {
  console.error(e);
  status = 'fatal';
  render();
}

if ('serviceWorker' in navigator) {
  // Si llega una versión nueva de la app, recarga una vez para mostrarla (los datos ya están guardados)
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !reloaded) { reloaded = true; location.reload(); }
  });
  navigator.serviceWorker.register('sw.js');
  // Tocaste un aviso con Desdel abierta: sw.js pide ir a esa pantalla
  navigator.serviceWorker.addEventListener('message', e => {
    const h = e.data && e.data.type === 'go' && e.data.hash;
    if (typeof h === 'string' && h.startsWith('#/') && location.hash !== h) location.hash = h;
  });
}
// Pide al navegador que no borre los datos automáticamente
if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
// Videos de técnica: con internet se guardan todos en el teléfono (de a uno y en segundo plano)
// para verlos sin internet. Se bajan una sola vez; los que ya no se usan se borran.
const VIDEO_CACHE = 'desdel-videos-v5';   // el mismo nombre que en sw.js
async function saveVideos() {
  if (!('caches' in window) || !navigator.onLine) return;
  try {
    const cache = await caches.open(VIDEO_CACHE);
    const want = [...new Set(GUIDES.filter(g => g.video).flatMap(g => [g.video, thumbOf(g)]).map(u => new URL(u, location.href).href))];
    const have = await cache.keys();
    for (const r of have) if (!want.includes(r.url)) await cache.delete(r);
    const saved = new Set(have.map(r => r.url));
    for (const url of want) {
      if (saved.has(url)) continue;
      if (!navigator.onLine) return;
      const res = await fetch(url, { cache: 'no-cache' });
      if (res.status === 200) await cache.put(url, res);
    }
  } catch (e) { /* sin internet o sin espacio: se intenta de nuevo la próxima vez */ }
}
setTimeout(saveVideos, 6000);
