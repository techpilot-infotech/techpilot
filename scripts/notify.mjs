// TECHPILOT : alertes automatiques + rapports hebdomadaire / mensuel
// Exécuté chaque jour par GitHub Actions (voir .github/workflows/alertes.yml)
// Variables : SUPABASE_URL, SUPABASE_SERVICE_KEY, SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM, APP_URL
// Options   : DRY_RUN=1 (n'envoie rien, affiche), FORCE_REPORT=hebdo|mensuel, TODAY=AAAA-MM-JJ (tests)
const E = process.env;
const BASE = (E.SUPABASE_URL || '').replace(/\/$/, '');
const KEY = E.SUPABASE_SERVICE_KEY || '';
const APP = E.APP_URL || 'https://techpilot-infotech.github.io/techpilot/';
const DRY = E.DRY_RUN === '1';
const SEUIL_PANNE_J = +(E.SEUIL_PANNE_JOURS || 7);
const SEUIL_BLOQUEE_J = +(E.SEUIL_BLOQUEE_JOURS || 2);
if (!BASE || !KEY) { console.error('SUPABASE_URL et SUPABASE_SERVICE_KEY sont obligatoires'); process.exit(1); }

// Nouvelles clés Supabase (sb_secret_...) : uniquement l'en-tête apikey ; anciennes clés JWT (service_role) : aussi Bearer
const H = { apikey: KEY, ...(KEY.startsWith('sb_') ? {} : { Authorization: 'Bearer ' + KEY }), 'Content-Type': 'application/json' };
async function get(t, q = '') {
  const out = []; let from = 0;
  for (;;) {
    const r = await fetch(`${BASE}/rest/v1/${t}?${q}`, { headers: { ...H, Range: `${from}-${from + 999}`, 'Range-Unit': 'items' } });
    if (!r.ok) { if (r.status === 404 || r.status === 400) return null; throw new Error(`${t}: HTTP ${r.status} ${await r.text()}`); }
    const rows = await r.json(); out.push(...rows);
    if (rows.length < 1000) return out; from += 1000;
  }
}
async function post(t, body, extra = {}) {
  const r = await fetch(`${BASE}/rest/v1/${t}`, { method: 'POST', headers: { ...H, Prefer: 'return=minimal', ...extra }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`POST ${t}: HTTP ${r.status} ${await r.text()}`);
}

// ── Dates (fuseau Douala, UTC+1) ──
const todayStr = E.TODAY || new Date(Date.now() + 3600e3).toISOString().slice(0, 10);
const P = s => { const [y, m, d] = s.slice(0, 10).split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const S = d => d.toISOString().slice(0, 10);
const addD = (s, n) => S(new Date(P(s).getTime() + n * 864e5));
const diff = (a, b) => Math.round((P(a) - P(b)) / 864e5);
const fr = s => s ? s.slice(0, 10).split('-').reverse().join('/') : '';
const money = n => new Intl.NumberFormat('fr-FR').format(Math.round(n || 0)).replace(/\u202f|\u00a0/g, ' ') + ' FCFA';
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const OUVERT = t => !['Terminée', 'Validée', 'Annulée'].includes(t.statut);
const sv = x => (x || '').replace('TECH', 'DT');

// ── Chargement ──
const [users, taches, equips, plans, docs, sent] = await Promise.all([
  get('utilisateurs', 'actif=eq.true'), get('taches', 'order=created_at.asc'), get('equipements', 'actif=eq.true'),
  get('plans_preventifs', 'actif=eq.true'), get('documents_equipement', 'actif=eq.true'), get('alertes_envoyees', 'select=cle'),
]);
if (!users || !taches) { console.error('Impossible de lire utilisateurs/taches'); process.exit(1); }
if (sent === null) console.warn('⚠ Table alertes_envoyees absente : exécutez le script SQL 03 (sinon les alertes seraient répétées chaque jour).');
const dejaVu = new Set((sent || []).map(r => r.cle));
const dejaGardes = sent !== null;

const dts = users.filter(u => u.role === 'DT' && u.email);
const chefsDe = svc => users.filter(u => u.role === 'chef_service' && sv(u.service) === sv(svc) && u.email);
const userById = id => users.find(u => u.id === id);
const nomU = u => ((u.prenom || '') + ' ' + (u.nom || '')).trim();

// ── Détection des alertes ──
// alerte = {cle, type, sev, titre, detail, lien, destinataires:Map(userId->user), tacheId}
const alertes = [];
function add(a, svc, respId) {
  const dest = new Map();
  dts.forEach(u => dest.set(u.id, u));
  chefsDe(svc).forEach(u => dest.set(u.id, u));
  const r = respId && userById(respId); if (r && r.email) dest.set(r.id, r);
  if (!dest.size) return;
  alertes.push({ ...a, destinataires: dest });
}
for (const t of taches.filter(OUVERT)) {
  const fin = t.date_fin || t.echeance;
  const ref = `${t.reference || ''} ${t.titre || ''}`.trim();
  if (fin && fin < todayStr) {
    const j = diff(todayStr, fin);
    add({ cle: `retard:${t.id}:${Math.floor(j / 7)}`, type: 'retard', sev: j > 14 ? 'critique' : 'haute', titre: `En retard de ${j} j : ${ref}`, detail: `${t.assigne_a || 'Non assignée'} · ${sv(t.service)} · échéance ${fr(fin)}`, tacheId: t.id }, t.service, t.assigne_id);
  }
  if (t.statut === 'Bloquée') {
    const depuis = diff(todayStr, (t.updated_at || t.created_at || todayStr).slice(0, 10));
    if (depuis >= SEUIL_BLOQUEE_J) add({ cle: `bloquee:${t.id}`, type: 'blocage', sev: 'haute', titre: `Tâche bloquée : ${ref}`, detail: `${t.motif_blocage || 'motif non précisé'} · ${t.assigne_a || ''} · ${sv(t.service)}`, tacheId: t.id }, t.service, t.assigne_id);
  }
}
for (const t of taches) {
  const est = +t.cout_estime || 0, reel = +t.cout_reel || 0;
  if (est > 0 && reel > est && t.statut !== 'Annulée')
    add({ cle: `budget:${t.id}`, type: 'info', sev: 'haute', titre: `Budget dépassé : ${t.reference || ''} ${t.titre || ''}`.trim(), detail: `Réel ${money(reel)} pour ${money(est)} prévus (+${Math.round((reel - est) / est * 100)} %) · ${sv(t.service)}`, tacheId: t.id }, t.service, t.assigne_id);
}
const eqById = Object.fromEntries((equips || []).map(e => [e.id, e]));
for (const e of equips || []) {
  if (e.statut === 'En panne') {
    const since = (e.updated_at || e.created_at || todayStr).slice(0, 10), j = diff(todayStr, since);
    if (j >= SEUIL_PANNE_J) add({ cle: `panne:${e.id}:${since}:${Math.floor(j / 7)}`, type: 'blocage', sev: 'haute', titre: `En panne depuis ${j} j : ${e.code || ''} ${e.nom}`, detail: `${e.localisation || ''} · ${sv(e.service)}` }, e.service);
  }
}
for (const d of docs || []) {
  const e = eqById[d.equipement_id]; if (!e || !d.date_expiration) continue;
  const j = diff(d.date_expiration, todayStr);
  const seuil = j < 0 ? 0 : j <= 7 ? 7 : null; if (seuil === null) continue;
  add({ cle: `doc:${d.id}:${seuil}:${d.date_expiration}`, type: j < 0 ? 'retard' : 'info', sev: j < 0 || j <= 7 ? 'haute' : 'normale', titre: `${d.type}${d.numero ? ' ' + d.numero : ''} ${j < 0 ? 'expiré depuis ' + (-j) + ' j' : 'expire dans ' + j + ' j'} : ${e.nom}`, detail: `${e.code || ''} · expiration ${fr(d.date_expiration)}` }, e.service);
}
const compteurDe = e => { // dernier relevé connu
  const r = taches.filter(t => t.equipement_id === e.id && t.compteur_releve != null).map(t => +t.compteur_releve);
  return Math.max(+e.compteur_initial || 0, ...(r.length ? r : [0]));
};
for (const p of plans || []) {
  const e = eqById[p.equipement_id]; if (!e) continue;
  if (taches.some(t => t.plan_id === p.id && OUVERT(t))) continue; // déjà pris en charge
  const base = p.derniere_date || (p.created_at || todayStr).slice(0, 10);
  const proch = p.periodicite_jours ? addD(base, +p.periodicite_jours) : null;
  const jours = proch ? diff(proch, todayStr) : null;
  const baseC = p.dernier_compteur != null ? +p.dernier_compteur : null;
  const reste = (p.periodicite_compteur && baseC != null) ? baseC + (+p.periodicite_compteur) - compteurDe(e) : null;
  const seuilC = p.preavis_compteur != null ? +p.preavis_compteur : (p.periodicite_compteur ? +p.periodicite_compteur * 0.1 : 0);
  let etat = null;
  if ((jours !== null && jours < 0) || (reste !== null && reste < 0)) etat = 'retard';
  else if ((jours !== null && jours <= (+p.preavis_jours || 0)) || (reste !== null && reste <= seuilC)) etat = 'bientot';
  if (!etat) continue;
  const det = [jours !== null ? (jours < 0 ? `échéance dépassée de ${-jours} j` : `dans ${jours} j (${fr(proch)})`) : null, reste !== null ? (reste < 0 ? `compteur dépassé de ${Math.round(-reste)} ${e.unite_compteur || ''}` : `reste ${Math.round(reste)} ${e.unite_compteur || ''}`) : null].filter(Boolean).join(' · ');
  add({ cle: `plan:${p.id}:${base}:${etat}`, type: etat === 'retard' ? 'retard' : 'info', sev: etat === 'retard' ? 'haute' : 'normale', titre: `Entretien ${etat === 'retard' ? 'en retard' : 'à prévoir'} : ${p.libelle} — ${e.nom}`, detail: det }, p.service || e.service, p.responsable_id);
}
// Stock de lubrifiants sous le seuil d'alerte (stock du magasin central de Yaoundé) : rappel chaque lundi tant que ce n'est pas réapprovisionné
{
  const [arts, mvs] = await Promise.all([get('articles_stock', 'actif=eq.true'), get('mouvements_stock', 'select=article_id,type,quantite,lieu')]);
  if (arts && mvs) {
    const lundi = addD(todayStr, -((P(todayStr).getUTCDay() + 6) % 7));
    const dest = new Map(); dts.forEach(u => dest.set(u.id, u)); chefsDe('MECA-AUTO').forEach(u => dest.set(u.id, u));
    users.filter(u => u.est_magasinier && u.email).forEach(u => dest.set(u.id, u));
    for (const a of arts) {
      const seuil = +a.seuil_alerte || 0; if (seuil <= 0) continue;
      const q = mvs.filter(m => m.article_id === a.id && m.type !== 'Achat direct' && m.lieu === 'Yaoundé').reduce((x, m) => x + (+m.quantite || 0), 0);
      if (q > seuil || !dest.size) continue;
      alertes.push({ cle: `stock:${a.id}:${lundi}`, type: q <= 0 ? 'retard' : 'info', sev: 'haute', titre: `${q <= 0 ? 'Rupture de stock' : 'Stock bas'} : ${a.designation}`, detail: `${Math.round(q * 100) / 100} ${a.unite || ''} à Yaoundé pour un seuil d'alerte de ${seuil}. À réapprovisionner.`, destinataires: dest });
    }
  }
}
const neuves = alertes.filter(a => !dejaVu.has(a.cle));
console.log(`Alertes détectées : ${alertes.length} · nouvelles : ${neuves.length}`);

// ── Envoi ──
let transport = null;
if (!DRY && E.SMTP_HOST) {
  const nm = (await import('nodemailer')).default;
  transport = nm.createTransport({ host: E.SMTP_HOST, port: +(E.SMTP_PORT || 587), secure: +(E.SMTP_PORT || 587) === 465, auth: E.SMTP_USER ? { user: E.SMTP_USER, pass: E.SMTP_PASS } : undefined });
} else if (!DRY) console.warn('⚠ SMTP_HOST absent : seules les notifications dans l\'application seront créées.');
const FROM = E.MAIL_FROM || 'TECHPILOT <no-reply@infotech.cm>';
const outbox = [];
async function mail(to, subject, html) {
  outbox.push({ to, subject, html });
  if (DRY) { console.log(`[DRY] → ${to} : ${subject}`); return; }
  if (transport) await transport.sendMail({ from: FROM, to, subject, html });
}
const page = (titre, corps) => `<div style="font-family:Segoe UI,Arial,sans-serif;max-width:680px;margin:auto;color:#1b2a3a"><div style="background:#0F2A4A;color:#fff;padding:14px 18px;border-radius:8px 8px 0 0"><b style="font-size:16px">TECHPILOT</b> <span style="opacity:.7">· ${esc(titre)}</span></div><div style="border:1px solid #d9e1ea;border-top:0;padding:16px 18px;border-radius:0 0 8px 8px">${corps}<p style="margin-top:18px"><a href="${esc(APP)}" style="background:#0F2A4A;color:#fff;padding:9px 16px;border-radius:6px;text-decoration:none">Ouvrir TECHPILOT</a></p></div></div>`;
const COL = { critique: '#B3261E', haute: '#B3261E', normale: '#0F2A4A' };

const parDest = new Map();
for (const a of neuves) for (const [id, u] of a.destinataires) { if (!parDest.has(id)) parDest.set(id, { u, list: [] }); parDest.get(id).list.push(a); }
let nbMails = 0, nbNotifs = 0, echecs = 0;
const reussies = new Set();
for (const { u, list } of parDest.values()) {
  list.sort((a, b) => (a.sev === 'normale') - (b.sev === 'normale'));
  const lignes = list.map(a => `<tr><td style="padding:8px 0;border-bottom:1px solid #eef2f6"><b style="color:${COL[a.sev]}">${esc(a.titre)}</b><br><span style="font-size:12px;color:#5b6b7c">${esc(a.detail)}</span></td></tr>`).join('');
  try {
    if (u.email) { await mail(u.email, `TECHPILOT : ${list.length} alerte${list.length > 1 ? 's' : ''} (${fr(todayStr)})`, page('Alertes du jour', `<p>Bonjour ${esc(u.prenom || u.nom)},</p><p>${list.length} point${list.length > 1 ? 's' : ''} demande${list.length > 1 ? 'nt' : ''} votre attention :</p><table style="width:100%;border-collapse:collapse">${lignes}</table>`)); nbMails++; }
    const notifs = list.map(a => ({ destinataire_id: u.id, titre: a.titre.slice(0, 120), message: a.detail, type: a.type, lien_tache_id: a.tacheId || null, lue: false }));
    if (!DRY) await post('notifications', notifs); nbNotifs += notifs.length;
    list.forEach(a => reussies.add(a.cle));
  } catch (err) { echecs++; console.error('Échec pour', u.email, err.message); }
}
if (!DRY && dejaGardes && reussies.size) await post('alertes_envoyees', [...reussies].map(cle => ({ cle })), { Prefer: 'resolution=ignore-duplicates,return=minimal' });
console.log(`Alertes : ${nbMails} email(s), ${nbNotifs} notification(s) dans l'application, ${echecs} échec(s).`);

// ── Relevé kilométrique du samedi (chef MECA-AUTO) ──
// Samedi : rappel au chef MECA-AUTO. Lundi : liste des véhicules non relevés envoyée au DT et au chef MECA-AUTO.
{
  const dowK = P(todayStr).getUTCDay(); // 6 = samedi, 1 = lundi
  const veh = (equips || []).filter(e => e.immatriculation && e.type !== 'Remorque' && e.statut !== 'Réformé').sort((a, b) => String(a.immatriculation).localeCompare(String(b.immatriculation)));
  const colOk = veh.some(e => 'compteur_date' in e);
  const chefsAuto = chefsDe('MECA-AUTO');
  const modes = [];
  if (E.FORCE_KM) modes.push(E.FORCE_KM); else { if (dowK === 6) modes.push('rappel'); if (dowK === 1) modes.push('retard'); }
  if (modes.length && !colOk) console.warn('⚠ Relevé km : colonne compteur_date absente, exécutez le script SQL 12.');
  for (const mode of colOk ? modes : []) {
    const samedi = mode === 'rappel' ? todayStr : addD(todayStr, -((dowK + 1) % 7));
    const cle = `km:${mode}:${samedi}`;
    if (dejaVu.has(cle)) { console.log('Relevé km déjà notifié :', cle); continue; }
    const aFaire = veh.filter(e => !e.compteur_date || e.compteur_date < samedi);
    if (mode === 'retard' && !aFaire.length) { console.log('Relevé km : tous les véhicules ont été relevés.'); continue; }
    const dest = new Map(); chefsAuto.forEach(u => dest.set(u.id, u)); if (mode === 'retard') dts.forEach(u => dest.set(u.id, u));
    if (!dest.size) { console.warn('Relevé km : aucun chef MECA-AUTO avec email.'); continue; }
    const lignes = (mode === 'rappel' ? veh : aFaire).map(e => `<tr><td style="padding:5px 8px;border-bottom:1px solid #eef2f6"><b>${esc(e.immatriculation)}</b> ${esc(e.nom || '')}</td><td style="padding:5px 8px;border-bottom:1px solid #eef2f6;text-align:right">${e.compteur_initial != null ? esc(new Intl.NumberFormat('fr-FR').format(+e.compteur_initial).replace(/\u202f|\u00a0/g, ' ')) + ' km' : '—'}</td><td style="padding:5px 8px;border-bottom:1px solid #eef2f6">${e.compteur_date ? fr(e.compteur_date) : 'jamais'}</td></tr>`).join('');
    const titre = mode === 'rappel' ? `Mise à jour kilométrage à faire aujourd'hui (${veh.length} véhicules)` : `Mise à jour kilométrage du ${fr(samedi)} : ${aFaire.length} véhicule(s) non mis à jour`;
    const intro = mode === 'rappel' ? 'Bonjour, c\'est samedi : merci de relever le compteur de chaque véhicule et de le saisir dans TECHPILOT (Équipements › « Mise à jour kilométrage »).' : `Les véhicules suivants n'ont pas eu leur mise à jour du kilométrage depuis le samedi ${fr(samedi)}.`;
    const corps = `<h3 style="margin:0 0 8px">${esc(titre)}</h3><p style="font-size:13px">${intro}</p><table style="width:100%;border-collapse:collapse;font-size:13px"><tr style="background:#0F2A4A;color:#fff"><th style="text-align:left;padding:5px 8px">Véhicule</th><th style="text-align:right;padding:5px 8px">Dernier km</th><th style="text-align:left;padding:5px 8px">Dernier relevé</th></tr>${lignes}</table><p style="margin-top:14px"><a href="${esc(APP)}" style="background:#C0392B;color:#fff;padding:9px 16px;border-radius:6px;text-decoration:none;font-weight:700">Ouvrir TECHPILOT</a></p>`;
    let ok = true;
    for (const u of dest.values()) {
      try {
        if (u.email) { await mail(u.email, 'TECHPILOT : ' + titre, page('Mise à jour kilométrage', corps)); nbMails++; }
        if (!DRY) await post('notifications', [{ destinataire_id: u.id, titre: titre.slice(0, 120), message: mode === 'rappel' ? 'Saisissez le kilométrage de chaque véhicule.' : aFaire.slice(0, 8).map(e => e.immatriculation).join(', '), type: mode === 'rappel' ? 'info' : 'retard', lue: false }]);
      } catch (err) { ok = false; console.error('Relevé km non envoyé à', u.email, err.message); }
    }
    if (ok && !DRY && dejaGardes) await post('alertes_envoyees', [{ cle }], { Prefer: 'resolution=ignore-duplicates,return=minimal' });
    console.log('Relevé km traité :', titre);
  }
}

// ── Rapports automatiques ──
const dow = P(todayStr).getUTCDay(); // 1 = lundi
const jourMois = +todayStr.slice(8, 10);
const rapports = [];
if (E.FORCE_REPORT === 'hebdo' || (!E.FORCE_REPORT && dow === 1)) { const fin = addD(todayStr, -1), deb = addD(todayStr, -7); rapports.push({ cle: `rapport:hebdo:${deb}`, titre: `Rapport hebdomadaire du ${fr(deb)} au ${fr(fin)}`, deb, fin }); }
if (E.FORCE_REPORT === 'mensuel' || (!E.FORCE_REPORT && jourMois === 1)) { const f = addD(todayStr, -1); rapports.push({ cle: `rapport:mensuel:${f.slice(0, 7)}`, titre: `Rapport mensuel ${f.slice(0, 7).split('-').reverse().join('/')}`, deb: f.slice(0, 8) + '01', fin: f }); }

function kpis(list, deb, fin, avecCouts) {
  const dansP = list.filter(t => { const a = (t.date_prevue || t.date_fin || '9').slice(0, 10), b = (t.date_fin || t.date_prevue || '0').slice(0, 10); return a <= fin && b >= deb; });
  const fait = t => ['Terminée', 'Validée'].includes(t.statut);
  const termP = dansP.filter(t => fait(t));
  const retard = dansP.filter(t => OUVERT(t) && (t.date_fin || '9') < (fin < todayStr ? fin : todayStr));
  return { total: dansP.length, term: termP.length, taux: dansP.length ? Math.round(termP.length / dansP.length * 100) : 0, cours: dansP.filter(t => t.statut === 'En cours').length, bloq: dansP.filter(t => t.statut === 'Bloquée').length, retard, est: avecCouts ? dansP.reduce((s, t) => s + (+t.cout_estime || 0), 0) : null, reel: avecCouts ? dansP.reduce((s, t) => s + (+t.cout_reel || 0), 0) : null };
}
for (const R of rapports) {
  if (dejaVu.has(R.cle + ':ok')) { console.log('Rapport déjà envoyé :', R.cle); continue; }
  const cibles = [...dts.map(u => ({ u, svc: null })), ...users.filter(u => u.role === 'chef_service' && u.email).map(u => ({ u, svc: sv(u.service) }))];
  let ok = true;
  for (const { u, svc } of cibles) {
    const liste = svc ? taches.filter(t => sv(t.service) === svc) : taches;
    const k = kpis(liste, R.deb, R.fin, true);
    const parSvc = {}; if (!svc) liste.forEach(t => { (parSvc[sv(t.service)] = parSvc[sv(t.service)] || []).push(t); });
    const lignesSvc = Object.entries(parSvc).map(([s, l]) => { const x = kpis(l, R.deb, R.fin, true); return x.total ? `<tr><td style="padding:5px 8px;border-bottom:1px solid #eef2f6">${esc(s)}</td><td style="text-align:right">${x.total}</td><td style="text-align:right">${x.term}</td><td style="text-align:right;color:${x.retard.length ? '#B3261E' : '#1b2a3a'}">${x.retard.length}</td><td style="text-align:right">${x.taux} %</td></tr>` : ''; }).join('');
    const tbl = (cells) => `<td style="padding:10px;text-align:center;background:#f3f6fa;border-radius:6px"><div style="font-size:22px;font-weight:700;color:${cells[2] || '#0F2A4A'}">${cells[0]}</div><div style="font-size:11px;color:#5b6b7c">${cells[1]}</div></td>`;
    const corps = `<h3 style="margin:0 0 4px">${esc(R.titre)}</h3><p style="margin:0 0 12px;color:#5b6b7c;font-size:13px">${svc ? 'Service ' + esc(svc) : 'Tous services'}</p>
      <table style="width:100%;border-spacing:6px"><tr>${tbl([k.total, 'tâches'])}${tbl([k.term, 'terminées', '#1E7B4F'])}${tbl([k.taux + ' %', 'réalisation'])}${tbl([k.retard.length, 'en retard', k.retard.length ? '#B3261E' : '#0F2A4A'])}${tbl([k.bloq, 'bloquées', k.bloq ? '#B3261E' : '#0F2A4A'])}</tr></table>
      <p style="font-size:13px">Budget prévu <b>${money(k.est)}</b> · Coût réel <b>${money(k.reel)}</b></p>
      ${lignesSvc ? `<table style="width:100%;border-collapse:collapse;font-size:13px"><tr style="background:#0F2A4A;color:#fff"><th style="text-align:left;padding:5px 8px">Service</th><th>Tâches</th><th>Terminées</th><th>Retard</th><th>Taux</th></tr>${lignesSvc}</table>` : ''}
      ${k.retard.length ? `<p style="font-weight:700;margin:14px 0 4px;color:#B3261E">Tâches en retard</p><ul style="font-size:13px;margin:0;padding-left:18px">${k.retard.slice(0, 15).map(t => `<li>${esc(t.reference || '')} ${esc(t.titre)} — ${esc(t.assigne_a || '—')} (échéance ${fr(t.date_fin)})</li>`).join('')}${k.retard.length > 15 ? `<li>… et ${k.retard.length - 15} autres</li>` : ''}</ul>` : ''}
      <p style="font-size:12px;color:#5b6b7c;margin-top:14px">Pour le détail (Excel formaté, PDF, comparaison avec la période précédente), ouvrez la page <b>Rapports</b> de TECHPILOT.</p>`;
    try { await mail(u.email, `TECHPILOT : ${R.titre}`, page(R.titre, corps)); nbMails++; } catch (err) { ok = false; console.error('Rapport non envoyé à', u.email, err.message); }
  }
  if (ok && !DRY && dejaGardes) await post('alertes_envoyees', [{ cle: R.cle + ':ok' }], { Prefer: 'resolution=ignore-duplicates,return=minimal' });
  console.log('Rapport traité :', R.titre);
}
if (E.OUTBOX_FILE) (await import('node:fs')).writeFileSync(E.OUTBOX_FILE, JSON.stringify(outbox, null, 1));
if (echecs) process.exit(1);
