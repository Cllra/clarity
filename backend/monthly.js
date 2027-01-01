// Monatliches Recap: Level, MVP und XP-Ranglisten eines Kalendermonats.
//
// Ein Snapshot mit Datum X haelt den Stand am Ende von Tag X fest (der Scrape
// laeuft in der Nacht danach). Der Monat reicht deshalb vom letzten Snapshot
// VOR dem Monatsersten bis zum letzten Snapshot im Monat.
//
// Gezaehlt wird je Mitglied vom ersten bis zum letzten oeffentlichen Wert in
// diesem Zeitraum. life_fame = 0 heisst: Profil an dem Tag privat, der Tag
// faellt raus. Wer nur einen oeffentlichen Tag hat, wird nicht gezaehlt.
const express = require('express');
const XP = require('./lifeskill_xp.json');

const RANK_OFFSETS = {
  beginner: 0, apprentice: 10, skilled: 20, professional: 30,
  artisan: 40, master: 50, guru: 80,
};
// Spalte in snapshots -> Spalte in der XP-Tabelle
const SKILLS = {
  cooking: 'cooking', processing: 'processing', gathering: 'gathering',
  hunting: 'hunting', alchemy: 'alchemy', farming: 'farming',
  training: 'training', fishing: 'fishing', sailing: 'sailing',
  barter: 'barter', trading: 'trade',
};
const SKILL_KEYS = Object.keys(SKILLS);
// Eigene Liga fuer die Spitze: dort kostet jedes Level ein Vielfaches.
const HIGH_FAME = 3800;

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];
const LEVEL_INDEX = new Map(XP.levels.map((l, i) => [l, i]));
const xpTotal = (spec, skill) => {
  const i = LEVEL_INDEX.get(spec);
  return i == null ? null : XP.xpTotal[SKILLS[skill]]?.[i] ?? null;
};
const specToNumber = (spec) => {
  const p = String(spec).toLowerCase().trim().split(/\s+/);
  return (RANK_OFFSETS[p[0]] ?? 0) + (parseInt(p[1], 10) || 0);
};
const prevMonth = (month) => {
  const [y, m] = month.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
};

function listMonths(db) {
  const first = db.prepare('SELECT MIN(date) AS d FROM snapshots').get()?.d;
  return db.prepare('SELECT DISTINCT substr(date, 1, 7) AS m FROM snapshots ORDER BY m').all()
    .map((r) => r.m)
    // Der allererste Monat hat keinen Stand davor und oft nur wenige Tage.
    .filter((m) => !first || m !== first.substring(0, 7) || first.endsWith('-01'));
}

// Ein Monat ist abgeschlossen, sobald der Snapshot seines letzten Tages da ist.
const lastDay = (month) => {
  const [y, m] = month.split('-').map(Number);
  return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
};
const isComplete = (db, month) => !!db.prepare('SELECT 1 FROM snapshots WHERE date >= ? LIMIT 1').get(lastDay(month));

// Der juengste abgeschlossene Monat; gibt es keinen, der laufende.
function latestMonth(db) {
  const months = listMonths(db);
  const done = months.filter((m) => isComplete(db, m));
  return done.length ? done[done.length - 1] : months[months.length - 1] || null;
}

