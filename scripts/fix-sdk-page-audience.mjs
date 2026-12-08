// Temporary, hash-pinned compatibility repair for SDK 0.42.10 in this App.
// Use the same OAuth client ID for the ID-token audience and the token request.
// All JWT issuer, signature, nonce, expiry and at_hash verification stays intact.
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';

const entry = new URL(import.meta.resolve('@colink/app-sdk'));
const source = new URL('./src/pages/page-sessions.mjs', entry);
const originalHash = '1c115d801faf7a99336dc216fb44f7ce6dcf9664f686044cea51cfade2a1e46e';
const original = 'clientId: config.appId, expectedNonce: live.nonce, accessToken: value.access_token, nowMs: now()';
const corrected = 'clientId: config.clientId ?? config.appId, expectedNonce: live.nonce, accessToken: value.access_token, nowMs: now()';
const installed = JSON.parse(await readFile(new URL('package.json',entry),'utf8'));
if (installed.name !== '@colink/app-sdk' || installed.version !== '0.42.10') throw Error('Re-evaluate the temporary SDK audience patch for the new package');
const current=await readFile(source,'utf8');
const digest=s=>createHash('sha256').update(s).digest('hex');
if (current.split(corrected).length===2 && digest(current.replace(corrected,original))===originalHash) {
  console.log('SDK page audience patch: already verified');
} else {
  if (digest(current)!==originalHash || current.split(original).length!==2) throw Error('Unexpected SDK verifier source');
  await writeFile(source,current.replace(original,corrected));
  console.log('SDK page audience patch: exact change applied and verified');
}
