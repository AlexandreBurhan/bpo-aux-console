/**
 * Première installation, à lancer dans cet ordre depuis l'éditeur :
 *   1. testerConfiguration()          (Code.gs) vérifie la config sans rien écrire
 *   2. initialiserOnglets()           crée « Plan d'Action » et « Incidents IT »
 *   3. generateWeeklyReports()        (Code.gs) dernière semaine complète + mois du copil
 *   4. initialiserHistoriqueAgents()  charge l'historique des agents (récidivistes, évaluation S+1)
 *   5. installerDeclencheurHebdo()    (Code.gs) déclencheur du lundi
 */

var ACTION_SHEET_NAME = "Plan d'Action";
var ACTION_HEADERS = ['Site', 'Activité', 'Agent', 'KPI', 'Semaine', 'Commentaire RTA', 'Commentaire BPO',
  'Action', 'Responsable', 'Statut'];

/** Crée les onglets de saisie s'ils manquent. Relançable sans effet. */
function initialiserOnglets() {
  var ss = SpreadsheetApp.openById(loadConfig_().consolidatedSheetId);
  if (!ss.getSheetByName(ACTION_SHEET_NAME)) {
    var sh = ss.insertSheet(ACTION_SHEET_NAME);
    sh.getRange(1, 1, 1, ACTION_HEADERS.length).setValues([ACTION_HEADERS]).setFontWeight('bold').setBackground('#cfe2f3');
    sh.setFrozenRows(1);
  }
  getOrCreateIncidentSheet_(ss);
  waInvalidate_();
}

/**
 * Charge AGENT_BACKFILL_WEEKS semaines d'agents dans DATA_AGENT_WEEK (KPI hors cible)
 * et DATA_AGENT_ACTIVE (présence des agents éligibles), en une seule requête.
 */
function initialiserHistoriqueAgents() {
  var cfg = loadConfig_();
  var last = lastCompleteWeek_();
  var start = addDays_(last.startDate, -7 * (cfg.agentBackfillWeeks - 1));
  var raw = runBQ_(buildAgentSql_(cfg, start, last.endDate), cfg, 'backfill_agents');
  var rows = expandAgentRows_(raw, cfg);
  var ss = SpreadsheetApp.openById(cfg.consolidatedSheetId);
  var weeks = weekLabelsBetween_(start, last.endDate);
  writeAgentWeekData_(ss, rows, weeks, cfg);
  writeAgentActiveData_(ss, activeRows_(raw), weeks, cfg);
  waInvalidate_();
  Logger.log(rows.length + ' lignes agent × KPI hors cible et ' + raw.length + ' lignes de présence chargées pour ' +
    isoWeekLabel_(start) + ' → ' + last.weekLabel + '.');
}
