// src/core/cron.js — planification façon Hermes (tâches cron) : parseur d'expressions cron
// 5 champs (minute heure jour-mois mois jour-semaine) + calcul du prochain déclenchement.
// Zéro dépendance, fonctions pures (testables) — aucune I/O ici.

const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DOW_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

// Parse un champ cron : "*", "*/n", "a", "a-b", "a-b/n", listes "a,b,c", noms (mois/jour).
// Retourne un Set d'entiers dans [min..max]. Lève Error si invalide.
export function parseCronField(raw, min, max, names = null) {
  const field = String(raw ?? '').trim().toLowerCase();
  if (!field) throw new Error('champ cron vide');
  const out = new Set();
  for (const part of field.split(',')) {
    const p = part.trim();
    if (!p) throw new Error(`champ cron invalide: "${raw}" (élément vide)`);
    const m = p.match(/^(\*|\d+|[a-z]+)(?:-(\d+|[a-z]+))?(?:\/(\d+))?$/);
    if (!m) throw new Error(`champ cron invalide: "${p}"`);
    let loRaw = m[1];
    let hiRaw = m[2];
    const step = m[3] !== undefined ? Number.parseInt(m[3], 10) : 1;
    if (!Number.isInteger(step) || step < 1) throw new Error(`pas invalide dans "${p}"`);
    const resolve = (v) => {
      if (v === '*') return null;
      if (/^\d+$/.test(v)) {
        const n = Number.parseInt(v, 10);
        return n;
      }
      if (names) {
        const i = names.indexOf(v);
        if (i >= 0) return min + i; // noms commencent à la valeur min du champ
      }
      throw new Error(`valeur invalide "${v}" dans "${p}"`);
    };
    const lo = resolve(loRaw);
    const hi = hiRaw !== undefined ? resolve(hiRaw) : lo;
    if (lo === null && hi !== null) throw new Error(`plage invalide dans "${p}"`);
    const loV = lo === null ? min : lo;
    const hiV = hi === null ? max : hi;
    if (loV < min || hiV > max || loV > hiV) {
      throw new Error(`plage hors limites dans "${p}" (attendu ${min}..${max})`);
    }
    for (let v = loV; v <= hiV; v += step) out.add(v === 7 && max === 7 && min === 0 ? 0 : v); // 7 = dimanche = 0
  }
  if (out.size === 0) throw new Error(`champ cron vide après parsing: "${raw}"`);
  return out;
}

// Parse une expression cron 5 champs → { min, hour, dom, mon, dow } (Sets).
// dom/dow : 0-7 (0 et 7 = dimanche), mon : 1-12 (+ noms jan..dec).
export function parseCronExpr(expr) {
  const parts = String(expr ?? '').trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`expression cron invalide: 5 champs attendus (min heure jour mois jour-semaine), reçu ${parts.length}`);
  }
  return {
    min: parseCronField(parts[0], 0, 59),
    hour: parseCronField(parts[1], 0, 23),
    dom: parseCronField(parts[2], 1, 31),
    mon: parseCronField(parts[3], 1, 12, MONTH_NAMES),
    dow: parseCronField(parts[4], 0, 7, DOW_NAMES),
    // « restreint » = champ explicitement borné (pas exactement « * ») — utilisé pour la règle OU dom/dow
    domRestricted: parts[2] !== '*',
    dowRestricted: parts[4] !== '*',
  };
}

