/**
 * Creates provider accounts from a list (R-017): the people who signed with Curevie in the owner's hiring system.
 *
 *   docker compose exec -T backend node config/tools/import_providers.js           < list.json   (shows the plan, writes nothing)
 *   docker compose exec -T backend node config/tools/import_providers.js --apply   < list.json   (creates the accounts)
 *
 * list.json:
 *   { "areas":     [{ "slug", "name_ar", "name_en", "city"?, "sort_order"? }],          new service areas, optional
 *     "providers": [{ "full_name", "email", "phone"?, "type", "gender"?, "area_slugs": [] }] }
 *
 * Rules:
 *   - Same checks as the admin's "new provider" form (createProviderSchema). Any invalid row or unknown area stops the
 *     whole run before anything is written.
 *   - An email that any account already uses (admin, provider or patient) is skipped: nothing about it is changed.
 *   - An area slug that already exists is left as it is.
 *   - With --apply everything happens in one transaction. Each new account gets a random password, generated here
 *     and printed once, next to its email. Passwords are stored only as bcrypt hashes: a lost one cannot be read back.
 */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const Joi = require('joi');
const pool = require('../db');
const ProviderRepository = require('../../repositories/ProviderRepository');
const { createProviderSchema } = require('../../utils/schemas');

const AREA_CACHE_KEY = 'areas:public';
const MAX_PROVIDERS = 500;

const areaSchema = Joi.object({
  slug: Joi.string().trim().lowercase().pattern(/^[a-z0-9_]{2,80}$/).required(),
  name_ar: Joi.string().trim().min(2).max(120).required(),
  name_en: Joi.string().trim().min(2).max(120).required(),
  city: Joi.string().trim().max(80).default('Amman'),
  sort_order: Joi.number().integer().min(0).max(10000).default(0),
});

const providerSchema = createProviderSchema.keys({
  area_ids: Joi.forbidden(),
  area_slugs: Joi.array().items(Joi.string().trim().lowercase().pattern(/^[a-z0-9_]{2,80}$/)).max(100).unique().default([]),
});

// No look-alike characters (0/O, 1/l/I), so a password can be read out or typed from a message.
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnpqrstuvwxyz';
const DIGIT = '23456789';

