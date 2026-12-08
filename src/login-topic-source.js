import { createHash } from 'node:crypto';

const opaque = /^[A-Za-z0-9_-]{43}$/;
const keyOf = token => createHash('sha256').update(token).digest('hex');
// Routing information, NOT an authorization cache. Only private U reads may
// use it; no result is served unless *both* live platform reads succeed.
export function loginTopicSources({ now = Date.now, capacity = 2048 } = {}) {
  const rows = new Map();
  function remember(bytes) {
    if (typeof bytes !== 'string' || bytes.length > 65536) return;
    let reply;
    try { reply = JSON.parse(bytes); } catch { return; }
    const token = reply?.sessionToken, id = reply?.identity, source = id?.source;
    if (typeof token !== 'string' || !opaque.test(token)) return;
    const key = keyOf(token);
    rows.delete(key);
    const expires = Date.parse(id?.expiresAt);
    if (!Number.isFinite(expires) || expires <= now() || !Array.isArray(id?.scopes) ||
        !id.scopes.includes('messages:read') || !source || source.uiRequest ||
        typeof source.topicId !== 'string' || !source.topicId || typeof source.channelId !== 'string' || !source.channelId) return;
    if (rows.size >= capacity) rows.delete(rows.keys().next().value);
    rows.set(key, { topicId: source.topicId, channelId: source.channelId, expires });
  }
  return {
    // Observe only the SDK's completed login response, not request fields.
    // A changed/chunked SDK response simply misses and keeps online authentication.
    observeLoginResponse(res) {
      const write = res.write, end = res.end;
      let streamed = false;
      res.write = function (...args) { streamed = true; return write.apply(this, args); };
      res.end = function (...args) {
        res.write = write; res.end = end;
        if (!streamed && res.statusCode === 200) remember(args[0]);
        return end.apply(this, args);
      };
    },
    forPrivatePost(req, origin) {
      if (req.method !== 'POST' || req.headers.origin !== origin) return;
      const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '');
      if (!match) return;
      const key = keyOf(match[1]), row = rows.get(key);
      if (!row) return;
      if (now() >= row.expires) { rows.delete(key); return; }
      return { topicId: row.topicId, channelId: row.channelId };
    },
  };
}
