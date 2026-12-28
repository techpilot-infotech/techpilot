// TECHPILOT : sauvegarde hebdomadaire envoyée par e-mail au(x) DT (fichier .json.gz en pièce jointe)
// IMPORTANT : le dépôt GitHub est public, la sauvegarde n'y est JAMAIS enregistrée : elle part uniquement par e-mail.
// Variables : SUPABASE_URL, SUPABASE_SERVICE_KEY, SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM — Options : DRY_RUN=1, OUTBOX_FILE
import zlib from 'node:zlib';
import fs from 'node:fs';
const E = process.env;
const BASE = (E.SUPABASE_URL || '').replace(/\/$/, ''), KEY = E.SUPABASE_SERVICE_KEY || '', DRY = E.DRY_RUN === '1';
if (!BASE || !KEY) { console.error('SUPABASE_URL et SUPABASE_SERVICE_KEY sont obligatoires'); process.exit(1); }
const H = { apikey: KEY, ...(KEY.startsWith('sb_') ? {} : { Authorization: 'Bearer ' + KEY }) };
async function get(t) {
  const out = []; let from = 0;
  for (;;) {
    const r = await fetch(`${BASE}/rest/v1/${t}?select=*`, { headers: { ...H, Range: `${from}-${from + 999}`, 'Range-Unit': 'items' } });
    if (!r.ok) { if (r.status === 404 || r.status === 400) return null; throw new Error(`${t}: HTTP ${r.status} ${await r.text()}`); }
    const rows = await r.json(); out.push(...rows);
    if (rows.length < 1000) return out; from += 1000;
  }
}
const TABLES = ['utilisateurs', 'services', 'taches', 'depenses', 'equipements', 'fournisseurs', 'plans_preventifs',
  'documents_equipement', 'evaluations_fournisseurs', 'journal_modifications', 'notifications', 'commentaires'];
const dump = { date: new Date().toISOString(), tables: {} }, resume = [];
for (const t of TABLES) {
  const rows = await get(t);
  if (rows === null) { resume.push(`${t} : absente (ignorée)`); continue; }
  dump.tables[t] = rows; resume.push(`${t} : ${rows.length} ligne(s)`);
}
const gz = zlib.gzipSync(Buffer.from(JSON.stringify(dump)));
const jour = new Date(Date.now() + 3600e3).toISOString().slice(0, 10);
const nomFichier = `TECHPILOT_sauvegarde_${jour}.json.gz`;
console.log(resume.join('\n')); console.log(`Fichier : ${nomFichier} (${Math.round(gz.length / 1024)} Ko)`);
const users = await get('utilisateurs');
const dest = (users || []).filter(u => u.role === 'DT' && u.actif !== false && u.email).map(u => u.email);
if (!dest.length) { console.error('Aucun DT actif avec e-mail : sauvegarde non envoyée'); process.exit(1); }
const html = `<p>Sauvegarde hebdomadaire de TECHPILOT du ${jour}.</p><ul>${resume.map(x => `<li>${x}</li>`).join('')}</ul>
<p>Conservez ce fichier en lieu sûr (il contient les données de l'entreprise). En cas de besoin, il se lit avec n'importe quel outil capable d'ouvrir le format JSON compressé (.gz).</p>`;
const subject = `TECHPILOT — sauvegarde du ${jour}`;
if (E.OUTBOX_FILE) fs.writeFileSync(E.OUTBOX_FILE, JSON.stringify({ to: dest, subject, fichier: nomFichier, octets: gz.length, resume }, null, 1));
if (DRY) { console.log(`[TEST] non envoyé à : ${dest.join(', ')}`); process.exit(0); }
const nm = (await import('nodemailer')).default;
const transport = nm.createTransport({ host: E.SMTP_HOST, port: +(E.SMTP_PORT || 587), secure: +(E.SMTP_PORT || 587) === 465, auth: E.SMTP_USER ? { user: E.SMTP_USER, pass: E.SMTP_PASS } : undefined });
await transport.sendMail({ from: E.MAIL_FROM || E.SMTP_USER, to: dest.join(','), subject, html, attachments: [{ filename: nomFichier, content: gz }] });
console.log('Sauvegarde envoyée à : ' + dest.join(', '));
