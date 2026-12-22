/**
 * WFM BPO Console — copil mensuel
 *
 * Le copil se tient à partir de la 3e semaine du mois et revoit le mois calendaire précédent (M-1).
 * Les semaines ISO chevauchent les mois : les chiffres mensuels sont donc recalculés jour par jour
 * depuis BigQuery, jamais additionnés à partir des semaines.
 *
 * Onglets du Sheet consolidé :
 *   DATA_SITE_MONTH   site × activité × mois × KPI, 13 derniers mois complets (réécrit à chaque run)
 *   DATA_AGENT_MONTH  agent × activité × mois, 6 derniers mois complets (réécrit à chaque run)
 *   Copil             constats et engagements pris en copil (ajout depuis la console)
 *
 *   rafraichirCopil()  recalcule les deux onglets mensuels. Lancé aussi après chaque run hebdo.
 */

var COPIL_SITE_SHEET = 'DATA_SITE_MONTH';
var COPIL_AGENT_SHEET = 'DATA_AGENT_MONTH';
var COPIL_NOTES_SHEET = 'Copil';
var COPIL_SITE_MONTHS = 13;
var COPIL_AGENT_MONTHS = 6;
var COPIL_MIN_AGENT_HOURS = 16; // en dessous, un agent n'est pas classé hors cible sur le mois (4 h × 4 semaines)
var COPIL_SITE_HEADERS = ['Mois', 'Site', 'Activité', 'KPI', 'Cible', 'Résultat', 'Heures KPI', 'Heures payées',
  'Heures KPI nouveaux', 'Heures payées nouveaux'];
var COPIL_NOTES_HEADERS = ['Mois', 'Site', 'Activité', 'KPI', 'Constat', 'Engagement', 'Responsable', 'Échéance',
  'Saisi le', 'Saisi par'];

function copilAgentHeaders_(cfg) {
  return ['Mois', 'Site', 'Activité', 'Agent', 'Ancienneté (j)', 'Heures payées']
    .concat(cfg.kpis.map(function (k) { return 'Heures ' + k.key; }));
}

/** '2026-12-22' → { month: '2026-11', start: '2026-11-01', end: '2026-11-30' } */
function lastCompleteMonth_(todayYmd) {
  var first = String(todayYmd).slice(0, 8) + '01';
  var end = addDays_(first, -1);
  return { month: end.slice(0, 7), start: end.slice(0, 8) + '01', end: end };
}

/** Sheets convertit « 2026-11 » en date : on accepte les deux formes. */
function monthCell_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM');
  var m = String(v || '').match(/^(\d{4}-\d{2})/);
  return m ? m[1] : '';
}

/** Une ligne par agent × site × activité × mois calendaire. Ancienneté = premier jour travaillé du mois. */
function buildMonthSql_(cfg, startYmd, endYmd) {
  var sums = cfg.kpis.map(function (k, i) { return 'SUM(k' + i + ') AS k' + i; }).join(', ');
  return 'WITH ' + baseCte_(cfg, startYmd, endYmd) + '\n' +
    "SELECT FORMAT_DATE('%Y-%m', work_date) AS month, site, activity, agent,\n" +
    '  MIN(IF(paid > 0, tenure_days, NULL)) AS sen, SUM(paid) AS paid, ' + sums + '\n' +
    'FROM base\n' +
    'GROUP BY month, site, activity, agent\n' +
    'HAVING paid > 0\n' + // paid = l'alias, donc la somme
    'ORDER BY month, site, activity, agent';
}