// Normalise un objet schedule :
//   { kind:'interval', everySec }  — everySec entier dans [30, 31536000]
//   { kind:'cron', expr }          — expression 5 champs
//   { kind:'once', runAt }          — job ponctuel (P5.3) : runAt = ms epoch, doit être > now à la création
//   { cron: '0 9 * * *' }          — forme courte (texte parsé)
//   { once: true, runAt }          — forme courte ponctuelle
//   une CHAÎNE (P5.3)               — expression cron (« 0 9 * * * ») OU langage naturel FR/EN
//                                    (« dans 30 min », « tous les jours à 9h », « en semaine à 9h »,
//                                     « toutes les 5 min », « every day at 9am », « in 30 minutes »…) :
//                                     délègue à parseScheduleText → { cron } | { once:true, runAt }.
// Retourne { kind:'interval', everySec } | { kind:'cron', expr, parsed } | { kind:'once', runAt } ;
// lève Error (message explicite) sinon.
export function parseSchedule(s, opts = {}) {
  if (typeof s === 'string') {
    const r = parseScheduleText(s, opts);
    if (!r.ok) throw new Error(r.error);
    const sc = r.schedule;
    if (sc.once) return { kind: 'once', runAt: sc.runAt };
    return { kind: 'cron', expr: sc.cron, parsed: parseCronExpr(sc.cron) };
  }
  if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error('schedule requis (objet ou chaîne de planification)');
  // formes courtes { cron } / { once, runAt }
  if (typeof s.cron === 'string') {
    const parsed = parseCronExpr(s.cron);
    return { kind: 'cron', expr: s.cron.trim().replace(/\s+/g, ' '), parsed };
  }
  if (s.once === true || s.kind === 'once') {
    const runAt = s.runAt;
    if (typeof runAt !== 'number' || !Number.isInteger(runAt) || runAt <= 0 || runAt > 4102444800000) {
      throw new Error('schedule.once.runAt invalide (ms epoch entier > 0 attendu)');
    }
    return { kind: 'once', runAt };
  }
  if (s.kind === 'interval') {
    if (typeof s.everySec !== 'number' || !Number.isInteger(s.everySec) || s.everySec < 30 || s.everySec > 31536000) {
      throw new Error('schedule.interval.everySec invalide (entier 30..31536000 attendu)');
    }
    return { kind: 'interval', everySec: s.everySec };
  }
  if (s.kind === 'cron') {
    if (typeof s.expr !== 'string' || !s.expr.trim()) throw new Error('schedule.cron.expr requis (chaîne 5 champs)');
    const parsed = parseCronExpr(s.expr);
    return { kind: 'cron', expr: s.expr.trim().replace(/\s+/g, ' '), parsed };
  }
  throw new Error("schedule.kind invalide (attendu 'interval' | 'cron' | 'once')");
}

/* ================= P5.3 — parseur de planification en langage naturel (FR/EN) =================
 * Fonction PURE (aucune I/O) : parseScheduleText(text, { now }) →
 *   { ok: true,  schedule: { cron: '0 9 * * *' } }            — expression cron (classique ou NL récurrent)
 *   { ok: true,  schedule: { once: true, runAt: <ms epoch> } }   — job ponctuel (« dans 30 min » / « in 2 hours »)
 *   { ok: false, schedule: null, error: '<message explicite>' }  — planning non compris / invalide
 * Reconnaît :
 *   - expression cron 5 champs classique : « 0 9 * * * », « * /5 * * * * » (pas de 5), « 0 9 * * mon-fri »…
 *   - ponctuel : « dans 30 min », « in 30 minutes », « dans 2 h », « in 2 hours », « dans 3 jours »…
 *     (délai minimum 1 minute — « dans 0 min » est refusé explicitement)
 *   - récurrent : « toutes les 5 min », « every 5 minutes », « toutes les 2 h », « every hour »…
 *     (granularité minute : « toutes les 30 s » est refusé explicitement)
 *   - quotidien : « tous les jours à 9h », « tous les jours à 9h30 », « every day at 9am » / « at 9:30pm », « daily at 18h »…
 *   - semaine ouvrée : « en semaine à 9h », « weekdays at 9:00 »…
 *   - jour de semaine : « tous les lundis à 10h », « every monday at 10:00 »…
 * Heures invalides explicites : « à 25h », « à 9h75 » → ok:false avec message.
 */

