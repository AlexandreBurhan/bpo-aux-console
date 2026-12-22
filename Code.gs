/**
 * BPO WEEKLY AUX — générateur hebdomadaire
 *
 * Source : table BigQuery agent × jour (schéma attendu dans README.md), filtres configurables
 *   type = 'agent', pays, rôle et agents exclus configurables,
 *   découpage par activité (activity_name), activités exclues au choix.
 * KPI = SUM(sec_x) / SUM(sec_paid), par site × activité × semaine ISO (lundi → dimanche).
 *
 * Fonctions à lancer depuis l'éditeur :
 *   generateWeeklyReports()        lancée par le déclencheur du lundi (semaine ISO précédente)
 *   rattraperSemainesManquantes()  génère les semaines manquées depuis le dernier run (4 max)
 *   installerDeclencheurHebdo()    (re)crée le déclencheur du lundi
 *   installerFiltreLeaderboard()   active le filtre par site de l'onglet leaderboard
 *   testerConfiguration()          vérifie la config, BigQuery et Drive sans rien écrire
 * Première installation : voir Setup.gs.
 */

var DEFAULT_CONFIG = {
  FOLDER_ID: 'ID_DU_DOSSIER_DRIVE',
  CONSOLIDATED_SHEET_ID: 'ID_DU_SHEET_CONSOLIDE',
  PROJECT_ID: 'mon-projet-gcp',
  DATASET_TABLE: 'mon-projet-gcp.mon_dataset.ma_table_agent_jour',
  BQ_LOCATION: 'EU',               // région du dataset, déclarée explicitement sur chaque job
  MAX_BYTES_BILLED_GB: 50,         // plafond par requête : au-delà, BigQuery refuse et le run s'arrête

  HISTORY_WEEKS: 104,              // semaines dans DATA_SITE_WEEK et le leaderboard
  AGENT_KEEP_WEEKS: 52,            // semaines conservées dans DATA_AGENT_WEEK
  AGENT_BACKFILL_WEEKS: 26,        // semaines chargées par initialiserHistoriqueAgents()
  LEADERBOARD_VISIBLE_WEEKS: 20,   // colonnes de semaines visibles, les plus anciennes sont masquées

  PEPINIERE_DAYS: 50,              // ancienneté (jours, en début de semaine) en dessous de laquelle un agent est en Pépinière
  PEPINIERE_TOLERANCE: 1.5,        // Pépinière hors tolérance au-delà de cible × 1,5 ; un Confirmé dès la cible
  RESPECT_TARGET: 0.9,             // objectif de la carte « Respect des cibles » (part des contrôles agent × KPI dans le seuil)
  MIN_AGENT_WEEK_PAID_HOURS: 4,    // en dessous, un agent n'est pas classé hors cible sur la semaine
  MIN_AGENT_DAY_PAID_HOURS: 2,     // idem pour le comptage des dépassements journaliers
  MIN_SEGMENT_WEEK_PAID_HOURS: 20, // en dessous, un site × activité × semaine est ignoré (pas de 100 %)

  // Filtres (liste vide = pas de filtre)
  COUNTRIES: [],
  AGENT_CATEGORIES: [],
  EXCLUDED_AGENTS: [],
  EXCLUDED_ACTIVITIES: ['Non renseignée'], // 'Non renseignée' = activité vide

  NOTIFICATION_EMAIL: '',          // vide = email du compte qui exécute le script

  SITES: [ // format « Société - Ville »
    { name: 'Prestataire A - Ville 1', enabled: true },
    { name: 'Prestataire B - Ville 1', enabled: true },
    { name: 'Prestataire B - Ville 2', enabled: true }
  ],

  KPIS: [
    { field: 'sec_break', key: 'Break', target: 0.10 },
    { field: 'sec_hold', key: 'Onhold', target: 0.03 },
    { field: 'sec_coaching', key: 'Coaching', target: 0.05 },
    { field: 'sec_wrapup', key: 'Wrapupbo', target: 0.08 },
    { field: 'sec_training', key: 'Training', target: 0.04 }
  ]
};

var NO_ACTIVITY = 'Non renseignée';
var DATA_SITE_SHEET = 'DATA_SITE_WEEK';
var DATA_AGENT_SHEET = 'DATA_AGENT_WEEK';
var LEADERBOARD_SHEET = 'Weekly KPI Leaderboard';
var ALL_SITES_LABEL = 'TOUS LES SITES';

var DATA_SITE_HEADERS = [
  'Semaine', 'Début semaine', 'Site', 'Activité', 'KPI', 'Cible',
  'Résultat', 'Résultat anciens', 'Résultat nouveaux',
  'Heures KPI', 'Heures payées', 'Heures KPI nouveaux', 'Heures payées nouveaux',
  'Agents', 'Nouveaux', 'Agents éligibles', 'Agents hors cible'
];
var DATA_AGENT_HEADERS = [
  'Semaine', 'Site', 'Activité', 'Agent', 'Ancienneté (j)', 'KPI', 'Résultat', 'Cible', 'Heures payées'
];
var DATA_ACTIVE_SHEET = 'DATA_AGENT_ACTIVE';
var DATA_ACTIVE_HEADERS = ['Semaine', 'Site', 'Activité', 'Agent', 'Ancienneté (j)', 'Heures payées'];

// ==========================================================================
// CONFIGURATION
// ==========================================================================

/**
 * Lit la config : Script Properties si présentes, sinon DEFAULT_CONFIG.
 * Une Script Property JSON invalide fait échouer le run au lieu d'être ignorée.
 */
