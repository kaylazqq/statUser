import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { createServer } from '../src/server.js';

test('combined login and private stats: zero separate proofs, bound topic, live denial and closed-session denial', async t => {
  // Only seed an installation in an isolated SDK fixture; production uses SDK install/ready.
  const { openEncryptedStore } = await import(new URL('./src/shared/store.mjs', import.meta.resolve('@colink/app-sdk')));
  const dir = await mkdtemp(join(tmpdir(), 'statuser-inline-'));
  const cleanup=[];
  t.after(async()=>{try {for(const step of cleanup.reverse()) await step();} finally {await rm(dir,{recursive:true,force:true});}});
  const stateFile = join(dir,'state'), credentialKey = randomBytes(32).toString('hex');
  const iid = randomUUID(), uid = randomUUID(), tid = randomUUID(), cid = randomUUID();
  const store = openEncryptedStore(stateFile,credentialKey);
  store.data.oauthInstallations[iid] = { status:'ready', authorizationVersion:1, userId:uid, scope:'messages:read' }; store.persist(); store.close();
  const { publicKey, privateKey } = generateKeyPairSync('rsa',{modulusLength:2048});
  const clientId = 'stats-client', origin = 'https://stats.invalid', access = 'fixture-access', scope = 'openid profile messages:read';
  const random = () => randomBytes(32).toString('base64url'), hash = x => createHash('sha256').update(x).digest();
  const state = random(), nonce = random(), code = random(), verifier = random(), executionId = random();
  let issuer, revoked = false, proofs = 0, exchanges = 0;
  const reads = [];
  const platform = http.createServer(async (req,res) => {
    const path = new URL(req.url,'http://localhost').pathname;
    const reply = (body,status=200) => res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(body));
    if (path === '/api/v1/oauth/jwks') return reply({keys:[{...publicKey.export({format:'jwk'}), kid:'fixture',alg:'RS256',use:'sig'}]});
    if (path === '/api/v1/oauth/token') {
      exchanges++;
      const form = new URLSearchParams(Buffer.concat(await Array.fromAsync(req)).toString());
      if (form.get('code')!==code || form.get('code_verifier')!==verifier || req.headers['colink-include-page-proof']!=='1') return reply({error:'invalid_grant'},400);
      const now=Math.floor(Date.now()/1000), expiry=new Date((now+200)*1000).toISOString();
      const parts=[{alg:'RS256',kid:'fixture'}, {iss:issuer,aud:clientId,sub:uid,installation_id:iid,authorization_version:1,nonce,
        exp:now+200,iat:now,at_hash:hash(access).subarray(0,16).toString('base64url')}].map(x=>Buffer.from(JSON.stringify(x)).toString('base64url')).join('.');
      return reply({token_type:'Bearer',access_token:access,refresh_token:'fixture-refresh',expires_in:200,scope,executionId,executionExpiresAt:expiry,
        id_token:parts+'.'+sign('RSA-SHA256',Buffer.from(parts),privateKey).toString('base64url'),
        pageProof:{userId:uid,installationId:iid,pageSessionId:'test-page',authorizationVersion:1,userScopes:['messages:read'],
          expiresAt:expiry,uiSessionExpiresAt:expiry,source:{projectId:randomUUID(),channelId:cid,topicId:tid}}});
    }
    if (path.endsWith('/session-validations')) { proofs++; return reply({code:'UNAUTHORIZED'},401); }
    if (path.startsWith('/api/v1/topics/'+tid+'/') && req.method==='GET' && req.headers.authorization==='Bearer '+access) {
      reads.push(path.split('/').pop());
      if (revoked) return reply({code:'ACCESS_DENIED'},403);
      return reply({items:path.endsWith('/participants')?[{userId:uid,displayName:'test',username:'test'}]:
        [{id:'m1',revision:1,senderKind:'human',senderName:'test',text:'fixture',truncated:false,attachments:[],createdAt:new Date().toISOString()}],hasMore:false,nextCursor:null});
    }
    return reply({code:'NOT_FOUND'},404);
  });
  platform.listen(0,'127.0.0.1'); await once(platform,'listening'); issuer='http://127.0.0.1:'+platform.address().port;
  cleanup.push(()=>{platform.closeAllConnections();platform.close();});
  const app=await createServer({config:{sdk:{issuer,appId:'stats-app',clientId,clientSecret:'synthetic-secret',allowInsecureIssuer:true},
    stateFile,credentialKey,hostOrigin:'https://host.invalid',publicOrigin:origin,validateReadsInRequest:true,maxStatsConcurrency:4}});
  app.listen(0,'127.0.0.1'); await once(app,'listening');
  cleanup.push(async()=>{app.closeAllConnections();app.close();await app.app.close();});
  const post=async (route,body,token) => {
    const r=await fetch('http://127.0.0.1:'+app.address().port+route,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',
      'X-CoLink-Page-Transaction':'v1',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body)});
    return {status:r.status,value:await r.json()};
  };
  const start=await post('/colink/page/login/start',{state,nonce,codeChallenge:hash(verifier).toString('base64url'),scopeMode:'manifest'});
  assert.equal(start.status,200, start.value.code);
  const login=await post('/colink/page/login/complete',{transaction:start.value.transaction,state,issuer,code,codeVerifier:verifier,executionId});
  assert.equal(login.status,200,login.value.code); assert.equal(exchanges,1); assert.equal(proofs,0);
  const stats=()=>post('/api/v1/topic-stats?mode=private&topicId=not-this-topic',{topicId:'not-this-topic'},login.value.sessionToken);
  const result=await stats(); assert.equal(result.status,200,result.value.code);
  assert.deepEqual([result.value.topicId,result.value.humanMemberCount,result.value.messageCount],[tid,1,1]);
  assert.deepEqual([...reads].sort(),['messages','participants']); assert.equal(proofs,0);
  const unauth=await post('/api/v1/topic-stats?mode=private',{},random());
  assert.equal(unauth.status,401); assert.equal(reads.length,2);
  const foreign=await fetch('http://127.0.0.1:'+app.address().port+'/api/v1/topic-stats?mode=private',
    {method:'POST',headers:{Origin:'https://foreign.invalid',Authorization:'Bearer '+login.value.sessionToken},body:'{}'});
  assert.equal(foreign.status,403); assert.equal(reads.length,2);
  revoked=true; assert.equal((await stats()).status,403); assert.equal(proofs,0);
  assert.equal((await post('/colink/page/logout',{},login.value.sessionToken)).status,200);
  const n=reads.length; assert.equal((await stats()).status,401); assert.equal(reads.length,n);
});