/** Agrège les lignes agent en site × activité × mois et écarte les segments trop petits. */
function copilTables_(rows, cfg) {
  var segs = {}, order = [];
  rows.forEach(function (r) {
    var key = [r.month, r.site, r.activity].join('|');
    var s = segs[key];
    if (!s) {
      s = segs[key] = { month: r.month, site: r.site, activity: r.activity, paid: 0, paidNew: 0,
        num: cfg.kpis.map(function () { return 0; }), numNew: cfg.kpis.map(function () { return 0; }) };
      order.push(key);
    }
    var isNew = r.sen !== null && r.sen !== '' && +r.sen < cfg.newHireDays;
    s.paid += +r.paid;
    if (isNew) s.paidNew += +r.paid;
    cfg.kpis.forEach(function (k, i) {
      s.num[i] += +r['k' + i];
      if (isNew) s.numNew[i] += +r['k' + i];
    });
  });
  var keep = {}, siteRows = [], months = {};
  order.forEach(function (key) {
    var s = segs[key];
    if (s.paid < cfg.minSegmentWeekPaidHours * 3600) return;
    keep[key] = true;
    months[s.month] = true;
    cfg.kpis.forEach(function (k, i) {
      siteRows.push([s.month, s.site, s.activity, k.key, k.target, ratio_(s.num[i], s.paid), round2_(s.num[i] / 3600),
        round2_(s.paid / 3600), round2_(s.numNew[i] / 3600), round2_(s.paidNew / 3600)]);
    });
  });
  var recent = {};
  Object.keys(months).sort().reverse().slice(0, COPIL_AGENT_MONTHS).forEach(function (m) { recent[m] = true; });
  var agentRows = rows.filter(function (r) {
    return recent[r.month] && keep[[r.month, r.site, r.activity].join('|')];
  }).map(function (r) {
    return [r.month, r.site, r.activity, r.agent, r.sen === null || r.sen === '' ? '' : +r.sen, round2_(+r.paid / 3600)]
      .concat(cfg.kpis.map(function (k, i) { return round2_(+r['k' + i] / 3600); }));
  });
  return { site: siteRows, agent: agentRows };
}

function writeMonthTable_(ss, name, headers, rows) {
  var sh = getOrCreateSheet_(ss, name);
  ensureSize_(sh, rows.length + 1, headers.length);
  sh.getRange(1, 1, sh.getMaxRows(), 1).setNumberFormat('@'); // le mois reste du texte
  writeTable_(sh, headers, rows);
}

/** Recalcule les 13 derniers mois complets. Sans donnée pour M-1, rien n'est écrit. */
function rafraichirCopil() {
  var cfg = loadConfig_();
  var last = lastCompleteMonth_(todayYmd_());
  var start = addMonths_(last.start, -(COPIL_SITE_MONTHS - 1));
  var rows = runBQ_(buildMonthSql_(cfg, start, last.end), cfg, 'copil_mois');
  if (!rows.some(function (r) { return r.month === last.month; })) {
    throw new Error('Aucune donnée pour ' + last.month + ' dans ' + cfg.datasetTable + '. Rien n\'a été écrit.');
  }
  var t = copilTables_(rows, cfg);
  var ss = SpreadsheetApp.openById(cfg.consolidatedSheetId);
  writeMonthTable_(ss, COPIL_SITE_SHEET, COPIL_SITE_HEADERS, t.site);
  writeMonthTable_(ss, COPIL_AGENT_SHEET, copilAgentHeaders_(cfg), t.agent);
  waInvalidate_();
  console.log('Copil ' + last.month + ' : ' + t.site.length + ' lignes site, ' + t.agent.length + ' lignes agent');
  return { month: last.month, site: t.site.length, agent: t.agent.length };
}

/** Appelé après le run hebdo : une erreur ici prévient par email sans faire échouer le hebdo. */
function rafraichirCopilApresHebdo_() {
  try {
    rafraichirCopil();
  } catch (e) {
    console.error('Copil : ' + e);
    notify_(loadConfig_(), '⚠️ BPO aux : données du copil non rafraîchies',
      'Le rapport hebdo est à jour, mais les onglets mensuels ne l\'ont pas été.\n\nErreur : ' + (e && e.message ? e.message : e));
  }
}

/* ------------------------------------------------------------------ *
 * Lecture pour la console
 * ------------------------------------------------------------------ */

