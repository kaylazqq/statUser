import assert from 'node:assert/strict';
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { configFromEnv, createServer } from '../src/server.js';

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

test('deployment verification binds the configured service origin and deployment identity', async () => {
  const folder = await mkdtemp(join(await realpath(tmpdir()), 'echo-topic-stat-probe-'));
  const receipt = '9'.repeat(64), challenge = 'a'.repeat(64), clientId = 'client-a', clientSecret = 'synthetic-client-secret';
  let matched = false, app;
  const platform = http.createServer(async (req, res) => {
    const body = new URLSearchParams(Buffer.concat(await Array.fromAsync(req)).toString());
    matched = req.method === 'POST' && req.url === '/api/v1/oauth/confirm-deployment' &&
      req.headers.authorization === 'Basic '+Buffer.from(clientId+':'+clientSecret).toString('base64') &&
      body.get('challenge') === challenge && body.get('service_origin') === 'https://api.stats.invalid';
    res.writeHead(matched ? 200 : 401, {'Content-Type':'application/json'}).end(JSON.stringify({receipt}));
  });
  try {
    platform.listen(0,'127.0.0.1'); await once(platform,'listening');
    const id=randomUUID();
    const config=configFromEnv({COLINK_ALLOW_INSECURE_ISSUER:'true',COLINK_ISSUER:`http://127.0.0.1:${platform.address().port}`,
      COLINK_HOST_ORIGIN:'https://host.invalid',COLINK_APP_ORIGIN:'https://stats.invalid',COLINK_SERVICE_ORIGIN:'https://api.stats.invalid',
      COLINK_STATE_FILE:join(folder,'state.enc'),COLINK_CREDENTIAL_KEY:randomBytes(32).toString('hex'),
      COLINK_APP_ID:'com.example.stats',COLINK_APP_INSTANCE_ID:id,COLINK_CLIENT_ID:clientId,
      COLINK_CLIENT_SECRET:clientSecret,COLINK_SIGNING_SECRET:'synthetic-legacy-signature'});
    assert.equal(config.sdk.deploymentId,id);
    app=await createServer({config}); app.listen(0,'127.0.0.1'); await once(app,'listening');
    const outcome=await fetch(`http://127.0.0.1:${app.address().port}/.well-known/colink-app?challenge=${challenge}`);
    assert.equal(outcome.status,200);
    assert.deepEqual(await outcome.json(),{receipt}); assert.ok(matched);
  } finally {
    if(app?.listening)await new Promise(resolve=>app.close(resolve));
    await app?.app.close(); if(platform.listening)await new Promise(resolve=>platform.close(resolve));
    const exact=await realpath(folder); assert.equal(dirname(exact),await realpath(tmpdir())); await rm(exact,{recursive:true,force:true});
  }
});

test('a connected page stays usable with the SDK automatic presentation contract', async () => {
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const importLine="import { connectPage, createPageClient } from '/colink-browser.mjs';";
  assert.equal(source.split(importLine).length,2);
  const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
  const elements=new Map(['status','stats','note','refresh','public-read','private-read'].map(id=>[id,{
    disabled:true,textContent:'',querySelectorAll:()=>[],
  }]));
  const document={getElementById:id=>elements.get(id),documentElement:{dataset:{}}};
  let readyCalls=0;
  const connection={ready:Promise.resolve({theme:'light',availableMethods:['view.ready']}),onThemeChange(){},
    async markPresentationReady(){readyCalls++;}};
  const run=new AsyncFunction('document','window','fetch','connectPage','createPageClient',source.replace(importLine,''));
  await run(document,{addEventListener(){}},async ()=>({ok:true,json:async()=>({hostOrigin:'https://host.invalid',issuer:'https://host.invalid'})}),
    ()=>connection,async opts=>{assert.equal(opts.connection,connection);return {};});
  assert.equal(elements.get('private-read').disabled,false);
  assert.match(elements.get('status').textContent,/^已连接/);
  assert.equal(readyCalls,0,'automatic presentation does not make a redundant host call');
});
