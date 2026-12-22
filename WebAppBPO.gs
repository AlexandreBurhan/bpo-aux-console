/**
 * WFM BPO Console — backend
 *
 * Lit, dans le Sheet consolidé :
 *   DATA_SITE_WEEK   site × activité × semaine × KPI (écrit par Code.gs, réécrit à chaque run)
 *   DATA_AGENT_WEEK  tous les agents hors cible (26 dernières semaines envoyées à la page)
 *   DATA_AGENT_ACTIVE présence des agents éligibles (même fenêtre) : évaluation S+1 et effectifs Pépinière / Confirmés
 *   Plan d'Action    engagements de réunion, par site ou par agent (lecture + ajout + statut)
 *   Incidents IT     incidents techniques qui peuvent excuser une dérive (lecture + ajout + suppression)
 *   DATA_SITE_MONTH, DATA_AGENT_MONTH, Copil : copil mensuel, voir Copil.gs
 *   Import réunions  propositions extraites des notes Gemini, à valider dans la console
 * Les autres onglets (leaderboard, archives, sauvegardes) ne sont pas lus.
 *
 * Accès : le propriétaire du script + les emails de la propriété ALLOWED_USERS (séparés par des virgules).
 * Le déploiement peut donc être ouvert à « Tous les utilisateurs du domaine » : la page et chaque
 * appel serveur vérifient l'email du visiteur.
 */

var WA_CACHE_KEY = 'wfm_bpo_v5';
var INCIDENT_SHEET_NAME = 'Incidents IT';
var INCIDENT_HEADERS = ['Date', 'Semaine', 'Site', 'Type', 'Durée (min)', 'Impact', 'KPI touchés', 'Agents touchés', 'Saisi le'];
var WA_CACHE_TTL = 300;
var WA_SITE_WEEKS = 52;
var WA_AGENT_WEEKS = 26;

/* ------------------------------------------------------------------ *
 * Accès
 * ------------------------------------------------------------------ */

function accessList_() {
  var raw = PropertiesService.getScriptProperties().getProperty('ALLOWED_USERS') || '';
  var list = raw.split(/[,;\s]+/).map(function (x) { return x.trim().toLowerCase(); }).filter(Boolean);
  var owner = String(Session.getEffectiveUser().getEmail() || '').toLowerCase();
  if (owner) list.push(owner);
  return list;
}

function currentUser_() {
  return String(Session.getActiveUser().getEmail() || '').trim().toLowerCase();
}

function hasAccess_(user) {
  return !!user && accessList_().indexOf(user) !== -1;
}

/** À appeler en tête de chaque fonction appelée par la page. Journalise qui fait quoi (Exécutions). */
function requireAccess_(what) {
  var user = currentUser_();
  if (!hasAccess_(user)) throw new Error('Accès refusé à la console. Demande l\'accès à son propriétaire.');
  if (what) console.info('Console BPO · ' + user + ' · ' + what);
  return user;
}

function doGet() {
  var user = currentUser_();
  if (!hasAccess_(user)) {
    // Texte brut : pas de page HtmlService, donc pas de google.script.run pour un visiteur refusé.
    return ContentService.createTextOutput('Accès refusé à la WFM BPO Console' + (user ? ' pour ' + user : '') +
      '. Demande l\'accès au propriétaire de la console.');
  }
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('WFM BPO Console')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function getData(forceRefresh) {
  requireAccess_();
  var cache = CacheService.getScriptCache();
  if (!forceRefresh) {
    var hit = waCacheGet_(cache, WA_CACHE_KEY);
    if (hit) return JSON.parse(hit);
  }
  var payload = buildPayload_();
  try {
    waCachePut_(cache, WA_CACHE_KEY, JSON.stringify(payload), WA_CACHE_TTL);
  } catch (e) {
    console.warn('Cache non écrit : ' + e);
  }
  return payload;
}

function buildPayload_() {
  var cfg = loadConfig_();
  var ss = SpreadsheetApp.openById(cfg.consolidatedSheetId);
  var actionSheet = findActionSheet_(ss);
  var props = PropertiesService.getScriptProperties();
  return {
    site: readSiteData_(ss),
    agents: readAgentData_(ss),
    actions: actionSheet ? parseActions_(actionSheet.getDataRange().getValues(), actionSheet.getName()) : [],
    actionSheet: actionSheet ? actionSheet.getName() : null,
    incidents: readIncidents_(ss),
    proposals: readProposals_(ss),
    copil: readCopil_(ss, cfg),
    kpis: cfg.kpis.map(function (k) { return { key: k.key, target: k.target }; }),
    newHireDays: cfg.newHireDays,
    pepTolerance: cfg.pepTolerance,
    respectTarget: cfg.respectTarget,
    minAgentWeekPaidHours: cfg.minAgentWeekPaidHours,
    lastRunAt: props.getProperty('LAST_RUN_AT'),
    lastWeek: props.getProperty('LAST_WEEK'),
    source: cfg.datasetTable,
    generatedAt: new Date().toISOString()
  };
}

/* ------------------------------------------------------------------ *
 * Lecture des onglets de données
 * ------------------------------------------------------------------ */

function readTable_(ss, name) {
  var sh = ss.getSheetByName(name);
  if (!sh) {
    throw new Error('Onglet ' + name + ' introuvable : lance initialiserOnglets() puis generateWeeklyReports().');
  }
  var values = sh.getDataRange().getValues();
  var idx = {};
  (values[0] || []).forEach(function (h, i) { idx[String(h).trim()] = i; });
  return { idx: idx, rows: values.slice(1).filter(function (r) { return r[0]; }) };
}

function col_(t, name) {
  if (t.idx[name] === undefined) throw new Error('Colonne "' + name + '" absente');
  return t.idx[name];
}

function lastWeeks_(labels, n) {
  var uniq = unique_(labels).sort(function (a, b) { return weekKeyOf_(b) - weekKeyOf_(a); });
  var keep = {};
  uniq.slice(0, n).forEach(function (w) { keep[w] = true; });
  return keep;
}

function num_(v) { return v === '' || v === null || v === undefined ? null : +v; }

function ymdCell_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  return String(v || '');
}