const UNIT_MS = {
  s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000, seconde: 1000, secondes: 1000,
  min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000, m: 60_000,
  h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000, heure: 3_600_000, heures: 3_600_000,
  j: 86_400_000, jour: 86_400_000, jours: 86_400_000, day: 86_400_000, days: 86_400_000,
  sem: 604_800_000, semaine: 604_800_000, semaines: 604_800_000, week: 604_800_000, weeks: 604_800_000,
};
const ONCE_MIN_MS = 60_000; // délai minimum d'un job ponctuel (1 min) : « dans 0 min » refusé
const ONCE_MAX_MS = 10 * 366 * 24 * 3600 * 1000; // plafond 10 ans
const RE_CRON_FIELD = /^[0-9a-z*,\/\-]+$/i;
const DOW_FR = { dimanche: 0, dimanches: 0, lundi: 1, lundis: 1, mardi: 2, mardis: 2, mercredi: 3, mercredis: 3, jeudi: 4, jeudis: 4, vendredi: 5, vendredis: 5, samedi: 6, samedis: 6 };
const DOW_EN = { sunday: 0, sundays: 0, monday: 1, mondays: 1, tuesday: 2, tuesdays: 2, wednesday: 3, wednesdays: 3, thursday: 4, thursdays: 4, friday: 5, fridays: 5, saturday: 6, saturdays: 6 };

// Parse une heure « 9h », « 9h30 », « 9:30 », « 9 », « 9am », « 9:30pm », « 21h » → { h, m }.
// Lève Error (message explicite) si invalide (25h, 9h75, heure vide…).
function parseHeure(raw) {
  const m = String(raw || '').trim().toLowerCase().match(/^(\d{1,2})(?:([h:])(\d{1,2})?)?\s*(am|pm)?$/);
  if (!m) throw new Error(`heure invalide « ${String(raw).slice(0, 12)} » (attendu « 9h », « 9h30 », « 9:30 », « 9am », « 21h »)`);
  let h = Number.parseInt(m[1], 10);
  const mi = m[3] !== undefined ? Number.parseInt(m[3], 10) : 0;
  const ap = m[4] || '';
  if (ap === 'am' && h === 12) h = 0;
  if (ap === 'pm' && h !== 12) h += 12;
  if (h > 23) throw new Error(`heure invalide « ${String(raw).slice(0, 12)} » (0..23 attendu, reçu ${h})`);
  if (mi > 59) throw new Error(`minutes invalides dans « ${String(raw).slice(0, 12)} » (0..59 attendu, reçues ${mi})`);
  return { h, m: mi };
}

function cronFromHeure(h, m, dow) {
  return `${m} ${h} * * ${dow !== undefined ? dow : '*'}`;
}

// Tente l'expression cron 5 champs ; retourne { cron } ou null si ce n'est pas la forme cron.
function tryCronExpr(text) {
  const parts = text.split(/\s+/);
  if (parts.length !== 5 || !parts.every((p) => RE_CRON_FIELD.test(p))) return null;
  const expr = parts.join(' ');
  parseCronExpr(expr); // lève Error si invalide (ex. « 0 25 * * * ») → propagé comme erreur explicite
  return { cron: expr };
}

