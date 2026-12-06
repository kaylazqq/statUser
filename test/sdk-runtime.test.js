import assert from 'node:assert/strict';
import { createCipheriv, createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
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
    assert.notEqual(manifest.autoAuthorize, false);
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

test('a connected page displays statistics once without a second click or explicit authorization', async () => {
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const importLine="import { connectPage, createPageClient } from '/colink-browser.mjs';";
  assert.equal(source.split(importLine).length,2);
  const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
  const elements=new Map(['status','stats','note','refresh','human-members','agents','messages','human-messages','agent-messages'].map(id=>[id,{
    disabled:true,textContent:'',querySelectorAll:()=>[],
  }]));
  const document={getElementById:id=>elements.get(id),documentElement:{dataset:{}}};
  let readyCalls=0, statsCalls=0;
  const connection={ready:Promise.resolve({theme:'light',availableMethods:['host.loginWithManifest']}),onThemeChange(){},
    async markPresentationReady(){readyCalls++;}};
  const run=new AsyncFunction('document','window','fetch','connectPage','createPageClient',source.replace(importLine,''));
  await run(document,{addEventListener(){}},async ()=>({ok:true,json:async()=>({hostOrigin:'https://host.invalid',issuer:'https://host.invalid'})}),
    ()=>connection,async opts=>{
      assert.equal(opts.connection,connection);
      return { async requestBackend(request) {
        statsCalls++;
        assert.deepEqual(request,{path:'/api/v1/topic-stats',method:'POST',query:{mode:'private'},body:{}});
        return {readMode:'private',computedAt:'2026-12-06T00:00:00Z',humanMemberCount:2,speakingAgentCount:0,
          messageCount:2,humanMessageCount:2,agentMessageCount:0};
      }};
    });
  assert.equal(statsCalls,1);
  assert.equal(elements.get('stats').hidden,false);
  assert.equal(elements.get('messages').textContent,2);
  assert.equal(elements.get('refresh').disabled,false);
  assert.match(elements.get('status').textContent,/^更新于/);
  assert.equal(readyCalls,0,'automatic presentation does not make a redundant host call');
  connection.ready=Promise.resolve({theme:'light',availableMethods:['host.login']});
  await run(document,{addEventListener(){}},async ()=>({ok:true,json:async()=>({issuer:'https://host.invalid'})}),
    ()=>connection,async ()=>assert.fail('legacy host must not silently fall back'));
  assert.match(elements.get('status').textContent,/未启用自动授权/);
});

test('page login accepts only the registered OAuth audience and still checks nonce, signature and live binding', async () => {
  const folder=await mkdtemp(join(await realpath(tmpdir()),'echo-topic-stat-audience-'));
  const key=generateKeyPairSync('rsa',{modulusLength:2048});
  const jwk={...key.publicKey.export({format:'jwk'}),kid:'audience-test',use:'sig',alg:'RS256'};
  const appId='com.example.stats',clientId='oauth-client-distinct',access='synthetic-page-access',appOrigin='https://stats.invalid';
  const encode=v=>Buffer.from(JSON.stringify(v)).toString('base64url');
  const random=()=>randomBytes(32).toString('base64url');
  let issuer,mode,nonce,proofs=0,app;
  const platform=http.createServer((req,res)=>{
    req.resume();
    if(req.url==='/api/v1/oauth/token') {
      const now=Math.floor(Date.now()/1000);
      const claims={iss:issuer,aud:mode==='app-id'?appId:clientId,sub:randomUUID(),installation_id:randomUUID(),authorization_version:1,
        nonce:mode==='wrong-nonce'?random():nonce,iat:now,exp:now+180,at_hash:createHash('sha256').update(access).digest().subarray(0,16).toString('base64url')};
      const part=encode({alg:'RS256',kid:jwk.kid})+'.'+encode(claims);
      const signature=sign('RSA-SHA256',Buffer.from(part+(mode==='bad-signature'?'changed':'')),key.privateKey).toString('base64url');
      res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({token_type:'Bearer',access_token:access,refresh_token:'synthetic-refresh',expires_in:180,scope:'openid profile',id_token:part+'.'+signature}));
    }else if(req.url==='/api/v1/oauth/jwks')res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({keys:[jwk]}));
    else if(req.url==='/api/v1/extensions/session-validations'){proofs++;res.writeHead(200,{'Content-Type':'application/json'}).end('{}');}
    else res.writeHead(404).end();
  });
  try {
    platform.listen(0,'127.0.0.1');await once(platform,'listening');issuer='http://127.0.0.1:'+platform.address().port;
    app=await createServer({config:{hostOrigin:'https://host.invalid',publicOrigin:appOrigin,maxStatsConcurrency:32,
      stateFile:join(folder,'state'),credentialKey:randomBytes(32).toString('hex'),sdk:{issuer,appId,clientId,
        allowInsecureIssuer:true,clientSecret:'synthetic-client-secret'}}});
    app.listen(0,'127.0.0.1');await once(app,'listening');
    const origin='http://127.0.0.1:'+app.address().port;
    const post=async (action,body)=>{
      const r=await fetch(origin+'/colink/page/login/'+action,{method:'POST',headers:{Origin:appOrigin,'Content-Type':'application/json'},body:JSON.stringify(body)});
      return {http:r.status,...await r.json()};
    };
    for (const scenario of ['app-id','wrong-nonce','bad-signature','correct']) {
      mode=scenario;nonce=random();const state=random(),codeVerifier=random();
      const start=await post('start',{state,nonce,codeChallenge:createHash('sha256').update(codeVerifier).digest('base64url')});
      assert.equal(start.http,200);
      const done=await post('complete',{transaction:start.transaction,state,issuer,code:random(),codeVerifier});
      assert.equal(done.http,401);
      // With the real OAuth client audience, JWT verification passes but the
      // intentionally invalid response from live-session validation still fails.
      assert.equal(done.code,scenario==='correct'?'PAGE_BINDING_INVALID':'PAGE_IDENTITY_INVALID');
      assert.equal(proofs,scenario==='correct'?1:0);
    }
  } finally {
    if(app?.listening)await new Promise(resolve=>app.close(resolve));await app?.app.close();
    if(platform.listening)await new Promise(resolve=>platform.close(resolve));
    const exact=await realpath(folder);assert.equal(dirname(exact),await realpath(tmpdir()));await rm(exact,{recursive:true,force:true});
  }
});