function loadConfig_() {
  var p = PropertiesService.getScriptProperties().getProperties();
  var d = DEFAULT_CONFIG;
  var sitesDef = p.SITES_CONFIG ? parseJsonProp_('SITES_CONFIG', p.SITES_CONFIG) : d.SITES;
  var kpisDef = p.KPIS_CONFIG ? parseJsonProp_('KPIS_CONFIG', p.KPIS_CONFIG) : d.KPIS;

  var cfg = {
    folderId: p.FOLDER_ID || d.FOLDER_ID,
    consolidatedSheetId: p.CONSOLIDATED_SHEET_ID || d.CONSOLIDATED_SHEET_ID,
    projectId: p.PROJECT_ID || d.PROJECT_ID,
    datasetTable: (p.DATASET_TABLE || d.DATASET_TABLE).replace(/`/g, ''),
    bqLocation: p.BQ_LOCATION || d.BQ_LOCATION,
    maxBytesBilledGb: toNum_(p.MAX_BYTES_BILLED_GB, d.MAX_BYTES_BILLED_GB),
    notificationEmail: p.NOTIFICATION_EMAIL || d.NOTIFICATION_EMAIL,
    notifyOnSuccess: p.NOTIFY_ON_SUCCESS === 'true',
    historyWeeks: toInt_(p.HISTORY_WEEKS, d.HISTORY_WEEKS),
    agentKeepWeeks: toInt_(p.AGENT_KEEP_WEEKS, d.AGENT_KEEP_WEEKS),
    agentBackfillWeeks: toInt_(p.AGENT_BACKFILL_WEEKS, d.AGENT_BACKFILL_WEEKS),
    leaderboardVisibleWeeks: toInt_(p.LEADERBOARD_VISIBLE_WEEKS, d.LEADERBOARD_VISIBLE_WEEKS),
    // newHireDays = seuil Pépinière (strictement inférieur). L'ancienne propriété NEW_HIRE_DAYS (30 j) est ignorée.
    newHireDays: toInt_(p.PEPINIERE_DAYS, d.PEPINIERE_DAYS),
    pepTolerance: toNum_(p.PEPINIERE_TOLERANCE, d.PEPINIERE_TOLERANCE),
    respectTarget: toNum_(p.RESPECT_TARGET, d.RESPECT_TARGET),
    minAgentWeekPaidHours: toNum_(p.MIN_AGENT_WEEK_PAID_HOURS, d.MIN_AGENT_WEEK_PAID_HOURS),
    minAgentDayPaidHours: toNum_(p.MIN_AGENT_DAY_PAID_HOURS, d.MIN_AGENT_DAY_PAID_HOURS),
    minSegmentWeekPaidHours: toNum_(p.MIN_SEGMENT_WEEK_PAID_HOURS, d.MIN_SEGMENT_WEEK_PAID_HOURS),
    countries: p.COUNTRIES ? parseJsonProp_('COUNTRIES', p.COUNTRIES) : d.COUNTRIES,
    agentCategories: p.AGENT_CATEGORIES ? parseJsonProp_('AGENT_CATEGORIES', p.AGENT_CATEGORIES) : d.AGENT_CATEGORIES,
    excludedAgents: p.EXCLUDED_AGENTS ? parseJsonProp_('EXCLUDED_AGENTS', p.EXCLUDED_AGENTS) : d.EXCLUDED_AGENTS,
    excludedActivities: p.EXCLUDED_ACTIVITIES ? parseJsonProp_('EXCLUDED_ACTIVITIES', p.EXCLUDED_ACTIVITIES) : d.EXCLUDED_ACTIVITIES,
    sites: sitesDef.filter(function (s) { return s && s.enabled !== false; })
      .map(function (s) { return String(s.name || s); }),
    kpis: kpisDef.map(normalizeKpiDef_)
  };
  validateConfig_(cfg);
  return cfg;
}

/** Accepte { field, key, target } ou { name: 'percent_break', target: '10%' }. */
function normalizeKpiDef_(k) {
  var key = k.key;
  if (!key) {
    var raw = String(k.name || k.field || '').replace(/^percent[_\s-]*/i, '').replace(/^(dur|sec)[_\s-]*/i, '');
    raw = raw.replace(/[_-]/g, ' ').trim();
    key = raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase().replace(/\s+/g, '');
  }
  var t = k.target;
  if (typeof t === 'string') {
    var n = parseFloat(t.replace('%', '').replace(',', '.'));
    t = t.indexOf('%') !== -1 || n > 1 ? n / 100 : n;
  } else if (t > 1) {
    t = t / 100;
  }
  return { field: k.field, key: key, target: t };
}

function validateConfig_(cfg) {
  if (!/^[\w-]+\.[\w-]+\.[\w$-]+$/.test(cfg.datasetTable)) {
    throw new Error('DATASET_TABLE invalide : ' + cfg.datasetTable);
  }
  if (!cfg.sites.length) throw new Error('Aucun site actif dans la config');
  cfg.kpis.forEach(function (k) {
    if (!/^[a-z0-9_]+$/i.test(k.field)) throw new Error('Champ KPI invalide : ' + k.field);
    if (!(k.target > 0 && k.target < 1)) throw new Error('Cible KPI invalide pour ' + k.key + ' : ' + k.target);
  });
}

function parseJsonProp_(name, value) {
  try {
    return JSON.parse(value);
  } catch (e) {
    throw new Error('Script Property ' + name + ' : JSON invalide');
  }
}

function toInt_(v, def) { var n = parseInt(v, 10); return isNaN(n) ? def : n; }
function toNum_(v, def) { var n = parseFloat(v); return isNaN(n) ? def : n; }
function kpiLabel_(k) { return 'Percent ' + k.key; }

// ==========================================================================
// SEMAINES ISO (calculées sur des chaînes yyyy-MM-dd, sans fuseau horaire)
// ==========================================================================

function parseYmd_(s) {
  var p = String(s).split('-');
  return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2]));
}
function fmtUtc_(d) { return d.toISOString().slice(0, 10); }
function todayYmd_() { return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd'); }
function addDays_(s, n) { var d = parseYmd_(s); d.setUTCDate(d.getUTCDate() + n); return fmtUtc_(d); }
function addMonths_(s, n) { var d = parseYmd_(s); d.setUTCMonth(d.getUTCMonth() + n); return fmtUtc_(d); }

function mondayOf_(s) {
  var d = parseYmd_(s);
  var day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() - (day - 1));
  return fmtUtc_(d);
}

/** '2026-12-28' -> '2026-W53', '2027-01-03' -> '2026-W53' (année ISO, comme %G-W%V en SQL). */
function isoWeekLabel_(s) {
  var d = parseYmd_(s);
  var day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  var y = d.getUTCFullYear();
  var n = Math.ceil(((d - Date.UTC(y, 0, 1)) / 86400000 + 1) / 7);
  return y + '-W' + (n < 10 ? '0' + n : n);
}

function weekKeyOf_(label) {
  var m = String(label).match(/(\d{4})-W(\d{1,2})/);
  return m ? +m[1] * 100 + +m[2] : 0;
}

function weekInfo_(anyDayYmd) {
  var monday = mondayOf_(anyDayYmd);
  return { startDate: monday, endDate: addDays_(monday, 6), weekLabel: isoWeekLabel_(monday) };
}

/** Dernière semaine ISO complète (lundi → dimanche) avant aujourd'hui. */
function lastCompleteWeek_() {
  return weekInfo_(addDays_(mondayOf_(todayYmd_()), -7));
}

function weekLabelsBetween_(startYmd, endYmd) {
  var out = [];
  for (var m = mondayOf_(startYmd); m <= endYmd; m = addDays_(m, 7)) out.push(isoWeekLabel_(m));
  return out;
}

// ==========================================================================
// BIGQUERY
// ==========================================================================

/**
 * Exécute une requête et renvoie des objets { colonne: valeur }. Toute erreur remonte.
 * Chaque job porte des libellés (app, étape) pour retrouver son coût dans les journaux d'audit,
 * déclare sa région et refuse de facturer plus de MAX_BYTES_BILLED_GB.
 * Le 2e argument accepte la config (recommandé) ou un simple projectId (ancien appel).
 */
function runBQ_(sql, cfgOrProjectId, step) {
  var cfg = typeof cfgOrProjectId === 'object' ? cfgOrProjectId : loadConfig_();
  var projectId = cfg.projectId;
  var request = {
    query: sql,
    useLegacySql: false,
    timeoutMs: 60000,
    location: cfg.bqLocation,
    labels: { app: 'bpo_weekly_aux', step: String(step || 'adhoc').toLowerCase().replace(/[^a-z0-9_-]/g, '_') }
  };
  if (cfg.maxBytesBilledGb > 0) request.maximumBytesBilled = String(Math.round(cfg.maxBytesBilledGb * 1e9));
  var res = BigQuery.Jobs.query(request, projectId);
  var jobId = res.jobReference.jobId;
  var location = res.jobReference.location;
  var wait = 500, waited = 0;
  while (!res.jobComplete) {
    if (waited > 300000) throw new Error('BigQuery : délai dépassé pour le job ' + jobId);
    Utilities.sleep(wait);
    waited += wait;
    wait = Math.min(wait * 2, 8000);
    res = BigQuery.Jobs.getQueryResults(projectId, jobId, { location: location });
  }
  var fields = res.schema.fields.map(function (f) { return f.name; });
  var rows = (res.rows || []).slice();
  var token = res.pageToken;
  while (token) {
    var page = BigQuery.Jobs.getQueryResults(projectId, jobId, { location: location, pageToken: token });
    rows = rows.concat(page.rows || []);
    token = page.pageToken;
  }
  return rows.map(function (r) {
    var o = {};
    r.f.forEach(function (c, i) { o[fields[i]] = c.v; });
    return o;
  });
}

function sqlStr_(v) { return "'" + String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'"; }
function sqlList_(arr) { return arr.map(sqlStr_).join(', '); }

/** Lignes agent × jour filtrées selon la configuration. */
function baseCte_(cfg, startYmd, endYmd) {
  var where = [
    "type = 'agent'",
    "work_date BETWEEN DATE '" + startYmd + "' AND DATE '" + endYmd + "'",
    'site_name IN (' + sqlList_(cfg.sites) + ')'
  ];
  if (cfg.countries.length) where.push('country IN (' + sqlList_(cfg.countries) + ')');
  if (cfg.agentCategories.length) {
    where.push("IFNULL(agent_role, 'null') IN (" + sqlList_(cfg.agentCategories) + ')');
  }
  if (cfg.excludedAgents.length) where.push('agent_id NOT IN (' + sqlList_(cfg.excludedAgents) + ')');
  if (cfg.excludedActivities.length) {
    where.push('IFNULL(activity_name, ' + sqlStr_(NO_ACTIVITY) + ') NOT IN (' +
      sqlList_(cfg.excludedActivities) + ')');
  }
  var kpiCols = cfg.kpis.map(function (k, i) { return 'IFNULL(' + k.field + ', 0) AS k' + i; }).join(', ');
  return 'base AS (\n' +
    '  SELECT site_name AS site,\n' +
    '    IFNULL(activity_name, ' + sqlStr_(NO_ACTIVITY) + ') AS activity,\n' +
    '    agent_id AS agent, work_date, tenure_days,\n' +
    '    IFNULL(sec_paid, 0) AS paid, ' + kpiCols + '\n' +
    '  FROM `' + cfg.datasetTable + '`\n' +
    '  WHERE ' + where.join('\n    AND ') + '\n)';
}

/** Une ligne par agent × site × activité × semaine ISO. */
function agentWeekCte_(cfg) {
  var sums = cfg.kpis.map(function (k, i) { return 'SUM(k' + i + ') AS k' + i; }).join(', ');
  return 'aw AS (\n' +
    "  SELECT site, activity, agent, FORMAT_DATE('%G-W%V', work_date) AS week,\n" +
    '    CAST(MIN(DATE_TRUNC(work_date, ISOWEEK)) AS STRING) AS week_start,\n' +
    '    MIN(tenure_days) AS sen, SUM(paid) AS paid, ' + sums + '\n' +
    '  FROM base\n' +
    '  GROUP BY site, activity, agent, week\n' +
    '  HAVING paid > 0\n)';
}

/** Q1 : agrégats site × activité × semaine, avec le découpage Pépinière (nouveaux) / Confirmés. */
function buildSegmentSql_(cfg, startYmd, endYmd) {
  var minA = Math.round(cfg.minAgentWeekPaidHours * 3600);
  var minS = Math.round(cfg.minSegmentWeekPaidHours * 3600);
  var isNew = '(sen IS NOT NULL AND sen < ' + cfg.newHireDays + ')';
  var cols = cfg.kpis.map(function (k, i) {
    return 'SUM(k' + i + ') AS k' + i +
      ', SUM(IF(' + isNew + ', k' + i + ', 0)) AS k' + i + '_new' +
      ', COUNTIF(paid >= ' + minA + ' AND SAFE_DIVIDE(k' + i + ', paid) > ' + k.target + ') AS k' + i + '_over';
  }).join(',\n  ');
  return 'WITH ' + baseCte_(cfg, startYmd, endYmd) + ',\n' + agentWeekCte_(cfg) + '\n' +
    'SELECT site, activity, week, MIN(week_start) AS week_start,\n' +
    '  COUNT(*) AS agents, COUNTIF(' + isNew + ') AS new_agents, COUNTIF(paid >= ' + minA + ') AS eligible,\n' +
    '  SUM(paid) AS paid, SUM(IF(' + isNew + ', paid, 0)) AS paid_new,\n  ' + cols + '\n' +
    'FROM aw\n' +
    'GROUP BY site, activity, week\n' +
    'HAVING paid >= ' + minS + '\n' +
    'ORDER BY week, site, activity';
}

/**
 * Q2 : tous les agents éligibles (au moins MIN_AGENT_WEEK_PAID_HOURS), dans la cible ou non.
 * expandAgentRows_ garde les KPI dépassés (DATA_AGENT_WEEK) ; activeRows_ garde la présence (DATA_AGENT_ACTIVE),
 * qui permet de distinguer en S+1 un agent revenu dans la cible d'un agent absent.
 * Même volume scanné qu'avant : le filtre porte sur des agrégats.
 */
function buildAgentSql_(cfg, startYmd, endYmd) {
  var minA = Math.round(cfg.minAgentWeekPaidHours * 3600);
  var cols = cfg.kpis.map(function (k, i) { return 'k' + i; }).join(', ');
  return 'WITH ' + baseCte_(cfg, startYmd, endYmd) + ',\n' + agentWeekCte_(cfg) + '\n' +
    'SELECT site, activity, agent, week, sen, paid, ' + cols + '\n' +
    'FROM aw\n' +
    'WHERE paid >= ' + minA + '\n' +
    'ORDER BY week, site, activity, agent';
}

/** Q3 : dépassements journaliers (jour × KPI) sur la semaine, 1, 3 et 6 mois glissants. */
function buildDailySql_(cfg, wk) {
  var start = addDays_(addMonths_(wk.endDate, -6), 1);
  var minD = Math.round(cfg.minAgentDayPaidHours * 3600);
  var sums = cfg.kpis.map(function (k, i) { return 'SUM(k' + i + ') AS k' + i; }).join(', ');
  var off = cfg.kpis.map(function (k, i) {
    return 'IF(SAFE_DIVIDE(k' + i + ', paid) > ' + k.target + ', 1, 0)';
  }).join(' + ');
  var end = "DATE '" + wk.endDate + "'";
  return 'WITH ' + baseCte_(cfg, start, wk.endDate) + ',\n' +
    'd AS (\n  SELECT site, agent, work_date, SUM(paid) AS paid, ' + sums + '\n' +
    '  FROM base GROUP BY site, agent, work_date\n  HAVING paid >= ' + minD + '\n),\n' +
    'o AS (SELECT site, agent, work_date, ' + off + ' AS offenses FROM d)\n' +
    'SELECT site, agent,\n' +
    "  SUM(IF(work_date >= DATE '" + wk.startDate + "', offenses, 0)) AS off_week,\n" +
    '  SUM(IF(work_date > DATE_SUB(' + end + ', INTERVAL 1 MONTH), offenses, 0)) AS off_1m,\n' +
    '  SUM(IF(work_date > DATE_SUB(' + end + ', INTERVAL 3 MONTH), offenses, 0)) AS off_3m,\n' +
    '  SUM(offenses) AS off_6m\n' +
    'FROM o\nGROUP BY site, agent\nHAVING SUM(offenses) > 0';
}

function toSegments_(rows, cfg) {
  return rows.map(function (r) {
    var s = {
      site: r.site, activity: r.activity, week: r.week, weekStart: r.week_start,
      agents: +r.agents, newAgents: +r.new_agents, eligible: +r.eligible,
      paid: +r.paid, paidNew: +r.paid_new, k: []
    };
    cfg.kpis.forEach(function (k, i) {
      s.k.push({ num: +r['k' + i], numNew: +r['k' + i + '_new'], over: +r['k' + i + '_over'] });
    });
    return s;
  });
}

/** Une ligne DATA_AGENT_WEEK par agent × KPI dépassé. */
function expandAgentRows_(rows, cfg) {
  var out = [];
  rows.forEach(function (r) {
    var paid = +r.paid;
    cfg.kpis.forEach(function (k, i) {
      var ratio = paid > 0 ? +r['k' + i] / paid : 0;
      if (ratio > k.target) {
        out.push([r.week, r.site, r.activity, r.agent, r.sen === null ? '' : +r.sen,
          k.key, ratio, k.target, round2_(paid / 3600)]);
      }
    });
  });
  return out;
}

/** Une ligne DATA_AGENT_ACTIVE par agent éligible × site × activité × semaine. */
function activeRows_(rows) {
  return rows.map(function (r) {
    return [r.week, r.site, r.activity, r.agent, r.sen === null ? '' : +r.sen, round2_(+r.paid / 3600)];
  });
}

function round2_(n) { return Math.round(n * 100) / 100; }
function ratio_(num, den) { return den > 0 ? num / den : ''; }

// ==========================================================================
// RUN PRINCIPAL
// ==========================================================================

/** Déclencheur hebdo : génère la dernière semaine ISO complète. */
function generateWeeklyReports() {
  runForWeek_(lastCompleteWeek_());
  rafraichirCopilApresHebdo_(); // Copil.gs : onglets mensuels
}

/** Génère les semaines manquées depuis LAST_WEEK_START (4 max par exécution, limite de 6 min). */
function rattraperSemainesManquantes() {
  var props = PropertiesService.getScriptProperties();
  var last = props.getProperty('LAST_WEEK_START') || addDays_(lastCompleteWeek_().startDate, -7);
  var target = lastCompleteWeek_().startDate;
  var done = [];
  for (var m = addDays_(last, 7); m <= target && done.length < 4; m = addDays_(m, 7)) {
    runForWeek_(weekInfo_(m));
    done.push(isoWeekLabel_(m));
  }
  Logger.log(done.length ? 'Semaines générées : ' + done.join(', ') : 'Aucune semaine manquante.');
  if (addDays_(last, 7 * (done.length + 1)) <= target && done.length === 4) {
    Logger.log('Il reste des semaines à générer : relance rattraperSemainesManquantes().');
  }
}

function runForWeek_(wk) {
  var started = Date.now();
  var cfg = loadConfig_();
  var siteErrors = [];
  console.log('Run ' + wk.weekLabel + ' (' + wk.startDate + ' → ' + wk.endDate + ') sur ' + cfg.datasetTable);

  try {
    var ss = SpreadsheetApp.openById(cfg.consolidatedSheetId);

    var histStart = addDays_(wk.startDate, -7 * (cfg.historyWeeks - 1));
    var segs = toSegments_(runBQ_(buildSegmentSql_(cfg, histStart, wk.endDate), cfg, 'q1_segments'), cfg);
    if (!segs.some(function (s) { return s.week === wk.weekLabel; })) {
      throw new Error('Aucune donnée pour ' + wk.weekLabel + ' dans ' + cfg.datasetTable +
        ' (table vide, renommée ou pas encore rafraîchie). Rien n\'a été écrit.');
    }

    var rawAgents = runBQ_(buildAgentSql_(cfg, wk.startDate, wk.endDate), cfg, 'q2_agents');
    var agentRows = expandAgentRows_(rawAgents, cfg);
    var daily = runBQ_(buildDailySql_(cfg, wk), cfg, 'q3_daily');

    writeSiteWeekData_(ss, segs, cfg);
    writeAgentWeekData_(ss, agentRows, [wk.weekLabel], cfg);
    writeAgentActiveData_(ss, activeRows_(rawAgents), [wk.weekLabel], cfg);
    writeLeaderboard_(ss, segs, cfg, wk);

    var folder = DriveApp.getFolderById(cfg.folderId);
    var weekSegs = segs.filter(function (s) { return s.week === wk.weekLabel; });
    cfg.sites.forEach(function (site) {
      try {
        writeSiteReport_(folder, site, wk, cfg,
          weekSegs.filter(function (s) { return s.site === site; }),
          agentRows.filter(function (r) { return r[1] === site; }),
          daily.filter(function (r) { return r.site === site; }));
      } catch (e) {
        siteErrors.push(site + ' : ' + (e && e.message ? e.message : e));
      }
    });

    var props = PropertiesService.getScriptProperties();
    var prevStart = props.getProperty('LAST_WEEK_START');
    if (!prevStart || wk.startDate >= prevStart) {
      props.setProperties({ LAST_WEEK_START: wk.startDate, LAST_WEEK: wk.weekLabel });
    }
    props.setProperty('LAST_RUN_AT', new Date().toISOString());
  } catch (e) {
    notify_(cfg, '🚨 BPO aux : échec du run ' + wk.weekLabel,
      'Le rapport ' + wk.weekLabel + ' n\'a pas été généré.\n\nErreur : ' + (e && e.message ? e.message : e) +
      '\nTable : ' + cfg.datasetTable + '\nDurée : ' + Math.round((Date.now() - started) / 1000) + ' s');
    throw e;
  }

  var secs = Math.round((Date.now() - started) / 1000);
  if (siteErrors.length) {
    notify_(cfg, '⚠️ BPO aux : ' + siteErrors.length + ' site(s) en erreur pour ' + wk.weekLabel,
      'Données consolidées à jour, mais ces rapports site ont échoué :\n\n' + siteErrors.join('\n'));
  } else if (cfg.notifyOnSuccess) {
    notify_(cfg, 'BPO aux : ' + wk.weekLabel + ' généré', 'Run terminé en ' + secs + ' s.');
  }
  console.log('Run ' + wk.weekLabel + ' terminé en ' + secs + ' s, ' + siteErrors.length + ' erreur(s) site');
}

function notify_(cfg, subject, body) {
  var to = cfg.notificationEmail || Session.getEffectiveUser().getEmail();
  if (!to) return;
  try {
    MailApp.sendEmail(to, subject, body);
  } catch (e) {
    console.error('Email non envoyé : ' + e);
  }
}

// ==========================================================================
// ÉCRITURE DES ONGLETS DE DONNÉES (lus par la console web)
// ==========================================================================

function getOrCreateSheet_(ss, name, index) {
  var sh = ss.getSheetByName(name);
  if (!sh) sh = index === undefined ? ss.insertSheet(name) : ss.insertSheet(name, index);
  return sh;
}

function ensureSize_(sh, rows, cols) {
  if (sh.getMaxRows() < rows) sh.insertRowsAfter(sh.getMaxRows(), rows - sh.getMaxRows());
  if (sh.getMaxColumns() < cols) sh.insertColumnsAfter(sh.getMaxColumns(), cols - sh.getMaxColumns());
}

function writeTable_(sh, headers, rows) {
  sh.clearContents();
  ensureSize_(sh, rows.length + 1, headers.length);
  sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold').setBackground('#cfe2f3');
  if (rows.length) sh.getRange(2, 1, rows.length, headers.length).setValues(rows);
  sh.setFrozenRows(1);
}

/** Réécrit tout l'historique site × activité × semaine × KPI (aucun doublon possible). */
function writeSiteWeekData_(ss, segs, cfg) {
  var rows = [];
  segs.forEach(function (s) {
    var paidOld = s.paid - s.paidNew;
    cfg.kpis.forEach(function (k, i) {
      var x = s.k[i];
      rows.push([
        s.week, s.weekStart, s.site, s.activity, k.key, k.target,
        ratio_(x.num, s.paid), ratio_(x.num - x.numNew, paidOld), ratio_(x.numNew, s.paidNew),
        round2_(x.num / 3600), round2_(s.paid / 3600), round2_(x.numNew / 3600), round2_(s.paidNew / 3600),
        s.agents, s.newAgents, s.eligible, x.over
      ]);
    });
  });
  var sh = getOrCreateSheet_(ss, DATA_SITE_SHEET);
  writeTable_(sh, DATA_SITE_HEADERS, rows);
  if (rows.length) sh.getRange(2, 6, rows.length, 4).setNumberFormat('0.00%');
}

/** Remplace les semaines données dans DATA_AGENT_WEEK et purge au-delà de AGENT_KEEP_WEEKS. */
function writeAgentWeekData_(ss, newRows, weeksToReplace, cfg) {
  var sh = getOrCreateSheet_(ss, DATA_AGENT_SHEET);
  var replace = {};
  weeksToReplace.forEach(function (w) { replace[w] = true; });

  var kept = [];
  if (sh.getLastRow() > 1) {
    kept = sh.getRange(2, 1, sh.getLastRow() - 1, DATA_AGENT_HEADERS.length).getValues()
      .filter(function (r) { return r[0] && !replace[r[0]]; });
  }
  var all = kept.concat(newRows);
  var weeks = {};
  all.forEach(function (r) { weeks[r[0]] = true; });
  var keepWeeks = Object.keys(weeks).sort(function (a, b) { return weekKeyOf_(b) - weekKeyOf_(a); })
    .slice(0, cfg.agentKeepWeeks);
  var keepSet = {};
  keepWeeks.forEach(function (w) { keepSet[w] = true; });

  all = all.filter(function (r) { return keepSet[r[0]]; }).sort(function (a, b) {
    return weekKeyOf_(a[0]) - weekKeyOf_(b[0]) || String(a[1]).localeCompare(String(b[1])) ||
      String(a[2]).localeCompare(String(b[2])) || String(a[3]).localeCompare(String(b[3])) ||
      String(a[5]).localeCompare(String(b[5]));
  });
  writeTable_(sh, DATA_AGENT_HEADERS, all);
  if (all.length) sh.getRange(2, 7, all.length, 2).setNumberFormat('0.00%');
}

/** Même logique que writeAgentWeekData_ pour DATA_AGENT_ACTIVE (présence des agents éligibles). */
function writeAgentActiveData_(ss, newRows, weeksToReplace, cfg) {
  var sh = getOrCreateSheet_(ss, DATA_ACTIVE_SHEET);
  var replace = {};
  weeksToReplace.forEach(function (w) { replace[w] = true; });
  var kept = [];
  if (sh.getLastRow() > 1) {
    kept = sh.getRange(2, 1, sh.getLastRow() - 1, DATA_ACTIVE_HEADERS.length).getValues()
      .filter(function (r) { return r[0] && !replace[r[0]]; });
  }
  var all = kept.concat(newRows);
  var weeks = {};
  all.forEach(function (r) { weeks[r[0]] = true; });
  var keepSet = {};
  Object.keys(weeks).sort(function (a, b) { return weekKeyOf_(b) - weekKeyOf_(a); })
    .slice(0, cfg.agentKeepWeeks).forEach(function (w) { keepSet[w] = true; });
  all = all.filter(function (r) { return keepSet[r[0]]; }).sort(function (a, b) {
    return weekKeyOf_(a[0]) - weekKeyOf_(b[0]) || String(a[1]).localeCompare(String(b[1])) ||
      String(a[2]).localeCompare(String(b[2])) || String(a[3]).localeCompare(String(b[3]));
  });
  writeTable_(sh, DATA_ACTIVE_HEADERS, all);
}

// ==========================================================================
// LEADERBOARD (onglet visuel du Sheet consolidé)
// ==========================================================================

function writeLeaderboard_(ss, segs, cfg, wk) {
  var sh = getOrCreateSheet_(ss, LEADERBOARD_SHEET, 0);
  sh.clear();
  sh.clearConditionalFormatRules();
  sh.getRange(1, 1, sh.getMaxRows(), sh.getMaxColumns()).clearDataValidations().breakApart();
  try { sh.showColumns(1, sh.getMaxColumns()); sh.showRows(1, sh.getMaxRows()); } catch (e) { /* onglet neuf */ }

  var weeks = [];
  var seenW = {};
  segs.forEach(function (s) { if (!seenW[s.week]) { seenW[s.week] = true; weeks.push(s.week); } });
  weeks.sort(function (a, b) { return weekKeyOf_(a) - weekKeyOf_(b); });

  var segKeys = [];
  var bySeg = {};
  segs.forEach(function (s) {
    var key = s.site + '||' + s.activity;
    if (!bySeg[key]) { bySeg[key] = {}; segKeys.push(key); }
    bySeg[key][s.week] = s;
  });

  var width = 3 + weeks.length;
  var grid = [];
  var blocks = [];
  function pad(row) { while (row.length < width) row.push(''); return row; }

  grid.push(pad(['Leaderboard temps auxiliaires — ' + weeks.length + ' semaines ISO (site × activité)']));
  grid.push(pad(['FILTRER PAR SITE :', ALL_SITES_LABEL]));
  grid.push(pad(['Mis à jour le ' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'dd/MM/yyyy HH:mm') +
    ' · semaine ' + wk.weekLabel + ' · source ' + cfg.datasetTable +
    ' (' + cfg.excludedActivities.join(', ') + ' exclu) · moyenne pondérée par les heures payées']));
  grid.push(pad([]));

  cfg.kpis.forEach(function (k, i) {
    var titleRow = grid.length + 1;
    grid.push(pad([kpiLabel_(k), 'Cible : ' + (k.target * 100).toFixed(2) + '%']));
    grid.push(pad(['Site', 'Activité', 'Moy. pondérée (' + weeks.length + ' sem.)'].concat(weeks)));
    var rows = segKeys.map(function (key) {
      var num = 0, den = 0;
      var cells = weeks.map(function (w) {
        var s = bySeg[key][w];
        if (!s) return '';
        num += s.k[i].num;
        den += s.paid;
        return s.paid > 0 ? s.k[i].num / s.paid : '';
      });
      var parts = key.split('||');
      return { avg: den > 0 ? num / den : -1, row: [parts[0], parts[1], den > 0 ? num / den : ''].concat(cells) };
    }).sort(function (a, b) { return b.avg - a.avg; });
    var dataStart = grid.length + 1;
    rows.forEach(function (r) { grid.push(pad(r.row)); });
    blocks.push({ k: k, titleRow: titleRow, dataStart: dataStart, n: rows.length });
    grid.push(pad([]));
    grid.push(pad([]));
  });

  ensureSize_(sh, grid.length, width);
  sh.getRange(1, 1, grid.length, width).setValues(grid);

  sh.getRange('A1').setFontWeight('bold').setFontSize(16).setFontColor('#434343');
  sh.getRange('A2').setFontWeight('bold').setHorizontalAlignment('right');
  sh.getRange('B2').setDataValidation(SpreadsheetApp.newDataValidation()
    .requireValueInList([ALL_SITES_LABEL].concat(cfg.sites), true).setAllowInvalid(false).build())
    .setFontWeight('bold').setBackground('#fff2cc').setFontColor('#bf9000');
  sh.getRange('A3').setFontStyle('italic').setFontSize(8);

  var rules = [];
  blocks.forEach(function (b) {
    sh.getRange(b.titleRow, 1).setFontWeight('bold').setFontSize(12).setBackground('#4c1130').setFontColor('white');
    sh.getRange(b.titleRow, 2).setFontWeight('bold').setFontColor('#666666');
    sh.getRange(b.titleRow + 1, 1, 1, width).setFontWeight('bold').setBackground('#e6e6e6');
    if (!b.n) return;
    var stats = sh.getRange(b.dataStart, 3, b.n, width - 2);
    stats.setNumberFormat('0.00%');
    sh.getRange(b.dataStart, 3, b.n, 1).setFontWeight('bold');
    var a1 = 'C' + b.dataStart;
    rules.push(SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied('=AND(ISNUMBER(' + a1 + '),' + a1 + '>' + b.k.target + ')')
      .setBackground('#ea9999').setRanges([stats]).build());
    rules.push(SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied('=AND(ISNUMBER(' + a1 + '),' + a1 + '<=' + b.k.target + ')')
      .setBackground('#b6d7a8').setRanges([stats]).build());
  });
  sh.setConditionalFormatRules(rules);
  sh.setFrozenColumns(3);
  sh.setColumnWidth(1, 170);
  sh.setColumnWidth(2, 150);
  sh.setColumnWidth(3, 110);

  var hide = weeks.length - cfg.leaderboardVisibleWeeks;
  if (hide > 0) sh.hideColumns(4, hide);
  if (weeks.length) sh.setColumnWidths(4 + Math.max(hide, 0), Math.min(weeks.length, cfg.leaderboardVisibleWeeks), 80);
}

/** Filtre par site du leaderboard. Installé par installerFiltreLeaderboard(). */
function onLeaderboardEdit(e) {
  try {
    var sh = e.range.getSheet();
    if (sh.getName() !== LEADERBOARD_SHEET || e.range.getA1Notation() !== 'B2') return;
    var selected = e.value;
    var lastRow = sh.getLastRow();
    sh.showRows(1, lastRow);
    if (!selected || selected === ALL_SITES_LABEL) return;
    var sites = {};
    loadConfig_().sites.forEach(function (s) { sites[s] = true; });
    var col = sh.getRange(1, 1, lastRow, 1).getValues();
    for (var i = 4; i < col.length; i++) {
      if (sites[col[i][0]] && col[i][0] !== selected) sh.hideRows(i + 1);
    }
  } catch (err) {
    console.error('onLeaderboardEdit : ' + err);
  }
}

// ==========================================================================
// RAPPORTS PAR SITE (un Google Sheet par site, un onglet par semaine)
// ==========================================================================

function getOrCreateSpreadsheetInFolder_(folder, name) {
  var files = folder.getFilesByName(name);
  if (files.hasNext()) return SpreadsheetApp.open(files.next());
  var ss = SpreadsheetApp.create(name);
  DriveApp.getFileById(ss.getId()).moveTo(folder);
  return ss;
}

function writeSiteReport_(folder, site, wk, cfg, segs, agentRows, daily) {
  var ss = getOrCreateSpreadsheetInFolder_(folder, 'Weekly Report - ' + site);
  var weekNum = parseInt(wk.weekLabel.slice(6), 10);
  var name = 'Week ' + weekNum + ' - ' + wk.weekLabel.slice(0, 4);
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange('F4').setValue('Manager Comments').setFontWeight('bold').setBackground('#fff2cc')
      .setBorder(true, true, true, true, true, true);
    sh.setColumnWidth(6, 220);
  } else {
    // Les colonnes A:E sont régénérées, la colonne F (commentaires) est conservée.
    var area = sh.getRange(1, 1, sh.getMaxRows(), 5);
    area.breakApart();
    area.clearContent();
    area.clearFormat();
  }

  var row = 1;
  var rules = [];
  function header(text, color) {
    sh.getRange(row, 1, 1, 5).merge().setValue(text).setFontWeight('bold').setFontSize(11)
      .setFontColor('white').setBackground(color).setHorizontalAlignment('center');
    row++;
  }
  function table(headers, values) {
    sh.getRange(row, 1, 1, 5).setValues([headers]).setFontWeight('bold').setBackground('#e6e6e6')
      .setBorder(true, true, true, true, true, true);
    row++;
    if (values.length) {
      sh.getRange(row, 1, values.length, 5).setValues(values).setBorder(true, true, true, true, true, true);
    }
    var start = row;
    row += values.length;
    return start;
  }
  function redGreen(range, target) {
    var a1 = range.getA1Notation().split(':')[0];
    rules.push(SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied('=AND(ISNUMBER(' + a1 + '),' + a1 + '>' + target + ')')
      .setBackground('#ea9999').setRanges([range]).build());
    rules.push(SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied('=AND(ISNUMBER(' + a1 + '),' + a1 + '<=' + target + ')')
      .setBackground('#b6d7a8').setRanges([range]).build());
  }

  sh.getRange(row++, 1).setValue('Weekly Offender Report : ' + site).setFontWeight('bold').setFontSize(16)
    .setFontColor('#434343');
  sh.getRange(row++, 1).setValue('Semaine ' + wk.weekLabel + ' · du ' + wk.startDate + ' au ' + wk.endDate)
    .setFontWeight('bold').setFontColor('#666666');
  sh.getRange(row++, 1).setValue('Source : ' + cfg.datasetTable + '  · ' +
    cfg.excludedActivities.join(', ') + ' exclu · nouveaux = Pépinière, ancienneté < ' + cfg.newHireDays + ' j')
    .setFontStyle('italic').setFontSize(8);
  row++;

  // Synthèse site (toutes activités)
  header('Synthèse ' + wk.weekLabel + ' (toutes activités)', '#20124d');
  var paid = 0, paidNew = 0, agents = 0, newAgents = 0;
  segs.forEach(function (s) { paid += s.paid; paidNew += s.paidNew; agents += s.agents; newAgents += s.newAgents; });
  var synth = cfg.kpis.map(function (k, i) {
    var num = 0, numNew = 0, over = 0, eligible = 0;
    segs.forEach(function (s) { num += s.k[i].num; numNew += s.k[i].numNew; over += s.k[i].over; eligible += s.eligible; });
    return [k.key, k.target, ratio_(num, paid), ratio_(num - numNew, paid - paidNew), over + ' / ' + eligible];
  });
  var synthStart = table(['KPI', 'Cible', 'Site', 'Hors nouveaux', 'Agents hors cible'], synth);
  if (synth.length) {
    sh.getRange(synthStart, 2, synth.length, 3).setNumberFormat('0.00%');
    cfg.kpis.forEach(function (k, i) { redGreen(sh.getRange(synthStart + i, 3, 1, 2), k.target); });
  }
  sh.getRange(row++, 1).setValue(agents + ' agents dont ' + newAgents + ' nouveaux (' +
    (paid > 0 ? Math.round(100 * paidNew / paid) : 0) + ' % des heures payées) · activités : ' +
    (segs.map(function (s) { return s.activity; }).join(', ') || 'aucune'))
    .setFontStyle('italic').setFontSize(9);
  row++;

  // Top 10 par KPI (tous les hors cible sont dans DATA_AGENT_WEEK)
  cfg.kpis.forEach(function (k, i) {
    var rows = agentRows.filter(function (r) { return r[5] === k.key; })
      .sort(function (a, b) { return b[6] - a[6]; });
    var eligible = 0;
    segs.forEach(function (s) { eligible += s.eligible; });
    if (!rows.length) {
      sh.getRange(row, 1).setValue(kpiLabel_(k) + ' : aucun agent hors cible (' + eligible + ' agents éligibles)')
        .setFontStyle('italic').setFontColor('#666666');
      row += 2;
      return;
    }
    header(kpiLabel_(k) + ' — cible ' + (k.target * 100).toFixed(2) + '% — ' + rows.length +
      ' agent(s) hors cible sur ' + eligible + (rows.length > 10 ? ' (top 10)' : ''), '#4c1130');
    var values = rows.slice(0, 10).map(function (r) { return [r[3], r[2], r[4], r[6], r[7]]; });
    var start = table(['Agent', 'Activité', 'Ancienneté (j)', 'Résultat', 'Cible'], values);
    sh.getRange(start, 4, values.length, 2).setNumberFormat('0.00%');
    redGreen(sh.getRange(start, 4, values.length, 1), k.target);
    row++;
  });

  // Dépassements journaliers de la semaine
  var ranking = daily.filter(function (r) { return +r.off_week > 0; })
    .sort(function (a, b) { return +b.off_week - +a.off_week; }).slice(0, 10);
  if (ranking.length) {
    header('Top 10 des dépassements journaliers (jour × KPI, jours ≥ ' + cfg.minAgentDayPaidHours + ' h payées)', '#20124d');
    var rk = table(['Rang', 'Agent', 'Dépassements', '', ''],
      ranking.map(function (r, idx) { return [idx + 1, r.agent, +r.off_week, '', '']; }));
    sh.getRange(rk, 3, ranking.length, 1).setHorizontalAlignment('center');
  }

  sh.setConditionalFormatRules(rules);
  sh.autoResizeColumns(1, 5);
  writeSiteHistoryTab_(ss, site, wk, cfg, daily);
}

function writeSiteHistoryTab_(ss, site, wk, cfg, daily) {
  var sh = getOrCreateSheet_(ss, 'Historical Recap (6 Months)');
  sh.clear();
  sh.getRange(1, 1).setValue('Dépassements journaliers - ' + site).setFontWeight('bold').setFontSize(14);
  sh.getRange(2, 1).setValue('Nombre de jours × KPI au-dessus de la cible, fenêtres glissantes se terminant le ' +
    wk.endDate + ' (jours ≥ ' + cfg.minAgentDayPaidHours + ' h payées).');
  var headers = ['Agent', 'Dépassements (1 mois)', 'Dépassements (3 mois)', 'Dépassements (6 mois)'];
  sh.getRange(4, 1, 1, 4).setValues([headers]).setFontWeight('bold').setBackground('#d9ead3')
    .setBorder(true, true, true, true, true, true);
  var data = daily.map(function (r) { return [r.agent, +r.off_1m, +r.off_3m, +r.off_6m]; })
    .sort(function (a, b) { return b[1] - a[1] || b[2] - a[2]; });
  if (data.length) {
    ensureSize_(sh, data.length + 4, 4);
    sh.getRange(5, 1, data.length, 4).setValues(data).setBorder(true, true, true, true, true, true);
    sh.autoResizeColumns(1, 4);
  } else {
    sh.getRange(5, 1).setValue('Aucun dépassement sur 6 mois.');
  }
}

// ==========================================================================
// INSTALLATION ET TESTS
// ==========================================================================

/** Supprime les anciens déclencheurs de generateWeeklyReports et en crée un le lundi à 9 h. */
function installerDeclencheurHebdo() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'generateWeeklyReports') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('generateWeeklyReports').timeBased()
    .onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(9).create();
  Logger.log('Déclencheur créé : generateWeeklyReports chaque lundi entre 9 h et 10 h (' +
    Session.getScriptTimeZone() + ').');
}

/** Un script autonome ne reçoit pas onEdit : il faut un déclencheur installable sur le Sheet. */
function installerFiltreLeaderboard() {
  var cfg = loadConfig_();
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'onLeaderboardEdit') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('onLeaderboardEdit').forSpreadsheet(cfg.consolidatedSheetId).onEdit().create();
  Logger.log('Filtre par site activé sur l\'onglet ' + LEADERBOARD_SHEET + '.');
}

/** Vérifie la config, BigQuery et Drive, sans rien écrire. */
function testerConfiguration() {
  var cfg = loadConfig_();
  var wk = lastCompleteWeek_();
  Logger.log('Table : ' + cfg.datasetTable);
  Logger.log('Sites actifs : ' + cfg.sites.length + ' · KPI : ' + cfg.kpis.map(function (k) {
    return k.key + ' ' + (k.target * 100).toFixed(2) + '%';
  }).join(', '));
  Logger.log('Dernière semaine complète : ' + wk.weekLabel + ' (' + wk.startDate + ' → ' + wk.endDate + ')');
  Logger.log('Dossier : ' + DriveApp.getFolderById(cfg.folderId).getName());
  Logger.log('Sheet consolidé : ' + SpreadsheetApp.openById(cfg.consolidatedSheetId).getName());
  var segs = toSegments_(runBQ_(buildSegmentSql_(cfg, wk.startDate, wk.endDate), cfg, 'test_config'), cfg);
  Logger.log(segs.length + ' segments site × activité pour ' + wk.weekLabel + ' :');
  segs.forEach(function (s) {
    Logger.log('  ' + s.site + ' · ' + s.activity + ' · ' + Math.round(s.paid / 3600) + ' h · ' +
      cfg.kpis.map(function (k, i) { return k.key + ' ' + (100 * s.k[i].num / s.paid).toFixed(2) + '%'; }).join(' · '));
  });
  Logger.log('Dernier run : ' + (PropertiesService.getScriptProperties().getProperty('LAST_WEEK') || 'inconnu'));
}