export function parseScheduleText(text, { now = Date.now() } = {}) {
  try {
    const raw = String(text ?? '').trim().replace(/\s+/g, ' ');
    if (!raw) return { ok: false, schedule: null, error: 'planification vide' };
    if (raw.length > 200) return { ok: false, schedule: null, error: 'planification trop longue (> 200 car.)' };
    const low = raw.toLowerCase();

    // 1. expression cron classique ?
    const asCron = tryCronExpr(low);
    if (asCron) return { ok: true, schedule: asCron };

    // 2. job ponctuel : « dans 30 min » / « in 30 minutes » / « dans 2 h » / « in 2 hours » / « dans 3 jours »…
    let m = low.match(/^(?:dans|in|after)\s+(\d{1,6})\s*([a-z]+)$/);
    if (m) {
      const n = Number.parseInt(m[1], 10);
      const unit = UNIT_MS[m[2]];
      if (unit === undefined) {
        return { ok: false, schedule: null, error: `unité inconnue « ${m[2]} » dans « ${raw.slice(0, 60)} » (attendu s/sec, min, h/heure, j/jour, semaine…)` };
      }
      const delay = n * unit;
      if (delay < ONCE_MIN_MS) {
        return { ok: false, schedule: null, error: `délai trop court dans « ${raw.slice(0, 60)} » : minimum 1 minute pour un job ponctuel (« dans 0 min » est refusé)` };
      }
      if (delay > ONCE_MAX_MS) return { ok: false, schedule: null, error: `délai trop long dans « ${raw.slice(0, 60)} » (> 10 ans)` };
      return { ok: true, schedule: { once: true, runAt: now + delay } };
    }

    // 3. récurrent à intervalle : « toutes les 5 min » / « every 5 minutes » / « toutes les 2 h » / « every hour »…
    m = low.match(/^(?:toutes? les|chaque|every|all)\s+(?:les\s+)?(\d{1,4})\s*(minutes?|mins?|min|heures?|hours?|hrs?|h|secondes?|secs?|s)\b/) ||
        low.match(/^(?:toutes les|every|chaque)\s+(\d{1,4})\s*(min|h|s)\b/);
    if (m) {
      const n = Number.parseInt(m[1], 10);
      const u = m[2];
      if (/^s(econde)?s?$|^secs?$|^s$/.test(u)) {
        return { ok: false, schedule: null, error: `« ${raw.slice(0, 60)} » : granularité sous-minute non supportée (cron = à la minute ; minimum « toutes les 1 min »)` };
      }
      if (/^h(eure)?s?$|^hrs?$|^h$/.test(u)) {
        if (n < 1 || n > 23) return { ok: false, schedule: null, error: `intervalle d'heures invalide (1..23 attendu, reçu ${n})` };
        return { ok: true, schedule: { cron: `0 */${n} * * *` } };
      }
      // minutes
      if (n < 1 || n > 59) {
        if (n % 60 === 0 && n / 60 <= 23) return { ok: true, schedule: { cron: `0 */${n / 60} * * *` } };
        return { ok: false, schedule: null, error: `intervalle de minutes invalide (1..59 attendu, reçu ${n})` };
      }
      return { ok: true, schedule: { cron: `*/${n} * * * *` } };
    }
    if (/^(?:toutes les heures|every hour|hourly|chaque heure)$/.test(low)) {
      return { ok: true, schedule: { cron: '0 * * * *' } };
    }

    // 4. quotidien : « tous les jours à 9h » / « every day at 9am » / « daily at 18h30 »…
    m = low.match(/^(?:tous les jours|every day|chaque jour|daily)\s+(?:à|at)\s+([0-9h:ampm\s.]+)$/);
    if (m) {
      const t = parseHeure(m[1]);
      return { ok: true, schedule: { cron: cronFromHeure(t.h, t.m) } };
    }

    // 5. jours ouvrés : « en semaine à 9h » / « weekdays at 9:00 » / « en semaine » (9h par défaut ? non : heure requise)
    m = low.match(/^(?:en semaine|weekdays?|en semaine ouvrée|working days)\s+(?:à|at)\s+([0-9h:ampm\s.]+)$/);
    if (m) {
      const t = parseHeure(m[1]);
      return { ok: true, schedule: { cron: `${t.m} ${t.h} * * 1-5` } };
    }

    // 6. jour de semaine précis : « tous les lundis à 10h » / « every monday at 10:00 »…
    const daysAlt = [...Object.keys(DOW_FR), ...Object.keys(DOW_EN)].join('|');
    const reDay = new RegExp(`^(?:tous les|every|chaque|le|on)\\s+(${daysAlt})\\s*(?:à|at)\\s+([0-9h:ampm\\s.]+)$`);
    const reDay2 = new RegExp(`^(${daysAlt})\\s+(?:à|at)\\s+([0-9h:ampm\\s.]+)$`);
    m = low.match(reDay) || low.match(reDay2);
    if (m) {
      const day = m[1];
      const dow = DOW_FR[day] !== undefined ? DOW_FR[day] : DOW_EN[day];
      const t = parseHeure(m[2]);
      return { ok: true, schedule: { cron: `${t.m} ${t.h} * * ${dow}` } };
    }

    return {
      ok: false,
      schedule: null,
      error:
        `planification non comprise : « ${raw.slice(0, 80)} » — attendu : expression cron 5 champs (« 0 9 * * * ») ou langage naturel ` +
        '(« dans 30 min » / « in 2 hours », « tous les jours à 9h » / « every day at 9am », « en semaine à 9h » / « weekdays at 9:00 », ' +
        '« toutes les 5 min » / « every 5 minutes », « tous les lundis à 10h » / « every monday at 10:00 »…)', 
    };
  } catch (e) {
    return { ok: false, schedule: null, error: String((e && e.message) || e) };
  }
}

