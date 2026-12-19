/**
 * The self-hosted LiveKit server (docker-compose service "livekit", wss://api.curevie.net/rtc).
 * Its API key and secret come from /opt/curevie-backend/.env.livekit (LIVEKIT_API_KEY, LIVEKIT_API_SECRET), never from
 * the database. A visitor's token lets them join one room with their microphone only; the voice worker is dispatched
 * by the token's room configuration, so the browser cannot start, choose or re-dispatch an agent itself.
 */
const jwt = require('jsonwebtoken');

const AGENT_NAME = 'curevie-voice';
const DEFAULT_PUBLIC_URL = 'wss://api.curevie.net';

function settings() {
  const apiKey = process.env.LIVEKIT_API_KEY || '';
  const apiSecret = process.env.LIVEKIT_API_SECRET || '';
  return {
    configured: Boolean(apiKey && apiSecret),
    apiKey,
    apiSecret,
    publicUrl: process.env.LIVEKIT_PUBLIC_URL || DEFAULT_PUBLIC_URL,
  };
}

/**
 * A join token for the visitor. `ttlSeconds` bounds when they can join; the worker ends the call at the session's
 * minute limit. The agent is dispatched with the session id as metadata (the worker claims it from the backend).
 */
function visitorToken({ room, identity, sessionId, ttlSeconds = 600 }) {
  const { configured, apiKey, apiSecret } = settings();
  if (!configured) throw new Error('LiveKit is not configured on this server');
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    {
      iss: apiKey,
      sub: identity,
      name: 'visitor',
      nbf: now - 5,
      exp: now + ttlSeconds,
      video: {
        room,
        roomJoin: true,
        canPublish: true,
        canSubscribe: true,
        // Needed for the page bridge (RPC between the worker and the page).
        canPublishData: true,
        canPublishSources: ['microphone'],
        canUpdateOwnMetadata: false,
      },
      roomConfig: {
        name: room,
        emptyTimeout: 60,
        departureTimeout: 20,
        maxParticipants: 3,
        agents: [{ agentName: AGENT_NAME, metadata: JSON.stringify({ session_id: sessionId }) }],
      },
    },
    apiSecret,
    { algorithm: 'HS256', noTimestamp: true }
  );
}

module.exports = { AGENT_NAME, settings, visitorToken };
