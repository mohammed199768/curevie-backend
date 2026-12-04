/**
 * The official WhatsApp account (Meta WhatsApp Cloud). The admin enters the phone number id and a permanent
 * access token; the token is stored sealed (secrets.js). Messages to people who have not written in the last
 * 24 hours must use templates approved by Meta, so both messages use templates:
 *   code  (AUTHENTICATION): {{1}} = the code, plus the copy-code button
 *   order (UTILITY):        {{1}} = order number, {{2}} = tracking link
 * Template names and language are editable by the admin (defaults below). The texts to submit to Meta are in
 * curevie-docs/plans/r006-whatsapp-and-admin-redesign.md.
 *
 * Older deployments may still set WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID in the environment; those are
 * used only when nothing was saved from the admin.
 */
const pool = require('../../config/db');
const { logger } = require('../logger');
const secrets = require('./secrets');

const GRAPH_API = 'https://graph.facebook.com/v21.0';
const TIMEOUT_MS = 8000;
// template_admin: the alert to the admin's own number (not editable from the admin; submit it to Meta with this name).
const DEFAULTS = {
  template_code: 'curevie_code',
  template_order: 'curevie_order_received',
  template_admin: 'curevie_admin_alert',
  language: 'ar',
};

let cache = null; // { status, phone_number, account_name, config, last_error } from whatsapp_channels

async function load() {
  const { rows } = await pool.query(
    "SELECT status, phone_number, account_name, config, last_error FROM whatsapp_channels WHERE provider = 'OFFICIAL'"
  );
  cache = rows[0] || null;
  return cache;
}

/** Credentials in use: the admin's saved account, else the old environment variables. */
function credentials() {
  const config = cache?.config || {};
  const token = secrets.open(config.access_token);
  if (cache?.status === 'CONNECTED' && config.phone_number_id && token) {
    return { phoneNumberId: config.phone_number_id, token, ...DEFAULTS, ...pick(config) };
  }
  if (process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID) {
    return {
      phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID,
      token: process.env.WHATSAPP_TOKEN,
      template_code: process.env.WHATSAPP_TEMPLATE_CODE || DEFAULTS.template_code,
      template_order: process.env.WHATSAPP_TEMPLATE_TRACKING || DEFAULTS.template_order,
      template_admin: DEFAULTS.template_admin,
      language: process.env.WHATSAPP_TEMPLATE_LANG || DEFAULTS.language,
    };
  }
  return null;
}

function pick(config) {
  const out = {};
  for (const key of ['template_code', 'template_order', 'language']) if (config[key]) out[key] = config[key];
  return out;
}

const isConnected = () => Boolean(credentials());

async function graph(method, url, token, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Checks the details with Meta, then saves them. The token may be omitted when one is already saved.
 * @returns the public status
 */
async function connect({ phone_number_id: phoneNumberId, access_token: accessToken, waba_id: wabaId, template_code: templateCode,
  template_order: templateOrder, language }) {
  await load();
  const current = cache?.config || {};
  const token = accessToken || secrets.open(current.access_token);
  if (!token) {
    const err = new Error('The access token is required');
    err.code = 'TOKEN_REQUIRED';
    throw err;
  }
  let verified;
  try {
    verified = await graph('GET', `${GRAPH_API}/${encodeURIComponent(phoneNumberId)}?fields=display_phone_number,verified_name`, token);
  } catch (err) {
    const error = new Error(`Meta refused these details: ${err.message}`);
    error.code = 'OFFICIAL_REJECTED';
    throw error;
  }
  const config = {
    phone_number_id: phoneNumberId,
    waba_id: wabaId || null,
    access_token: accessToken ? secrets.seal(accessToken) : current.access_token,
    template_code: templateCode || DEFAULTS.template_code,
    template_order: templateOrder || DEFAULTS.template_order,
    language: language || DEFAULTS.language,
  };
  await pool.query(
    `UPDATE whatsapp_channels
     SET status = 'CONNECTED', phone_number = $1, account_name = $2, config = $3::jsonb, last_error = NULL,
         last_connected_at = NOW(), updated_at = NOW()
     WHERE provider = 'OFFICIAL'`,
    [verified.display_phone_number || null, verified.verified_name || null, JSON.stringify(config)]
  );
  await load();
  return status();
}

async function disconnect() {
  await pool.query(
    `UPDATE whatsapp_channels SET status = 'DISCONNECTED', phone_number = NULL, account_name = NULL,
       config = '{}'::jsonb, last_error = NULL, updated_at = NOW()
     WHERE provider = 'OFFICIAL'`
  );
  await load();
  return status();
}

function status() {
  const config = cache?.config || {};
  const fromEnv = !(cache?.status === 'CONNECTED') && Boolean(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID);
  return {
    status: isConnected() ? 'CONNECTED' : (cache?.status === 'ERROR' ? 'ERROR' : 'DISCONNECTED'),
    phone_number: cache?.phone_number || null,
    account_name: cache?.account_name || null,
    phone_number_id: config.phone_number_id || (fromEnv ? process.env.WHATSAPP_PHONE_NUMBER_ID : null),
    waba_id: config.waba_id || null,
    has_token: Boolean(config.access_token) || fromEnv,
    template_code: config.template_code || DEFAULTS.template_code,
    template_order: config.template_order || DEFAULTS.template_order,
    language: config.language || DEFAULTS.language,
    from_environment: fromEnv,
    last_error: cache?.last_error || null,
  };
}

// Body parameters of each message's template, in template order.
const BODY_PARAMS = {
  ORDER_TRACKING: (params) => [`#${params.reference}`, params.link],
  ADMIN_ALERT: (params) => [params.name, params.phone],
};
const TEMPLATE_NAME = { ORDER_TRACKING: 'template_order', ADMIN_ALERT: 'template_admin' };

function templatePayload(to, kind, params, creds) {
  const language = { code: creds.language };
  if (kind === 'PHONE_CODE') {
    // Authentication templates take the code in the body and in the copy-code button.
    return {
      messaging_product: 'whatsapp',
      to,
      type: 'template',
      template: {
        name: creds.template_code,
        language,
        components: [
          { type: 'body', parameters: [{ type: 'text', text: params.code }] },
          { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: params.code }] },
        ],
      },
    };
  }
  if (!BODY_PARAMS[kind]) throw new Error(`UNKNOWN_MESSAGE_KIND ${kind}`);
  return {
    messaging_product: 'whatsapp',
    to,
    type: 'template',
    template: {
      name: creds[TEMPLATE_NAME[kind]],
      language,
      components: [{
        type: 'body',
        parameters: BODY_PARAMS[kind](params).map((text) => ({ type: 'text', text: String(text) })),
      }],
    },
  };
}

/** Sends a template message; returns Meta's message id. */
async function send(kind, digits, params) {
  const creds = credentials();
  if (!creds) throw new Error('NOT_CONNECTED');
  const data = await graph('POST', `${GRAPH_API}/${creds.phoneNumberId}/messages`, creds.token, templatePayload(digits, kind, params, creds));
  return data?.messages?.[0]?.id || null;
}

async function init() {
  try {
    await load();
  } catch (err) {
    logger.warn('WHATSAPP_OFFICIAL_LOAD_FAILED', { message: err.message });
  }
}

module.exports = { init, load, connect, disconnect, status, isConnected, send, DEFAULTS };