function dayMatchesWall(parsed, dom, dow) {
  const domOk = parsed.dom.has(dom);
  const dowOk = parsed.dow.has(dow);
  if (parsed.domRestricted && parsed.dowRestricted) return domOk || dowOk; // sémantique vixie : OU si les deux sont restreints
  if (parsed.domRestricted) return domOk;
  if (parsed.dowRestricted) return dowOk;
  return true;
}

function dayMatches(parsed, d) {
  return dayMatchesWall(parsed, d.getDate(), d.getDay());
}

// Prochain déclenchement strictement après fromMs (ms epoch) pour une expression parsée.
// tz = null → heure locale du serveur (comportement historique) ; tz = IANA → évaluation dans ce
// fuseau (F16/B13). Retourne un ms epoch, ou null si aucun match dans les 5 ans (ex. 31 février).
export function nextRunAfter(parsed, fromMs, tz = null) {
  if (tz) return nextRunAfterInTz(parsed, fromMs, tz);
  // On part de la minute suivante (les secondes sont ignorées : granularité minute).
  let t = new Date(fromMs);
  t.setSeconds(0, 0);
  t = new Date(t.getTime() + 60_000);
  const cap = t.getTime() + 5 * 366 * 24 * 3600 * 1000;
  while (t.getTime() <= cap) {
    if (!parsed.mon.has(t.getMonth() + 1)) {
      t = new Date(t.getFullYear(), t.getMonth() + 1, 1, 0, 0, 0, 0); // 1er du mois suivant
      continue;
    }
    if (!dayMatches(parsed, t)) {
      t = new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1, 0, 0, 0, 0); // jour suivant 00:00
      continue;
    }
    if (!parsed.hour.has(t.getHours())) {
      t = new Date(t.getFullYear(), t.getMonth(), t.getDate(), t.getHours() + 1, 0, 0, 0); // heure suivante
      continue;
    }
    if (!parsed.min.has(t.getMinutes())) {
      t = new Date(t.getTime() + 60_000); // minute suivante
      continue;
    }
    return t.getTime();
  }
  return null;
}

// Prochain run pour un schedule normalisé, strictement après fromMs (défaut now).
// tz optionnel (IANA) : le parseur évalue l'expression dans ce fuseau (F16/B13).
// P5.3 — kind 'once' : runAt si encore dans le futur, sinon null (job ponctuel consommé).
export function nextRunFor(schedule, fromMs = Date.now(), tz = null) {
  if (schedule.kind === 'interval') return fromMs + schedule.everySec * 1000;
  if (schedule.kind === 'once') return schedule.runAt > fromMs ? schedule.runAt : null;
  return nextRunAfter(schedule.parsed, fromMs, tz || null);
}

/* ================= F16/B13 — fuseau horaire par job (IANA, via Intl.DateTimeFormat) =================
 * Le parseur cron évalue l'expression dans l'« horloge murale » du fuseau du job : on itère sur
 * les composantes murales (année, mois, jour, heure, minute) du fuseau, puis on convertit en epoch
 * via l'offset du fuseau (point fixe). Les heures murales inexistantes (trou DST, ex. 02:30 le
 * jour du passage à l'heure d'été à New York) sont sautées (vérification par aller-retour) ;
 * les heures ambiguës (retour à l'heure d'hiver) sont résolues à la première occurrence.
 * Zéro dépendance, fonctions pures (testables) — aucune I/O ici.
 */

