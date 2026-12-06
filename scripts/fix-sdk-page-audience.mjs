// Temporary, hash-pinned compatibility repair for SDK 0.41.11 in this App.
// Use the same OAuth client ID for the ID-token audience and the token request.
// All JWT issuer, signature, nonce, expiry and at_hash verification stays intact.
import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';

const entry = new URL(import.meta.resolve('@colink/app-sdk'));
const source = new URL('./src/pages/page-sessions.mjs', entry);
const originalHash = 'b0d262cc507da0e65dd26b851f5c084c47ce0d526bf0499dd87139314fb09727';
const original = 'clientId: config.appId, expectedNonce: live.nonce, accessToken: value.access_token, nowMs: now()';
const corrected = 'clientId: config.clientId ?? config.appId, expectedNonce: live.nonce, accessToken: value.access_token, nowMs: now()';
const installed = JSON.parse(await readFile(new URL('package.json',entry),'utf8'));
if (installed.name !== '@colink/app-sdk' || installed.version !== '0.41.11') throw Error('Re-evaluate the temporary SDK audience patch for the new package');
const current=await readFile(source,'utf8');
const digest=s=>createHash('sha256').update(s).digest('hex');
if (current.split(corrected).length===2 && digest(current.replace(corrected,original))===originalHash) {
  console.log('SDK page audience patch: already verified');
} else {
  if (digest(current)!==originalHash || current.split(original).length!==2) throw Error('Unexpected SDK verifier source');
  await writeFile(source,current.replace(original,corrected));
  console.log('SDK page audience patch: exact change applied and verified');
}