/** Site × activité × semaine × KPI, en heures (la page recalcule les ratios et les agrégats). */
function readSiteData_(ss) {
  var t = readTable_(ss, DATA_SITE_SHEET);
  var c = {
    week: col_(t, 'Semaine'), start: col_(t, 'Début semaine'), site: col_(t, 'Site'), act: col_(t, 'Activité'),
    kpi: col_(t, 'KPI'), target: col_(t, 'Cible'), num: col_(t, 'Heures KPI'), paid: col_(t, 'Heures payées'),
    numNew: col_(t, 'Heures KPI nouveaux'), paidNew: col_(t, 'Heures payées nouveaux'), agents: col_(t, 'Agents'),
    newAgents: col_(t, 'Nouveaux'), eligible: col_(t, 'Agents éligibles'), over: col_(t, 'Agents hors cible')
  };
  var keep = lastWeeks_(t.rows.map(function (r) { return r[c.week]; }), WA_SITE_WEEKS);
  return {
    cols: ['week', 'weekStart', 'site', 'activity', 'kpi', 'target', 'num', 'paid', 'numNew', 'paidNew',
      'agents', 'newAgents', 'eligible', 'over'],
    rows: t.rows.filter(function (r) { return keep[r[c.week]]; }).map(function (r) {
      return [String(r[c.week]), ymdCell_(r[c.start]), String(r[c.site]), String(r[c.act]), String(r[c.kpi]),
        num_(r[c.target]), num_(r[c.num]), num_(r[c.paid]), num_(r[c.numNew]), num_(r[c.paidNew]),
        num_(r[c.agents]), num_(r[c.newAgents]), num_(r[c.eligible]), num_(r[c.over])];
    })
  };
}

/** Agents hors cible, encodés avec des dictionnaires pour garder la réponse légère. */
function readAgentData_(ss) {
  var t = readTable_(ss, DATA_AGENT_SHEET);
  var c = {
    week: col_(t, 'Semaine'), site: col_(t, 'Site'), act: col_(t, 'Activité'), agent: col_(t, 'Agent'),
    sen: col_(t, 'Ancienneté (j)'), kpi: col_(t, 'KPI'), result: col_(t, 'Résultat'), target: col_(t, 'Cible'),
    paid: col_(t, 'Heures payées')
  };
  var keep = lastWeeks_(t.rows.map(function (r) { return r[c.week]; }), WA_AGENT_WEEKS);
  var dict = { site: [], activity: [], agent: [], week: [], kpi: [] };
  var pos = { site: {}, activity: {}, agent: {}, week: {}, kpi: {} };
  function code(kind, v) {
    v = String(v);
    if (pos[kind][v] === undefined) { pos[kind][v] = dict[kind].length; dict[kind].push(v); }
    return pos[kind][v];
  }
  var rows = t.rows.filter(function (r) { return keep[r[c.week]]; }).map(function (r) {
    return [code('site', r[c.site]), code('activity', r[c.act]), code('agent', r[c.agent]),
      code('week', r[c.week]), code('kpi', r[c.kpi]), num_(r[c.sen]),
      Math.round(+r[c.result] * 10000) / 10000, num_(r[c.target]), num_(r[c.paid])];
  });

  // Présence des agents éligibles : null tant que initialiserHistoriqueAgents() n'a pas tourné.
  var active = null;
  if (ss.getSheetByName(DATA_ACTIVE_SHEET)) {
    var a = readTable_(ss, DATA_ACTIVE_SHEET);
    var ac = { week: col_(a, 'Semaine'), site: col_(a, 'Site'), act: col_(a, 'Activité'), agent: col_(a, 'Agent'),
      sen: col_(a, 'Ancienneté (j)'), paid: col_(a, 'Heures payées') };
    var keepA = lastWeeks_(a.rows.map(function (r) { return r[ac.week]; }), WA_AGENT_WEEKS);
    active = a.rows.filter(function (r) { return keepA[r[ac.week]]; }).map(function (r) {
      return [code('site', r[ac.site]), code('activity', r[ac.act]), code('agent', r[ac.agent]),
        code('week', r[ac.week]), num_(r[ac.sen]), num_(r[ac.paid])];
    });
  }
  return { dict: dict, rows: rows, active: active };
}

/* ------------------------------------------------------------------ *
 * Plan d'Action (notes de réunion)
 * ------------------------------------------------------------------ */