// Valide un fuseau IANA via Intl.DateTimeFormat (lève Error si inconnu d'ICU).
// null/undefined/'' → null (défaut = heure locale du serveur, comportement historique).
export function validateTimezone(tz) {
  if (tz === null || tz === undefined || tz === '') return null;
  if (typeof tz !== 'string') throw new Error('timezone doit être une chaîne IANA ou null');
  const t = tz.trim();
  if (!t) return null;
  if (t.length > 64) throw new Error('timezone trop long (> 64 car.)');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: t }).format(0);
  } catch {
    throw new Error(`timezone invalide (IANA inconnu de Intl.DateTimeFormat): "${t}"`);
  }
  return t;
}

const DTF_CACHE = new Map(); // tz → Intl.DateTimeFormat (formatToParts, h23)
function dtfFor(tz) {
  let f = DTF_CACHE.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    DTF_CACHE.set(tz, f);
  }
  return f;
}

// Composantes murales (wall clock) de ms epoch dans le fuseau tz : { year, month, day, hour,
// minute, second, dow }. dow = jour de la semaine de la date calendaire (indépendant du fuseau).
export function wallClockIn(tz, ms) {
  const parts = dtfFor(tz).formatToParts(new Date(ms));
  const o = {};
  for (const p of parts) if (p.type !== 'literal') o[p.type] = p.value;
  const year = Number(o.year);
  const month = Number(o.month);
  const day = Number(o.day);
  const hour = Number(o.hour) % 24; // h23 → 0..23 (sécurité)
  const minute = Number(o.minute);
  const second = Number(o.second || 0);
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return { year, month, day, hour, minute, second, dow };
}

// Offset du fuseau (ms) à l'instant epochMs : UTC(murale) - epoch (tronqué à la seconde,
// granularité minute du parseur — l'offset varie au plus d'une heure, jamais d'une seconde).
function tzOffsetMs(tz, epochMs) {
  const w = wallClockIn(tz, epochMs);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return asUtc - Math.floor(epochMs / 1000) * 1000;
}

// Epoch ms de l'horloge murale (y, mo, d, h, mi) dans le fuseau tz (point fixe sur l'offset,
// 3 itérations suffisent ; l'oscillation du trou DST est tranchée par l'appelant via aller-retour).
export function epochFromWall(tz, y, mo, d, h, mi) {
  const asUtc = Date.UTC(y, mo - 1, d, h, mi, 0);
  let epoch = asUtc - tzOffsetMs(tz, asUtc);
  for (let i = 0; i < 3; i++) {
    const next = asUtc - tzOffsetMs(tz, epoch);
    if (next === epoch) break;
    epoch = next;
  }
  return epoch;
}

function daysInMonth(y, mo) {
  return new Date(Date.UTC(y, mo, 0)).getUTCDate(); // jour 0 du mois suivant = dernier jour de mo
}

// Prochain déclenchement strictement après fromMs, évalué dans l'horloge murale du fuseau tz.
function nextRunAfterInTz(parsed, fromMs, tz) {
  const start = wallClockIn(tz, fromMs);
  let y = start.year, mo = start.month, d = start.day, h = start.hour, mi = start.minute + 1;
  const carry = () => { // normalise les retenues (minute → heure → jour → mois → année)
    if (mi > 59) { mi = 0; h++; }
    if (h > 23) { h = 0; d++; }
    if (d > daysInMonth(y, mo)) { d = 1; mo++; if (mo > 12) { mo = 1; y++; } }
  };
  carry();
  const maxIter = 5 * 366 * 24 * 60 + 10; // même plafond ~5 ans que la version heure locale
  for (let iter = 0; iter < maxIter; iter++) {
    if (!parsed.mon.has(mo)) { // mois suivant, 1er jour 00:00
      mo++; d = 1; h = 0; mi = 0;
      if (mo > 12) { mo = 1; y++; }
      continue;
    }
    const dow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
    if (!dayMatchesWall(parsed, d, dow)) { // jour suivant 00:00
      d++; h = 0; mi = 0;
      carry();
      continue;
    }
    if (!parsed.hour.has(h)) { // heure suivante 00 min
      h++; mi = 0;
      carry();
      continue;
    }
    if (!parsed.min.has(mi)) { // minute suivante
      mi++;
      carry();
      continue;
    }
    // Correspondance murale trouvée → conversion en epoch, vérifiée par aller-retour :
    // une heure murale inexistante (trou DST) ne revient pas identique → on saute la minute.
    const epoch = epochFromWall(tz, y, mo, d, h, mi);
    const back = wallClockIn(tz, epoch);
    if (back.year === y && back.month === mo && back.day === d && back.hour === h && back.minute === mi) {
      return epoch;
    }
    mi++;
    carry();
  }
  return null;
}