function computeMonthly(db, month, { shallow = false } = {}) {
  const start = `${month}-01`;
  const to = db.prepare('SELECT MAX(date) AS d FROM snapshots WHERE date LIKE ?').get(`${month}-%`)?.d;
  if (!to) return null;
  const from = db.prepare('SELECT MAX(date) AS d FROM snapshots WHERE date < ?').get(start)?.d
    || db.prepare('SELECT MIN(date) AS d FROM snapshots WHERE date >= ?').get(start).d;

  const rows = db.prepare(
    'SELECT * FROM snapshots WHERE date >= ? AND date <= ? ORDER BY date'
  ).all(from, to);

  const roster = new Set(rows.filter((r) => r.date === to).map((r) => r.family_name));
  const first = new Map(); const last = new Map();
  for (const r of rows) {
    if (!roster.has(r.family_name) || !(r.life_fame > 0)) continue;
    if (!first.has(r.family_name)) first.set(r.family_name, r);
    last.set(r.family_name, r);
  }

  const players = [];
  for (const [name, a] of first) {
    const b = last.get(name);
    if (a.date === b.date) continue;
    const p = {
      name, from: a.date, to: b.date, partial: a.date !== from || b.date !== to,
      fameFrom: a.life_fame, fameTo: b.life_fame, fame: b.life_fame - a.life_fame,
      levels: 0, xp: 0, skills: {}, newGurus: 0,
    };
    for (const skill of SKILL_KEYS) {
      const sa = (a[`spec_${skill}`] || '').trim();
      const sb = (b[`spec_${skill}`] || '').trim();
      // Leerer Wert = Stand unbekannt. Mitzaehlen waere frei erfunden.
      if (!sa || !sb) continue;
      const levels = specToNumber(sb) - specToNumber(sa);
      if (levels <= 0) continue;
      const ta = xpTotal(sa, skill); const tb = xpTotal(sb, skill);
      const xp = ta == null || tb == null ? 0 : Math.max(0, tb - ta);
      p.skills[skill] = { levels, xp, from: sa, to: sb };
      p.levels += levels;
      // Trading kostet rund eine Billion XP je Level und wuerde jede
      // XP-Summe allein entscheiden. In Summen bleibt es deshalb draussen.
      if (skill !== 'trading') p.xp += xp;
      if (!/^guru/i.test(sa) && /^guru/i.test(sb)) p.newGurus += 1;
    }
    const best = Object.entries(p.skills).sort((x, y) => y[1].levels - x[1].levels || y[1].xp - x[1].xp)[0];
    p.best = best ? { skill: best[0], ...best[1] } : null;
    players.push(p);
  }

  const byLevels = (x, y) => y.levels - x.levels || y.xp - x.xp || y.fame - x.fame || x.name.localeCompare(y.name);
  const mvpRow = (p) => ({
    name: p.name, levels: p.levels, xp: p.xp, fameFrom: p.fameFrom, fameTo: p.fameTo,
    best: p.best, skillCount: Object.keys(p.skills).length,
  });
  const active = players.filter((p) => p.levels > 0).sort(byLevels);
  const high = players.filter((p) => p.fameFrom > HIGH_FAME);
  const mvp = active.slice(0, 5).map(mvpRow);
  const mvpHigh = active.filter((p) => p.fameFrom > HIGH_FAME).slice(0, 5).map(mvpRow);

  if (shallow) return { month, mvp: mvp[0] || null, mvpHigh: mvpHigh[0] || null };

  const skills = {};
  for (const skill of SKILL_KEYS) {
    const list = players.filter((p) => p.skills[skill])
      .map((p) => ({ name: p.name, ...p.skills[skill] }))
      .sort((x, y) => (skill === 'trading' ? y.levels - x.levels : 0) || y.xp - x.xp || y.levels - x.levels || x.name.localeCompare(y.name));
    skills[skill] = {
      players: list.length,
      levels: list.reduce((s, x) => s + x.levels, 0),
      xp: list.reduce((s, x) => s + x.xp, 0),
      top: list.slice(0, 5),
    };
  }

  const months = listMonths(db);
  const before = prevMonth(month);
  const prev = months.includes(before) ? computeMonthly(db, before, { shallow: true }) : null;
  const [y, m] = month.split('-');

  return {
    month,
    label: `${MONTHS[parseInt(m, 10) - 1]} ${y}`,
    monthName: MONTHS[parseInt(m, 10) - 1],
    nextMonthName: MONTHS[parseInt(m, 10) % 12],
    from, to,
    complete: isComplete(db, month),
    highFame: HIGH_FAME,
    guild: {
      roster: roster.size,
      counted: players.length,
      notCounted: roster.size - players.length,
      levels: players.reduce((s, p) => s + p.levels, 0),
      xp: players.reduce((s, p) => s + p.xp, 0),
      fame: players.reduce((s, p) => s + p.fame, 0),
      withLevel: active.length,
      newGurus: players.reduce((s, p) => s + p.newGurus, 0),
      highLeague: high.length,
    },
    mvp, mvpHigh,
    prev: prev && { label: MONTHS[parseInt(before.split('-')[1], 10) - 1], month: before, mvp: prev.mvp, mvpHigh: prev.mvpHigh },
    skills,
    credits: active.map((p) => p.name).sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' })),
    months,
  };
}

function monthlyRouter(db) {
  const router = express.Router();
  router.get('/:month', (req, res) => {
    const month = req.params.month === 'latest' ? latestMonth(db) : req.params.month;
    if (!month || !/^\d{4}-\d{2}$/.test(month)) return res.status(404).json({ error: 'No such month' });
    const data = computeMonthly(db, month);
    if (!data) return res.status(404).json({ error: 'No data for this month' });
    res.json(data);
  });
  return router;
}

module.exports = monthlyRouter;
module.exports.computeMonthly = computeMonthly;
module.exports.latestMonth = latestMonth;
