import assert from 'node:assert/strict';
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createServer } from '../src/server.js';

test('old SDK state remains intact while a fresh state file serves current App/User scope declarations', async () => {
  const temp = await realpath(tmpdir());
  const folder = await mkdtemp(join(temp, 'echo-topic-stat-sdk-'));
  const file = join(folder, 'state');
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from('colink-agent-state-v1'));
  const previous = Buffer.concat([nonce,
    cipher.update(JSON.stringify({ format: 2, events: {}, sessions: {}, oauthInstallations: {}, oauthUserExecutions: {} })),
    cipher.final(), cipher.getAuthTag()]).toString('base64');
  let server;
  try {
    await writeFile(file, previous, { mode: 0o600 });
    const config = {
      hostOrigin: 'https://host.invalid', publicOrigin: 'https://stats.invalid', maxStatsConcurrency: 32,
      stateFile: file, credentialKey: key.toString('hex'),
      sdk: { issuer: 'https://host.invalid', appId: 'com.example.echostats', appInstanceId: randomUUID(),
        clientId: randomUUID(), clientSecret: randomBytes(32).toString('base64url'),
        signingSecret: randomBytes(32).toString('base64url') },
    };
    await assert.rejects(createServer({ config }), /Unsupported state format/);
    assert.equal(await readFile(file, 'utf8'), previous, 'unsupported existing state must not be reset');
    server = await createServer({
      config: {
        ...config, stateFile: join(folder, 'state-v3'),
      },
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    assert.equal((await fetch(url + '/healthz')).status, 200);
    const manifest = await (await fetch(url + '/manifest.json')).json();
    assert.deepEqual(manifest.permissions, { app: ['messages:read'], user: ['messages:read'] });
    assert.equal(manifest.entries[0].entryId, 'topic-participant-stats');
    const result = await fetch(url + '/api/v1/topic-stats?mode=private', { method: 'POST', body: '{}',
      headers: { Origin: 'https://stats.invalid', 'Content-Type': 'application/json' } });
    assert.equal(result.status, 401);
    assert.equal(await readFile(file, 'utf8'), previous);
  } finally {
    if (server?.listening) await new Promise((ok, fail) => server.close(error => error ? fail(error) : ok()));
    await server?.app.close();
    const exact = await realpath(folder);
    assert.equal(dirname(exact), temp);
    await rm(exact, { recursive: true, force: true });
  }
});