function findActionSheet_(ss) {
  var exact = ss.getSheetByName(ACTION_SHEET_NAME);
  if (exact) return exact;
  var sheets = ss.getSheets();
  for (var i = 0; i < sheets.length; i++) {
    var name = sheets[i].getName();
    if (/sauvegarde|archive|^DATA_/i.test(name)) continue;
    var values = sheets[i].getRange(1, 1, Math.min(25, sheets[i].getMaxRows()), sheets[i].getMaxColumns()).getValues();
    for (var r = 0; r < values.length; r++) if (mapActionHeader_(values[r])) return sheets[i];
  }
  return null;
}

function parseActions_(values, sheetName) {
  var headerIdx = -1, map = null;
  for (var i = 0; i < Math.min(values.length, 25); i++) {
    map = mapActionHeader_(values[i]);
    if (map) { headerIdx = i; break; }
  }
  if (headerIdx === -1) return [];

  var out = [];
  for (var j = headerIdx + 1; j < values.length; j++) {
    var row = values[j];
    var site = String(row[map.site] || '').trim();
    var week = normalizeWeek_(row[map.week]);
    if (!site && !week) continue;
    out.push({
      rowNumber: j + 1,
      sheetName: sheetName,
      site: site,
      activity: cellText_(row, map.activity),
      agent: cellText_(row, map.agent),
      kpi: normalizeKpiName_(row[map.kpi]),
      week: week,
      rta: cellText_(row, map.rta),
      bpo: cellText_(row, map.bpo),
      action: cellText_(row, map.action),
      owner: cellText_(row, map.owner),
      status: cellText_(row, map.status) || 'À faire'
    });
  }
  return out;
}

function mapActionHeader_(row) {
  var idx = {};
  for (var c = 0; c < row.length; c++) {
    var k = stripAccents_(String(row[c] || '').trim().toLowerCase());
    if (k === 'site') idx.site = c;
    else if (k.indexOf('kpi') === 0) idx.kpi = c;
    else if (k.indexOf('activite') === 0) idx.activity = c;
    else if (k === 'agent') idx.agent = c;
    else if (k === 'semaine' || k === 'week') idx.week = c;
    else if (k.indexOf('commentaire rta') === 0) idx.rta = c;
    else if (k.indexOf('commentaire bpo') === 0) idx.bpo = c;
    else if (k.indexOf('action') === 0) idx.action = c;
    else if (k.indexOf('responsable') === 0) idx.owner = c;
    else if (k.indexOf('statut') === 0) idx.status = c;
  }
  if (idx.site === undefined || idx.week === undefined) return null;
  if (idx.rta === undefined && idx.action === undefined) return null;
  return idx;
}

/** Ajoute une note de réunion. Appelée par la page. */
function addAction(entry) {
  requireAccess_('engagement ' + (entry && entry.site) + ' ' + (entry && entry.agent || ''));
  var ss = SpreadsheetApp.openById(loadConfig_().consolidatedSheetId);
  var sheet = findActionSheet_(ss);
  if (!sheet) throw new Error("Onglet Plan d'Action introuvable");

  var values = sheet.getDataRange().getValues();
  var map = null, width = 0;
  for (var r = 0; r < Math.min(values.length, 25); r++) {
    map = mapActionHeader_(values[r]);
    if (map) { width = values[r].length; break; }
  }
  if (!map) throw new Error("En-tête du plan d'action illisible");

  var row = new Array(width).fill('');
  var fields = ['site', 'activity', 'agent', 'kpi', 'week', 'rta', 'bpo', 'action', 'owner'];
  fields.forEach(function (f) { if (map[f] !== undefined) row[map[f]] = entry[f] || ''; });
  if (map.status !== undefined) row[map.status] = entry.status || 'À faire';

  sheet.appendRow(row);
  waInvalidate_();
  return { ok: true, hasBpoColumn: map.bpo !== undefined, hasActivityColumn: map.activity !== undefined,
    hasAgentColumn: map.agent !== undefined };
}

/**
 * Met à jour le statut d'une ligne. Le site et la semaine sont revérifiés avant d'écrire,
 * pour ne pas écraser une autre note si le Sheet a été trié ou modifié entre-temps.
 */
function updateActionStatus(req) {
  requireAccess_('statut ' + (req && req.site) + ' ligne ' + (req && req.rowNumber) + ' → ' + (req && req.status));
  if (!req || !req.sheetName || !req.rowNumber) throw new Error('Ligne introuvable');
  var ss = SpreadsheetApp.openById(loadConfig_().consolidatedSheetId);
  var sheet = ss.getSheetByName(req.sheetName);
  if (!sheet) throw new Error('Onglet ' + req.sheetName + ' introuvable');

  var values = sheet.getDataRange().getValues();
  var map = null;
  for (var r = 0; r < Math.min(values.length, 25); r++) {
    map = mapActionHeader_(values[r]);
    if (map) break;
  }
  if (!map) throw new Error("En-tête du plan d'action illisible");
  if (map.status === undefined) throw new Error('Colonne Statut absente du Sheet');

  var row = values[req.rowNumber - 1];
  if (!row) throw new Error('Ligne ' + req.rowNumber + ' hors du tableau');
  if (String(row[map.site] || '').trim() !== req.site || normalizeWeek_(row[map.week]) !== req.week) {
    throw new Error('La ligne a changé dans le Sheet — actualise la page');
  }

  sheet.getRange(req.rowNumber, map.status + 1).setValue(req.status);
  waInvalidate_();
  return { ok: true };
}

/* ------------------------------------------------------------------ *
 * Incidents IT
 * ------------------------------------------------------------------ */