/* ================= Addendum v9 §48.3 (bloc B3) — livraison + historique d'exécutions =================
 * Fonctions pures (aucune I/O) pour :
 *  - `delivery` d'un job : { type:'session', sessionId? } (défaut) | { type:'gateway', platform, chatId, label? }
 *  - l'historique des exécutions (ring buffer plafonné) : data/cron-executions.json côté feature.
 */

// Miroir local de RE_ID (src/features/mcp.js, contrat §5.8) — core ne doit pas importer une feature.
export const RE_ID_CORE = /^[A-Za-z0-9_-]{1,64}$/;

// Plateformes gateway connues (src/features/gateway.js) — whitelist (contrat §48.3).
export const DELIVERY_PLATFORMS = ['telegram', 'discord', 'slack', 'whatsapp'];
export const DELIVERY_TYPES = ['session', 'gateway'];

const MAX_DELIVERY_LABEL = 120;

// Valide/normalise le champ `delivery` d'un job cron. Lève Error si invalide.
//   null/undefined        → { type:'session', sessionId:null }   (défaut, rétrocompatible)
//   { type:'session', sessionId? } → sessionId validé RE_ID_CORE si présent
//   { type:'gateway', platform, chatId, label? } → platform whitelist, chatId RE_ID_CORE
// Les clés inconnues sont ignorées (forme normalisée en sortie).
export function validateDelivery(raw) {
  if (raw === null || raw === undefined || raw === '') {
    return { type: 'session', sessionId: null };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('delivery doit être un objet { type, … } ou null');
  }
  const type = String(raw.type || '');
  if (!DELIVERY_TYPES.includes(type)) {
    throw new Error(`delivery.type invalide (attendu ${DELIVERY_TYPES.join('|')})`);
  }
  if (type === 'session') {
    let sessionId = null;
    if (raw.sessionId !== undefined && raw.sessionId !== null && raw.sessionId !== '') {
      if (typeof raw.sessionId !== 'string' || !RE_ID_CORE.test(raw.sessionId)) {
        throw new Error('delivery.sessionId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
      }
      sessionId = raw.sessionId;
    }
    return { type: 'session', sessionId };
  }
  // type === 'gateway'
  const platform = String(raw.platform || '');
  if (!DELIVERY_PLATFORMS.includes(platform)) {
    throw new Error(`delivery.platform invalide (whitelist: ${DELIVERY_PLATFORMS.join('|')})`);
  }
  const chatId = String(raw.chatId || '');
  if (!RE_ID_CORE.test(chatId)) {
    throw new Error('delivery.chatId invalide (attendu ^[A-Za-z0-9_-]{1,64}$)');
  }
  let label;
  if (raw.label !== undefined && raw.label !== null && raw.label !== '') {
    if (typeof raw.label !== 'string') throw new Error('delivery.label doit être une chaîne');
    label = raw.label.trim().slice(0, MAX_DELIVERY_LABEL);
    if (!label) throw new Error('delivery.label vide après trim');
    if (raw.label.length > MAX_DELIVERY_LABEL + 200) throw new Error(`delivery.label trop long (> ${MAX_DELIVERY_LABEL} car. utiles)`);
  }
  const out = { type: 'gateway', platform, chatId };
  if (label) out.label = label;
  return out;
}

/* ---------- Historique d'exécutions (ring buffer) ---------- */

export const EXECUTION_STATUSES = ['done', 'error', 'stopped'];
export const EXECUTIONS_MAX = 500; // ring buffer, contrat §48.3
export const EXECUTION_ERROR_MAX = 300;

// Crée une exécution « en cours » (status null tant que non finalisée — jamais persistée telle quelle).
// startedAt/endedAt en ISO ; durationMs en ms.
export function createExecution({ id, jobId, sessionId, runId, manual = false, startedAtMs = Date.now() }) {
  if (typeof id !== 'string' || !RE_ID_CORE.test(id)) throw new Error('execution.id invalide (RE_ID)');
  if (typeof jobId !== 'string' || !RE_ID_CORE.test(jobId)) throw new Error('execution.jobId invalide (RE_ID)');
  if (typeof runId !== 'string' || !RE_ID_CORE.test(runId)) throw new Error('execution.runId invalide (RE_ID)');
  if (sessionId != null && (typeof sessionId !== 'string' || !RE_ID_CORE.test(sessionId))) throw new Error('execution.sessionId invalide (RE_ID)');
  return {
    id,
    jobId,
    sessionId: sessionId || null,
    runId,
    manual: Boolean(manual),
    startedAt: new Date(startedAtMs).toISOString(),
    endedAt: null,
    durationMs: null,
    status: null, // 'done'|'error'|'stopped' une fois finalisée
    error: null,
  };
}

// Finalise une exécution : status ∈ EXECUTION_STATUSES, endedAt ISO, durationMs, error tronqué.
// Retourne une NOUVELLE entrée (immuable). Lève Error si status invalide.
export function finalizeExecution(exec, status, { error = null, endedAtMs = Date.now() } = {}) {
  if (!EXECUTION_STATUSES.includes(status)) {
    throw new Error(`status invalide (attendu ${EXECUTION_STATUSES.join('|')})`);
  }
  if (!exec || typeof exec !== 'object' || typeof exec.startedAt !== 'string') {
    throw new Error('exécution invalide (startedAt requis)');
  }
  const startedMs = Date.parse(exec.startedAt);
  const endedMs = Number.isFinite(endedAtMs) ? endedAtMs : Date.now();
  const out = {
    ...exec,
    endedAt: new Date(endedMs).toISOString(),
    durationMs: Number.isFinite(startedMs) ? Math.max(0, endedMs - startedMs) : null,
    status,
  };
  if (error != null && error !== '') {
    out.error = String(error).slice(0, EXECUTION_ERROR_MAX); // jamais de contenu de message
  } else {
    delete out.error;
  }
  return out;
}

// Pousse une exécution dans le ring buffer (immuable) : conserve les max dernières entrées.
export function pushExecution(list, exec, max = EXECUTIONS_MAX) {
  const arr = Array.isArray(list) ? list : [];
  return [...arr, exec].slice(-Math.max(1, max));
}

// Filtre les exécutions d'un job, plus récentes d'abord, limité à `limit` entrées.
export function filterExecutionsByJob(list, jobId, limit = 50) {
  const arr = Array.isArray(list) ? list : [];
  const n = Number.isInteger(limit) && limit > 0 ? limit : 50;
  return arr.filter((e) => e && e.jobId === jobId).slice(-n).reverse();
}

// Assainissement défensif à la lecture de data/cron-executions.json (fichier externe, ne pas faire confiance).
export function sanitizeExecutions(raw) {
  const arr = Array.isArray(raw) ? raw : raw && Array.isArray(raw.executions) ? raw.executions : [];
  return arr.filter((e) => {
    if (!e || typeof e !== 'object') return false;
    if (typeof e.id !== 'string' || !RE_ID_CORE.test(e.id)) return false;
    if (typeof e.jobId !== 'string' || !RE_ID_CORE.test(e.jobId)) return false;
    if (typeof e.runId !== 'string' || !RE_ID_CORE.test(e.runId)) return false;
    if (e.sessionId != null && (typeof e.sessionId !== 'string' || !RE_ID_CORE.test(e.sessionId))) return false;
    if (typeof e.startedAt !== 'string' || !Number.isFinite(Date.parse(e.startedAt))) return false;
    if (e.status != null && !EXECUTION_STATUSES.includes(e.status)) return false;
    return true;
  });
}
