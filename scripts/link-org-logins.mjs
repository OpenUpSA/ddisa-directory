#!/usr/bin/env node
/**
 * Link organisation login emails from a CSV into Supabase — for each row:
 *   1. resolve the organisation in the directory (by organisation_id/slug,
 *      falling back to organisation_name — CSV slugs can differ from ours),
 *   2. find-or-create the auto-confirmed passwordless auth user for
 *      login_email (same GoTrue admin flow the /support-admin "Set login"
 *      action uses),
 *   3. set organisations.owner_id + organisations.owner_email.
 *
 * Usage:
 *   node scripts/link-org-logins.mjs "Cohort 1 Orgs - Org Details.csv" [--dry-run]
 *
 * Reads SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY from the environment or
 * from .env. Sends no email: it only pre-creates accounts and links them.
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { SupportDeskService } from '../server/lib/support-desk.mjs';

function loadEnv() {
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) return;
  const envPath = resolve(process.cwd(), '.env');
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!match) continue;
    const value = match[2].replace(/^["']|["']$/g, '');
    if (!(match[1] in process.env)) process.env[match[1]] = value;
  }
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const source = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (inQuotes) {
      if (char === '"') {
        if (source[i + 1] === '"') { field += '"'; i += 1; } else inQuotes = false;
      } else field += char;
    } else if (char === '"') inQuotes = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (char !== '\r') field += char;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ''));
}

const normalise = (value) => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');

loadEnv();
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required (env or .env).');
  process.exit(1);
}

const csvArg = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
const dryRun = process.argv.includes('--dry-run');
const csvPath = resolve(process.cwd(), csvArg || 'Cohort 1 Orgs - Org Details.csv');

const service = new SupportDeskService({
  root: process.cwd(),
  env: { ...process.env, SUPPORT_DESK_MODE: 'production' },
});

const csvRows = parseCsv(readFileSync(csvPath, 'utf8'));
const header = csvRows[0].map((cell) => cell.trim());
const col = (name) => header.indexOf(name);
const idx = {
  slug: col('organisation_id'),
  name: col('organisation_name'),
  email: col('login_email'),
  contact: col('contact_name'),
};
for (const key of Object.keys(idx)) {
  if (idx[key] < 0) { console.error(`CSV is missing the "${key}" column.`); process.exit(1); }
}

const orgs = await service.supabaseRequest(
  '/rest/v1/organisations?select=slug,name,owner_id,owner_email&order=name.asc',
);
const bySlug = new Map(orgs.map((o) => [o.slug, o]));
const byName = new Map(orgs.map((o) => [normalise(o.name), o]));

let existingUsers = [];
try {
  const response = await fetch(
    `${process.env.SUPABASE_URL}/auth/v1/admin/users?per_page=200`,
    { headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}` } },
  );
  if (response.ok) existingUsers = (await response.json()).users || [];
} catch { /* optional: only used for nicer dry-run output */ }
const userEmails = new Set(existingUsers.map((u) => String(u.email || '').toLowerCase()));

const seenEmails = new Map();
const results = { linked: 0, created: 0, dry: 0, missing: [], errors: [], dupEmails: [] };

for (const row of csvRows.slice(1)) {
  const csvSlug = (row[idx.slug] || '').trim();
  const csvName = (row[idx.name] || '').trim();
  const email = (row[idx.email] || '').trim();
  const label = csvSlug || csvName;

  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    results.errors.push(`${label}: missing or invalid login_email`);
    continue;
  }
  if (seenEmails.has(email)) {
    results.dupEmails.push(`${email} (also in ${seenEmails.get(email)})`);
  }
  seenEmails.set(email, label);

  const org = bySlug.get(csvSlug) || byName.get(normalise(csvName));
  if (!org) {
    results.missing.push(`${label} (${email})`);
    continue;
  }

  if (dryRun) {
    results.dry += 1;
    const willCreate = !userEmails.has(email.toLowerCase());
    console.log(`DRY  ${org.slug} ← ${email} (${willCreate ? 'would CREATE user' : 'existing user'})${org.owner_email ? ` [relinks ${org.owner_email}]` : ''}`);
    continue;
  }

  try {
    const outcome = await service.linkOrganisationOwner(org.slug, email);
    results.linked += 1;
    if (outcome.userCreated) results.created += 1;
    console.log(`OK   ${org.slug} ← ${email} (${outcome.userCreated ? 'user created' : 'existing user'})`);
  } catch (error) {
    results.errors.push(`${label}: ${error.message}`);
  }
}

console.log('\n--- summary ---');
console.log(`mode: ${dryRun ? 'DRY RUN' : 'APPLIED'}`);
console.log(`${dryRun ? 'would link' : 'linked'}: ${dryRun ? results.dry : results.linked}${dryRun ? '' : ` (users created: ${results.created})`}`);
if (results.missing.length) console.log(`org not found in directory: ${results.missing.length}\n  ${results.missing.join('\n  ')}`);
if (results.dupEmails.length) console.log(`duplicate emails: ${results.dupEmails.join(', ')}`);
if (results.errors.length) console.log(`errors: ${results.errors.length}\n  ${results.errors.join('\n  ')}`);
