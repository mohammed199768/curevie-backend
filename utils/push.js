/**
 * Web push: a notification on the user's devices even when the site is closed (admin panel installed as an app,
 * or the browser running in the background).
 *   VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY  generate once: npx web-push generate-vapid-keys
 *   VAPID_SUBJECT                         mailto: or https: contact for the push services (default the site URL)
 * Without the keys push is off and everything else works as before.
 */
const webpush = require('web-push');
const pool = require('../config/db');
const { logger } = require('./logger');

const TTL_SECONDS = 24 * 60 * 60; // undelivered pushes are dropped after a day
const MAX_TEXT = 300; // push services accept at most 4 KB per message

const configured = () => Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
const publicKey = () => (configured() ? process.env.VAPID_PUBLIC_KEY : null);

let vapidSet = false;
function ensureVapid() {
  if (vapidSet) return;
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || process.env.FRONTEND_URL || 'https://www.curevie.net',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
  vapidSet = true;
}

/** Saves (or moves to this user) one device subscription. */
async function subscribe(user, subscription, userAgent) {
  await pool.query(
    `INSERT INTO push_subscriptions (user_id, user_role, endpoint, p256dh, auth, user_agent)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (endpoint) DO UPDATE
       SET user_id = EXCLUDED.user_id, user_role = EXCLUDED.user_role, p256dh = EXCLUDED.p256dh,
           auth = EXCLUDED.auth, user_agent = EXCLUDED.user_agent`,
    [user.id, user.role, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth,
      userAgent ? String(userAgent).slice(0, 200) : null]
  );
}

async function unsubscribe(user, endpoint) {
  await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2', [endpoint, user.id]);
}

/** Where a click on the notification opens (admin panel paths; the panel adds its language prefix). */
function urlFor(data = {}) {
  if (data.case_id) return `/cases/${data.case_id}`;
  if (data.contact_message_id) return '/contact';
  return '/notifications';
}

const trim = (value) => String(value || '').slice(0, MAX_TEXT);

/**
 * Sends each notification to every device of its recipient. One query loads all subscriptions, one removes the
 * expired ones (404/410) and one records the successes, whatever the number of recipients.
 * @param {Array<{ userId, userRole, type, title, body, data }>} notifications
 * @returns {Promise<{ sent: number, removed: number }>}
 */
async function sendToRecipients(notifications) {
  if (!configured() || !notifications.length) return { sent: 0, removed: 0 };
  ensureVapid();

  const byUser = new Map();
  for (const n of notifications) byUser.set(`${n.userRole}:${n.userId}`, n);
  const { rows: subscriptions } = await pool.query(
    'SELECT id, user_id, user_role, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ANY($1::uuid[])',
    [[...new Set(notifications.map((n) => n.userId))]]
  );

  const sends = subscriptions
    .map((sub) => ({ sub, n: byUser.get(`${sub.user_role}:${sub.user_id}`) }))
    .filter(({ n }) => n);
  const results = await Promise.allSettled(sends.map(({ sub, n }) => webpush.sendNotification(
    { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
    JSON.stringify({ title: trim(n.title), body: trim(n.body), url: urlFor(n.data), tag: n.type || 'curevie' }),
    { TTL: TTL_SECONDS, urgency: 'high' }
  )));

  const gone = [];
  const delivered = [];
  results.forEach((result, i) => {
    const { sub } = sends[i];
    if (result.status === 'fulfilled') delivered.push(sub.id);
    else if ([404, 410].includes(result.reason?.statusCode)) gone.push(sub.id);
    else logger.warn('PUSH_FAILED', { status: result.reason?.statusCode, message: result.reason?.message });
  });
  await Promise.all([
    gone.length && pool.query('DELETE FROM push_subscriptions WHERE id = ANY($1::uuid[])', [gone]),
    delivered.length && pool.query('UPDATE push_subscriptions SET last_success_at = NOW() WHERE id = ANY($1::uuid[])', [delivered]),
  ]);
  return { sent: delivered.length, removed: gone.length };
}

module.exports = { configured, publicKey, subscribe, unsubscribe, sendToRecipients };