/** null tant que rafraichirCopil() n'a jamais tourné. */
function readCopil_(ss, cfg) {
  if (!ss.getSheetByName(COPIL_SITE_SHEET) || !ss.getSheetByName(COPIL_AGENT_SHEET)) return null;
  var t = readTable_(ss, COPIL_SITE_SHEET);
  var c = COPIL_SITE_HEADERS.map(function (h) { return col_(t, h); });
  var site = t.rows.map(function (r) {
    return [monthCell_(r[c[0]]), String(r[c[1]]), String(r[c[2]]), String(r[c[3]]), num_(r[c[4]]), num_(r[c[6]]),
      num_(r[c[7]]), num_(r[c[8]]), num_(r[c[9]])];
  });

  var a = readTable_(ss, COPIL_AGENT_SHEET);
  var ac = copilAgentHeaders_(cfg).map(function (h) { return col_(a, h); });
  var dict = { month: [], site: [], activity: [], agent: [] }, pos = { month: {}, site: {}, activity: {}, agent: {} };
  function code(kind, v) {
    if (pos[kind][v] === undefined) { pos[kind][v] = dict[kind].length; dict[kind].push(v); }
    return pos[kind][v];
  }
  var agents = a.rows.map(function (r) {
    return [code('month', monthCell_(r[ac[0]])), code('site', String(r[ac[1]])), code('activity', String(r[ac[2]])),
      code('agent', String(r[ac[3]])), num_(r[ac[4]]), num_(r[ac[5]])]
      .concat(cfg.kpis.map(function (k, i) { return num_(r[ac[6 + i]]); }));
  });
  return { site: site, dict: dict, agents: agents, minAgentHours: COPIL_MIN_AGENT_HOURS, notes: readCopilNotes_(ss) };
}

function readCopilNotes_(ss) {
  var sh = ss.getSheetByName(COPIL_NOTES_SHEET);
  if (!sh || sh.getLastRow() < 2) return [];
  var t = readTable_(ss, COPIL_NOTES_SHEET);
  var c = COPIL_NOTES_HEADERS.map(function (h) { return col_(t, h); });
  return t.rows.map(function (r) {
    return { month: monthCell_(r[c[0]]), site: String(r[c[1]]).trim(), activity: String(r[c[2]] || '').trim(),
      kpi: String(r[c[3]] || '').trim(), rta: String(r[c[4]] || ''), action: String(r[c[5]] || ''),
      owner: String(r[c[6]] || ''), due: ymdCell_(r[c[7]]) };
  }).filter(function (n) { return n.month && n.site; });
}

/* ------------------------------------------------------------------ *
 * Écriture depuis la console
 * ------------------------------------------------------------------ */

/** Un texte qui commence par = + - @ serait lu comme une formule par Sheets. */
function plainText_(v) {
  var s = String(v || '').trim();
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function addCopilNote(entry) {
  var user = requireAccess_('copil ' + (entry && entry.site) + ' ' + (entry && entry.month));
  if (!entry || !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(entry.month || ''))) throw new Error('Mois invalide');
  var cfg = loadConfig_();
  if (cfg.sites.indexOf(entry.site) === -1) throw new Error('Site inconnu : ' + entry.site);
  if (entry.kpi && !cfg.kpis.some(function (k) { return k.key === entry.kpi; })) throw new Error('Indicateur inconnu');
  if (entry.due && !/^\d{4}-\d{2}-\d{2}$/.test(String(entry.due))) throw new Error('Échéance invalide');
  if (!String(entry.rta || '').trim() && !String(entry.action || '').trim()) {
    throw new Error('Remplis le constat ou l\'engagement');
  }
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var ss = SpreadsheetApp.openById(cfg.consolidatedSheetId);
    var sh = ss.getSheetByName(COPIL_NOTES_SHEET);
    if (!sh) {
      sh = ss.insertSheet(COPIL_NOTES_SHEET);
      writeTable_(sh, COPIL_NOTES_HEADERS, []);
    }
    var row = sh.getLastRow() + 1;
    ensureSize_(sh, row, COPIL_NOTES_HEADERS.length);
    sh.getRange(row, 1).setNumberFormat('@');
    sh.getRange(row, 1, 1, COPIL_NOTES_HEADERS.length).setValues([[entry.month, entry.site, plainText_(entry.activity),
      entry.kpi || '', plainText_(entry.rta), plainText_(entry.action), plainText_(entry.owner), entry.due || '',
      new Date(), user]]);
  } finally {
    lock.releaseLock();
  }
  waInvalidate_();
  return { ok: true };
}