function getOrCreateIncidentSheet_(ss) {
  var sh = ss.getSheetByName(INCIDENT_SHEET_NAME);
  if (sh) return sh;
  sh = ss.insertSheet(INCIDENT_SHEET_NAME);
  sh.getRange(1, 1, 1, INCIDENT_HEADERS.length).setValues([INCIDENT_HEADERS])
    .setFontWeight('bold').setBackground('#cfe2f3');
  sh.setFrozenRows(1);
  sh.getRange('A:A').setNumberFormat('yyyy-mm-dd');
  return sh;
}

function incidentMap_(header) {
  var idx = {};
  header.forEach(function (h, i) { idx[String(h).trim()] = i; });
  return INCIDENT_HEADERS.every(function (h) { return idx[h] !== undefined; }) ? idx : null;
}

function splitList_(v) {
  return String(v || '').split(/[,;\n]/).map(function (x) { return x.trim(); }).filter(Boolean);
}

function readIncidents_(ss) {
  var sh = ss.getSheetByName(INCIDENT_SHEET_NAME);
  if (!sh || sh.getLastRow() < 2) return [];
  var values = sh.getDataRange().getValues();
  var m = incidentMap_(values[0]);
  if (!m) return [];
  var out = [];
  for (var i = 1; i < values.length; i++) {
    var r = values[i];
    var site = String(r[m['Site']] || '').trim();
    var date = ymdCell_(r[m['Date']]);
    if (!site || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    out.push({
      rowNumber: i + 1, date: date, week: normalizeWeek_(r[m['Semaine']]) || isoWeekLabel_(date), site: site,
      type: String(r[m['Type']] || ''), duration: num_(r[m['Durée (min)']]), impact: String(r[m['Impact']] || ''),
      kpis: splitList_(r[m['KPI touchés']]).map(normalizeKpiName_), agents: splitList_(r[m['Agents touchés']])
    });
  }
  return out;
}

/** Déclare un incident. Agents vides = tout le site ; KPI vides = tous les KPI. */
function addIncident(entry) {
  requireAccess_('incident ' + (entry && entry.site) + ' ' + (entry && entry.date));
  if (!entry || !entry.site) throw new Error('Site manquant');
  var date = String(entry.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Date invalide');
  if (!String(entry.impact || '').trim()) throw new Error('Décris l\'impact');
  var cfg = loadConfig_();
  if (cfg.sites.indexOf(entry.site) === -1) throw new Error('Site inconnu : ' + entry.site);
  var keys = cfg.kpis.map(function (k) { return k.key; });
  var kpis = (entry.kpis || []).filter(function (k) { return keys.indexOf(k) !== -1; });
  var ss = SpreadsheetApp.openById(cfg.consolidatedSheetId);
  var sh = getOrCreateIncidentSheet_(ss);
  sh.appendRow([date, isoWeekLabel_(date), entry.site, String(entry.type || 'Autre'),
    Math.max(0, Math.round(+entry.duration || 0)), String(entry.impact).trim(), kpis.join(', '),
    (entry.agents || []).join(', '), new Date()]);
  waInvalidate_();
  return { ok: true };
}

/** Supprime un incident après avoir revérifié qu'il s'agit bien de la même ligne. */
function deleteIncident(req) {
  requireAccess_('suppression incident ' + (req && req.site) + ' ' + (req && req.date));
  if (!req || !req.rowNumber) throw new Error('Ligne introuvable');
  var ss = SpreadsheetApp.openById(loadConfig_().consolidatedSheetId);
  var sh = ss.getSheetByName(INCIDENT_SHEET_NAME);
  if (!sh) throw new Error('Onglet ' + INCIDENT_SHEET_NAME + ' introuvable');
  var values = sh.getDataRange().getValues();
  var m = incidentMap_(values[0]);
  var row = values[req.rowNumber - 1];
  if (!m || !row || req.rowNumber < 2 || String(row[m['Site']]).trim() !== req.site || ymdCell_(row[m['Date']]) !== req.date ||
      String(row[m['Impact']]) !== req.impact) {
    throw new Error('L\'incident a changé dans le Sheet — actualise la page');
  }
  sh.deleteRow(req.rowNumber);
  waInvalidate_();
  return { ok: true };
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

function cellText_(row, idx) {
  if (idx === undefined) return '';
  return String(row[idx] === undefined || row[idx] === null ? '' : row[idx]).trim();
}

function stripAccents_(s) {
  return s.replace(/[éèêë]/g, 'e').replace(/[àâä]/g, 'a').replace(/[ïî]/g, 'i')
    .replace(/[ôö]/g, 'o').replace(/[ùûü]/g, 'u').replace(/ç/g, 'c');
}

function normalizeKpiName_(raw) {
  var s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/^percent[\s_-]*/i, '').replace(/[_-]/g, ' ').trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : '';
}

/**
 * Libellé de semaine ISO canonique ('2026-W30'). Accepte '2026-W30', une date, ou un numéro
 * seul ('Week 30', déduit de l'année ISO en cours : semaine future = année précédente).
 */
function normalizeWeek_(raw) {
  if (raw instanceof Date) return isoWeekLabel_(ymdCell_(raw));
  var s = String(raw || '').trim();
  if (!s) return '';
  var iso = s.match(/(\d{4})\s*-?\s*[Ww](\d{1,2})\b/);
  if (iso) return iso[1] + '-W' + (iso[2].length < 2 ? '0' + iso[2] : iso[2]);
  var bare = s.match(/^(?:semaine|week|w)\s*[._-]?\s*(\d{1,2})$/i);
  if (bare) {
    var n = parseInt(bare[1], 10);
    if (n < 1 || n > 53) return '';
    var current = isoWeekLabel_(todayYmd_());
    var year = +current.slice(0, 4);
    if (n > +current.slice(6)) year -= 1;
    return year + '-W' + (n < 10 ? '0' + n : n);
  }
  return '';
}

function unique_(arr) {
  var seen = {}, out = [];
  arr.forEach(function (v) { if (v && !seen[v]) { seen[v] = true; out.push(v); } });
  return out;
}

/* Cache découpé : CacheService limite chaque valeur à 100 Ko. */
function waCachePut_(cache, key, str, ttl) {
  var size = 45000, n = Math.ceil(str.length / size), obj = {};
  for (var i = 0; i < n; i++) obj[key + '_' + i] = str.substr(i * size, size);
  obj[key + '_n'] = String(n);
  cache.putAll(obj, ttl);
}

function waCacheGet_(cache, key) {
  var n = cache.get(key + '_n');
  if (!n) return null;
  var keys = [];
  for (var i = 0; i < +n; i++) keys.push(key + '_' + i);
  var got = cache.getAll(keys);
  var parts = [];
  for (var j = 0; j < keys.length; j++) {
    if (got[keys[j]] === undefined || got[keys[j]] === null) return null;
    parts.push(got[keys[j]]);
  }
  return parts.join('');
}

function waInvalidate_() {
  CacheService.getScriptCache().remove(WA_CACHE_KEY + '_n');
}

/* ------------------------------------------------------------------ *
 * Import des notes de réunion Gemini (Google Meet)
 *
 * importerNotesReunions() (déclencheur horaire ou bouton de la console) :
 *   1. cherche dans Drive les docs « Notes by/par Gemini » récents dont le titre contient un site BPO ;
 *   2. lit l'onglet « Notes complètes » (sans la transcription) ;
 *   3. demande à Gemini, via BigQuery AI.GENERATE (aucune clé, droits de l'utilisateur), les engagements
 *      et les incidents IT, avec la liste des agents actifs du site pour rapprocher les prénoms cités ;
 *   4. écrit des propositions « À valider » dans l'onglet « Import réunions ».
 * Rien n'entre dans le Plan d'Action ou les Incidents IT sans validation dans la console.
 * ------------------------------------------------------------------ */

var IMPORT_SHEET_NAME = 'Import réunions';
var IMPORT_HEADERS = ['Importé le', 'Doc ID', 'Réunion', 'Lien', 'Date réunion', 'Site', 'Semaine revue', 'Type',
  'Agent', 'Agent cité', 'KPI', 'Action / impact', 'Responsable', 'Justification', 'Détails', 'Statut', 'Traité le'];
var IMPORT_MAX_DOCS_PER_RUN = 5;
var IMPORT_TEXT_MAX_CHARS = 40000;
var INCIDENT_TYPES = ['Téléphonie', 'VPN / Citrix', 'Outil CRM', 'Réseau', 'Poste de travail', 'Autre'];

function importConfig_(cfg) {
  var p = PropertiesService.getScriptProperties();
  return {
    lookbackDays: toInt_(p.getProperty('MEETING_LOOKBACK_DAYS'), 14),
    endpoint: p.getProperty('AI_ENDPOINT') || 'gemini-2.5-flash',
    aliases: p.getProperty('MEETING_SITE_ALIASES') ? parseJsonProp_('MEETING_SITE_ALIASES', p.getProperty('MEETING_SITE_ALIASES')) : {}
  };
}

function normTitle_(s) {
  return ' ' + stripAccents_(String(s || '').toLowerCase()).replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
}

/**
 * Sites cités dans le titre de la réunion. Alias par défaut pour « Alpha - Ville » : « alpha ville »,
 * « alpha » ; les alias de MEETING_SITE_ALIASES ({"Alpha - Ville": ["point alpha"]}) s'ajoutent.
 * Les noms de ville seuls ne suffisent pas (plusieurs prestataires dans la même ville).
 */
function matchSites_(title, cfg, icfg) {
  var t = normTitle_(title), out = [];
  cfg.sites.forEach(function (site) {
    var parts = site.split(' - ');
    var company = parts[0], city = parts[1] || '';
    var aliases = [site, company + ' ' + city, company].concat(icfg.aliases[site] || []);
    var hit = aliases.some(function (a) {
      var n = normTitle_(a);
      return n.trim().length >= 2 && t.indexOf(n) !== -1;
    });
    if (hit) out.push(site);
  });
  // Une société seule peut correspondre à plusieurs sites : pour une même société, on garde ceux dont la ville est citée.
  return out.filter(function (s) {
    var company = s.split(' - ')[0];
    var same = out.filter(function (o) { return o.split(' - ')[0] === company; });
    if (same.length < 2) return true;
    var cited = same.filter(function (o) { return t.indexOf(normTitle_(o.split(' - ')[1] || '')) !== -1; });
    return !cited.length || cited.indexOf(s) !== -1;
  });
}

function meetingDateFromTitle_(title, fallbackDate) {
  var m = String(title).match(/(\d{4})\/(\d{2})\/(\d{2})/);
  if (m) return m[1] + '-' + m[2] + '-' + m[3];
  return Utilities.formatDate(fallbackDate, Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

/** Semaine revue = dernière semaine ISO complète avant la réunion. */
function reviewedWeekOf_(meetingYmd) {
  return isoWeekLabel_(addDays_(mondayOf_(meetingYmd), -7));
}

/** Texte de l'onglet « Notes complètes » si présent, sinon de tous les onglets hors transcription. */
function readMeetingText_(docId) {
  var doc = DocumentApp.openById(docId);
  var parts = [];
  var tabs = typeof doc.getTabs === 'function' ? doc.getTabs() : [];
  var flat = [];
  (function walk(list) { list.forEach(function (t) { flat.push(t); if (t.getChildTabs) walk(t.getChildTabs()); }); })(tabs);
  var full = flat.filter(function (t) { return /compl[eè]tes|full notes|detailed/i.test(t.getTitle()); });
  var keep = full.length ? full : flat.filter(function (t) { return !/transcri/i.test(t.getTitle()); });
  keep.forEach(function (t) { parts.push(t.asDocumentTab().getBody().getText()); });
  if (!parts.length) parts.push(doc.getBody().getText());
  return parts.join('\n\n').slice(0, IMPORT_TEXT_MAX_CHARS);
}

/** Agents éligibles des 4 dernières semaines de DATA_AGENT_ACTIVE, par site. */
function recentAgentsBySite_(ss, sites) {
  var out = {};
  sites.forEach(function (s) { out[s] = {}; });
  if (!ss.getSheetByName(DATA_ACTIVE_SHEET)) return {};
  var t = readTable_(ss, DATA_ACTIVE_SHEET);
  var cw = col_(t, 'Semaine'), cs = col_(t, 'Site'), ca = col_(t, 'Agent');
  var keep = lastWeeks_(t.rows.map(function (r) { return r[cw]; }), 4);
  t.rows.forEach(function (r) {
    if (keep[r[cw]] && out[r[cs]]) out[r[cs]][String(r[ca])] = true;
  });
  var res = {};
  Object.keys(out).forEach(function (s) { res[s] = Object.keys(out[s]).sort(); });
  return res;
}

function buildExtractionPrompt_(text, sites, agentsBySite, kpis, week) {
  return [
    'Tu lis les notes Google Meet (rédigées par Gemini) d\'une réunion hebdomadaire entre un responsable WFM',
    'et un prestataire BPO (centre d\'appels) sur le respect des temps auxiliaires des agents.',
    'Semaine revue : ' + week + '. Sites possibles : ' + sites.join(' ; ') + '.',
    'Indicateurs (clé = sens) : Break = pauses ; Onhold = mise en attente ; Coaching = coaching ; Wrapupbo = wrap-up et back-office ;',
    'Training = formation. Utilise uniquement ces clés.',
    'Identifiants des agents actifs (prenom_nom) par site : ' + JSON.stringify(agentsBySite) + '.',
    '',
    'Extrais uniquement ce qui est dit explicitement :',
    '- engagements : actions promises par le BPO (ou ses team leaders) pour corriger un écart, pour un agent ou pour le site entier ;',
    '- incidents : incidents techniques ou IT cités pour justifier un écart (panne téléphonie, VPN, Citrix, CRM, réseau, poste…).',
    'Règles : n\'invente rien ; agent = identifiant exact de la liste si la personne citée y correspond sans ambiguïté, sinon "" ;',
    'agent_cite = le nom tel qu\'il apparaît dans les notes ; site = un des sites possibles ; kpi = une clé ou "" ;',
    'date d\'incident au format AAAA-MM-JJ si elle est déductible, sinon "" ; type d\'incident parmi ' + JSON.stringify(INCIDENT_TYPES) + ' ;',
    'agents d\'un incident = identifiants de la liste, liste vide si tout le site. Si rien n\'est trouvé, renvoie des listes vides.',
    '',
    'Réponds uniquement par ce JSON :',
    '{"engagements":[{"site":"","agent":"","agent_cite":"","kpi":"","action":"","responsable":"","justification":""}],',
    ' "incidents":[{"site":"","date":"","type":"","duree_min":0,"impact":"","kpis":[],"agents":[]}]}',
    '',
    'Notes de la réunion :',
    '"""',
    text,
    '"""'
  ].join('\n');
}

/** Appelle Gemini via BigQuery AI.GENERATE avec le texte en paramètre (pas d'injection dans le SQL). */
function aiGenerateJson_(prompt, cfg, icfg) {
  var request = {
    query: "SELECT AI.GENERATE(@prompt, endpoint => @endpoint, " +
      "model_params => JSON '{\"generationConfig\":{\"temperature\":0,\"responseMimeType\":\"application/json\"}}') AS r",
    useLegacySql: false,
    parameterMode: 'NAMED',
    queryParameters: [
      { name: 'prompt', parameterType: { type: 'STRING' }, parameterValue: { value: prompt } },
      { name: 'endpoint', parameterType: { type: 'STRING' }, parameterValue: { value: icfg.endpoint } }
    ],
    timeoutMs: 120000,
    location: cfg.bqLocation,
    labels: { app: 'bpo_weekly_aux', step: 'meeting_notes_ai' }
  };
  var res = BigQuery.Jobs.query(request, cfg.projectId);
  var waited = 0;
  while (!res.jobComplete) {
    if (waited > 180000) throw new Error('Gemini : délai dépassé');
    Utilities.sleep(2000); waited += 2000;
    res = BigQuery.Jobs.getQueryResults(cfg.projectId, res.jobReference.jobId, { location: res.jobReference.location });
  }
  var cell = res.rows && res.rows[0] && res.rows[0].f[0].v;
  var struct = cell && cell.f ? cell.f : null; // STRUCT<result, full_response, status>
  var result = struct ? struct[0].v : null, status = struct ? struct[2].v : '';
  if (!result) throw new Error('Gemini n\'a rien renvoyé' + (status ? ' : ' + status : ''));
  return parseAiJson_(result);
}

function parseAiJson_(s) {
  var t = String(s).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  var a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a === -1 || b === -1) throw new Error('Réponse de Gemini illisible');
  return JSON.parse(t.slice(a, b + 1));
}

function getOrCreateImportSheet_(ss) {
  var sh = ss.getSheetByName(IMPORT_SHEET_NAME);
  if (sh) return sh;
  sh = ss.insertSheet(IMPORT_SHEET_NAME);
  sh.getRange(1, 1, 1, IMPORT_HEADERS.length).setValues([IMPORT_HEADERS]).setFontWeight('bold').setBackground('#cfe2f3');
  sh.setFrozenRows(1);
  return sh;
}

/** Met en forme la réponse de Gemini en lignes de l'onglet Import réunions (valeurs hors liste écartées). */
function proposalRows_(ai, doc, sites, agentsBySite, kpiKeys, week) {
  var now = new Date(), rows = [];
  var known = {};
  sites.forEach(function (s) { (agentsBySite[s] || []).forEach(function (a) { known[a] = s; }); });
  function siteOf(v, agent) { return sites.indexOf(v) !== -1 ? v : (agent && known[agent]) || sites[0]; }
  function base(type, site) {
    return [now, doc.id, doc.title, doc.url, doc.date, site, week, type];
  }
  (ai.engagements || []).forEach(function (e) {
    var agent = known[e.agent] ? e.agent : '';
    if (!String(e.action || '').trim()) return;
    rows.push(base('Engagement', siteOf(e.site, agent)).concat([agent, String(e.agent_cite || e.agent || ''),
      kpiKeys.indexOf(e.kpi) !== -1 ? e.kpi : '', String(e.action).trim(), String(e.responsable || ''),
      String(e.justification || ''), '', 'À valider', '']));
  });
  (ai.incidents || []).forEach(function (i) {
    if (!String(i.impact || '').trim()) return;
    var det = {
      date: /^\d{4}-\d{2}-\d{2}$/.test(i.date || '') ? i.date : '',
      type: INCIDENT_TYPES.indexOf(i.type) !== -1 ? i.type : 'Autre',
      duration: Math.max(0, Math.round(+i.duree_min || 0)),
      kpis: (i.kpis || []).filter(function (k) { return kpiKeys.indexOf(k) !== -1; }),
      agents: (i.agents || []).filter(function (a) { return known[a]; })
    };
    rows.push(base('Incident', siteOf(i.site, det.agents[0])).concat(['', '', det.kpis.join(', '),
      String(i.impact).trim(), '', '', JSON.stringify(det), 'À valider', '']));
  });
  if (!rows.length) rows.push(base('Aucun élément', sites[0]).concat(['', '', '', '', '', '', '', 'Traité', now]));
  return rows;
}

/**
 * Importe les notes Gemini récentes des réunions BPO. Appelée par le déclencheur horaire
 * (installerImportReunions) et par le bouton « Importer les notes » de la console.
 */
function importerNotesReunions() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return { imported: 0, skipped: 'Un import est déjà en cours' };
  try {
    var cfg = loadConfig_(), icfg = importConfig_(cfg);
    var ss = SpreadsheetApp.openById(cfg.consolidatedSheetId);
    var sh = getOrCreateImportSheet_(ss);
    var done = {};
    if (sh.getLastRow() > 1) sh.getRange(2, 2, sh.getLastRow() - 1, 1).getValues().forEach(function (r) { if (r[0]) done[r[0]] = true; });

    var since = new Date(Date.now() - icfg.lookbackDays * 86400000);
    var q = "title contains 'Gemini' and mimeType = 'application/vnd.google-apps.document' and modifiedDate > '" +
      Utilities.formatDate(since, 'UTC', "yyyy-MM-dd'T'HH:mm:ss") + "'";
    var it = DriveApp.searchFiles(q), candidates = [];
    while (it.hasNext()) {
      var f = it.next(), title = f.getName();
      if (!/notes\s+(by|par|de)\s+gemini/i.test(title) || done[f.getId()]) continue;
      var sites = matchSites_(title.split(/\s[-–]\s\d{4}\/\d{2}\/\d{2}/)[0], cfg, icfg);
      if (!sites.length) continue;
      candidates.push({ id: f.getId(), title: title, url: f.getUrl(), created: f.getDateCreated(), sites: sites });
    }
    // Gemini publie parfois une version par langue : on garde la française, sinon la première.
    var byBase = {};
    candidates.forEach(function (c) {
      var key = c.title.replace(/\s*\((english|anglais|french|français|francais)\)\s*$/i, '');
      var fr = /\((french|français|francais)\)\s*$/i.test(c.title) || /notes par gemini/i.test(c.title);
      if (!byBase[key] || fr) byBase[key] = c;
    });
    var docs = Object.keys(byBase).map(function (k) { return byBase[k]; })
      .sort(function (a, b) { return a.created - b.created; }).slice(0, IMPORT_MAX_DOCS_PER_RUN);

    var kpiKeys = cfg.kpis.map(function (k) { return k.key; });
    var summary = { imported: 0, proposals: 0, errors: [] };
    docs.forEach(function (d) {
      try {
        d.date = meetingDateFromTitle_(d.title, d.created);
        var week = reviewedWeekOf_(d.date);
        var agents = recentAgentsBySite_(ss, d.sites);
        var text = readMeetingText_(d.id);
        var ai = aiGenerateJson_(buildExtractionPrompt_(text, d.sites, agents, kpiKeys, week), cfg, icfg);
        var rows = proposalRows_(ai, d, d.sites, agents, kpiKeys, week);
        sh.getRange(sh.getLastRow() + 1, 1, rows.length, IMPORT_HEADERS.length).setValues(rows);
        summary.imported++;
        summary.proposals += rows.filter(function (r) { return r[15] === 'À valider'; }).length;
      } catch (e) {
        summary.errors.push(d.title + ' : ' + (e && e.message ? e.message : e));
      }
    });
    if (summary.imported) waInvalidate_();
    console.log('Import réunions : ' + JSON.stringify(summary));
    return summary;
  } finally {
    lock.releaseLock();
  }
}

/** Propositions encore à valider, pour la console. */
function readProposals_(ss) {
  var sh = ss.getSheetByName(IMPORT_SHEET_NAME);
  if (!sh || sh.getLastRow() < 2) return [];
  var values = sh.getDataRange().getValues(), idx = {};
  values[0].forEach(function (h, i) { idx[String(h).trim()] = i; });
  var out = [];
  for (var i = 1; i < values.length; i++) {
    var r = values[i];
    if (String(r[idx['Statut']]) !== 'À valider') continue;
    var det = {};
    try { det = r[idx['Détails']] ? JSON.parse(r[idx['Détails']]) : {}; } catch (e) { det = {}; }
    out.push({
      rowNumber: i + 1, docId: String(r[idx['Doc ID']]), meeting: String(r[idx['Réunion']]), url: String(r[idx['Lien']]),
      date: ymdCell_(r[idx['Date réunion']]), site: String(r[idx['Site']]), week: normalizeWeek_(r[idx['Semaine revue']]),
      type: String(r[idx['Type']]), agent: String(r[idx['Agent']]), agentCited: String(r[idx['Agent cité']]),
      kpi: String(r[idx['KPI']]), action: String(r[idx['Action / impact']]), owner: String(r[idx['Responsable']]),
      justification: String(r[idx['Justification']]), details: det
    });
  }
  return out;
}

function lockedProposalRow_(req) {
  if (!req || !req.rowNumber || !req.docId) throw new Error('Proposition introuvable');
  var ss = SpreadsheetApp.openById(loadConfig_().consolidatedSheetId);
  var sh = ss.getSheetByName(IMPORT_SHEET_NAME);
  if (!sh) throw new Error('Onglet ' + IMPORT_SHEET_NAME + ' introuvable');
  var row = sh.getRange(req.rowNumber, 1, 1, IMPORT_HEADERS.length).getValues()[0];
  if (String(row[1]) !== req.docId || String(row[15]) !== 'À valider') {
    throw new Error('La proposition a déjà été traitée ou a changé — actualise la page');
  }
  return { sh: sh, row: row };
}

/** Valide une proposition (éventuellement corrigée dans la console) et l'écrit dans le Plan d'Action ou les Incidents IT. */
function validerProposition(req) {
  requireAccess_('validation proposition ligne ' + (req && req.rowNumber));
  var p = lockedProposalRow_(req), e = req.edits || {}, row = p.row;
  var source = 'Notes Gemini du ' + ymdCell_(row[4]) + ' : ' + row[3];
  if (row[7] === 'Engagement') {
    if (!String(e.action || '').trim()) throw new Error('L\'engagement est vide');
    addAction({ site: e.site || row[5], activity: '', agent: e.agent || '', kpi: e.kpi || '', week: e.week || normalizeWeek_(row[6]),
      rta: source, bpo: e.justification || '', action: String(e.action).trim(), owner: e.owner || '', status: 'À faire' });
  } else if (row[7] === 'Incident') {
    addIncident({ site: e.site || row[5], date: e.date, duration: e.duration, type: e.type, impact: e.impact,
      kpis: e.kpis || [], agents: e.agents || [] });
  } else {
    throw new Error('Rien à valider sur cette ligne');
  }
  p.sh.getRange(req.rowNumber, 16, 1, 2).setValues([['Validé', new Date()]]);
  waInvalidate_();
  return { ok: true };
}

function rejeterProposition(req) {
  requireAccess_('rejet proposition ligne ' + (req && req.rowNumber));
  var p = lockedProposalRow_(req);
  p.sh.getRange(req.rowNumber, 16, 1, 2).setValues([['Rejeté', new Date()]]);
  waInvalidate_();
  return { ok: true };
}

/** Bouton « Importer les notes » de la console (le déclencheur appelle importerNotesReunions directement). */
function lancerImportReunions() {
  requireAccess_('import notes Gemini');
  return importerNotesReunions();
}

/** Déclencheur : importe les notes Gemini toutes les heures. */
function installerImportReunions() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'importerNotesReunions') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('importerNotesReunions').timeBased().everyHours(1).create();
  Logger.log('Déclencheur créé : importerNotesReunions toutes les heures.');
}