/** 12 characters with at least one capital, one small letter and one digit (the rule of every Curevie password). */
function generatePassword() {
  const pick = (alphabet) => alphabet[crypto.randomInt(alphabet.length)];
  const chars = [pick(UPPER), pick(LOWER), pick(DIGIT)];
  while (chars.length < 12) chars.push(pick(UPPER + LOWER + DIGIT));
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

class ImportError extends Error {}

function validate(schema, value, label) {
  const { error, value: clean } = schema.validate(value, { abortEarly: false, stripUnknown: false });
  if (error) throw new ImportError(`${label}: ${error.details.map((d) => d.message).join('; ')}`);
  return clean;
}

/**
 * Checks the list and, with `apply`, creates what is missing. Returns
 * `{ applied, areas: [{ slug, action: 'add'|'exists' }], providers: [{ email, full_name, type, area_slugs, action: 'create'|'skip', reason?, password? }] }`
 * (`password` only for accounts created by this call).
 */
async function importProviders(input, { apply = false } = {}) {
  if (!input || typeof input !== 'object' || !Array.isArray(input.providers)) {
    throw new ImportError('The list must be an object with a "providers" array');
  }
  if (input.providers.length > MAX_PROVIDERS) throw new ImportError(`At most ${MAX_PROVIDERS} providers per run`);

  const newAreas = (input.areas || []).map((area, i) => validate(areaSchema, area, `areas[${i}]`));
  const providers = input.providers.map((row, i) => {
    if (row && typeof row === 'object' && 'password' in row) {
      throw new ImportError(`providers[${i}] (${row.email}): passwords are generated here, the list must not carry one`);
    }
    // A placeholder that satisfies the password rule: the real one is generated at creation.
    const clean = validate(providerSchema, { ...row, password: 'Placeholder1' }, `providers[${i}] (${row && row.email})`);
    delete clean.password;
    return clean;
  });

  const emails = providers.map((p) => p.email);
  const repeated = emails.find((email, i) => emails.indexOf(email) !== i);
  if (repeated) throw new ImportError(`The list has ${repeated} twice`);

  const repo = new ProviderRepository(pool);
  const known = new Map((await pool.query('SELECT id, slug FROM areas')).rows.map((row) => [row.slug, row.id]));
  const areaPlan = newAreas.map((area) => ({ ...area, action: known.has(area.slug) ? 'exists' : 'add' }));
  const usable = new Set([...known.keys(), ...newAreas.map((area) => area.slug)]);
  for (const provider of providers) {
    const unknown = provider.area_slugs.filter((slug) => !usable.has(slug));
    if (unknown.length) throw new ImportError(`${provider.email}: unknown area(s) ${unknown.join(', ')}`);
  }

  const plan = [];
  for (const provider of providers) {
    const taken = await repo.emailExistsGlobal(provider.email);
    plan.push({ ...provider, action: taken ? 'skip' : 'create', ...(taken ? { reason: 'email already has an account' } : {}) });
  }

  const report = () => ({
    applied: apply,
    areas: areaPlan.map(({ slug, action }) => ({ slug, action })),
    providers: plan.map(({ email, full_name: fullName, type, area_slugs: slugs, action, reason, password, id }) => ({
      email, full_name: fullName, type, area_slugs: slugs, action, ...(reason ? { reason } : {}), ...(password ? { password } : {}), ...(id ? { id } : {}),
    })),
  });
  if (!apply) return report();

  await repo.withTransaction(async (client) => {
    for (const area of areaPlan) {
      if (area.action !== 'add') continue;
      const { rows } = await client.query(
        `INSERT INTO areas (slug, name_ar, name_en, city, sort_order) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (slug) DO NOTHING RETURNING id`,
        [area.slug, area.name_ar, area.name_en, area.city, area.sort_order]
      );
      if (rows[0]) known.set(area.slug, rows[0].id);
    }
    if (areaPlan.some((area) => area.action === 'add')) {
      // Ids of areas another run added in the meantime.
      for (const row of (await client.query('SELECT id, slug FROM areas')).rows) known.set(row.slug, row.id);
    }

    for (const provider of plan) {
      if (provider.action !== 'create') continue;
      // Checked again inside the transaction: the plan above was read before it started.
      if (await repo.emailExistsGlobal(provider.email, client)) {
        provider.action = 'skip';
        provider.reason = 'email already has an account';
        continue;
      }
      const password = generatePassword();
      const created = await repo.createProvider({
        full_name: provider.full_name,
        email: provider.email,
        hashedPassword: await bcrypt.hash(password, 12),
        phone: provider.phone,
        type: provider.type,
        gender: provider.gender,
        serves_children: provider.serves_children,
        serves_adults: provider.serves_adults,
      }, client);
      await repo.replaceAreas(created.id, provider.area_slugs.map((slug) => known.get(slug)), client);
      provider.id = created.id;
      provider.password = password;
    }
  });

  return report();
}

/** After a run that changed data: the audit trail, and the cached public list of areas. */
async function afterApply(result) {
  const { audit } = require('../../utils/logger');
  for (const provider of result.providers) {
    if (provider.action === 'create') {
      audit('PROVIDER_CREATED', { role: 'SYSTEM', targetId: provider.id, targetType: 'provider', details: 'config/tools/import_providers.js' });
    }
  }
  if (result.areas.some((area) => area.action === 'add')) {
    try {
      await require('../../utils/cache').del(AREA_CACHE_KEY);
    } catch (_) {
      // The cached list expires by itself within 10 minutes.
    }
  }
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let text = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { text += chunk; });
    process.stdin.on('end', () => resolve(text));
    process.stdin.on('error', reject);
  });
}

async function main() {
  const apply = process.argv.includes('--apply');
  let input;
  try {
    input = JSON.parse((await readStdin()).replace(/^\uFEFF/, ''));
  } catch (_) {
    throw new ImportError('The list on standard input is not valid JSON');
  }
  const result = await importProviders(input, { apply });
  if (apply) await afterApply(result);

  const out = (line = '') => process.stdout.write(`${line}\n`);
  out(apply ? '== DONE: the accounts below were created ==' : '== PLAN ONLY: nothing was written (run again with --apply) ==');
  for (const area of result.areas) out(`area  ${area.action === 'add' ? (apply ? 'added ' : 'to add') : 'exists'}  ${area.slug}`);
  out();
  for (const provider of result.providers) {
    if (provider.action === 'skip') {
      out(`SKIP    ${provider.email}  (${provider.reason})`);
    } else if (apply) {
      out(`CREATED ${provider.email}  password: ${provider.password}  [${provider.type}] ${provider.full_name}  areas: ${provider.area_slugs.join(', ') || '-'}`);
    } else {
      out(`create  ${provider.email}  [${provider.type}] ${provider.full_name}  areas: ${provider.area_slugs.join(', ') || '-'}`);
    }
  }
  const created = result.providers.filter((p) => p.action === 'create').length;
  out();
  out(`${apply ? 'created' : 'to create'}: ${created}, skipped: ${result.providers.length - created}`);
  if (apply && created) out('The passwords above are shown this once only. Copy them now.');
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      process.stderr.write(`${err instanceof ImportError ? `Refused: ${err.message}` : `Failed: ${err.message}`}\nNothing was written.\n`);
      process.exit(1);
    });
}

module.exports = { importProviders, generatePassword, ImportError };
