import test from 'node:test';
import assert from 'node:assert/strict';
import {renewSession,type Session} from '../src/chatgpt/cli.js';
const saved:Session={clientId:'issued-client',subject:'account',accessToken:'old-access',refreshToken:'old-refresh',idToken:'validated-id',scopes:['chatgpt.tokens.use.direct'],expiresAt:1000};
test('renewal uses the issued registration and rotates tokens without changing identity',async()=>{
 let calls=0;
 const result=await renewSession(saved,async(url,init)=>{
  calls++;assert.equal(url,'https://auth.openai.com/api/accounts/oauth/token');
  const body=init!.body as URLSearchParams;
  assert.equal(body.get('grant_type'),'refresh_token');assert.equal(body.get('client_id'),'issued-client');assert.equal(body.get('refresh_token'),'old-refresh');assert.equal(body.has('scope'),false);
  return {access_token:'new-access',refresh_token:'new-refresh',token_type:'Bearer',expires_in:3600};
 },2000);
 assert.equal(calls,1);assert.equal(result.refreshToken,'new-refresh');assert.equal(result.subject,'account');assert.equal(result.idToken,'validated-id');assert.equal(result.expiresAt,3602000);assert.equal(saved.accessToken,'old-access');
});
test('fresh sessions, cooldowns, and revoked sessions do not send refresh requests',async()=>{
 const never=async()=>{throw Error('must not send');};
 assert.equal(await renewSession({...saved,expiresAt:999999},never,0).then(s=>s.accessToken),'old-access');
 await assert.rejects(renewSession({...saved,refreshBlocked:true},never,2000),/sign-in/);
 await assert.rejects(renewSession({...saved,refreshRetryAt:5000},never,2000),/temporarily/);
});
test('optional refresh token is preserved; malformed response cannot replace stored tokens',async()=>{
 const result=await renewSession(saved,async()=>({access_token:'new',token_type:'bearer',expires_in:3600}),2000);
 assert.equal(result.refreshToken,'old-refresh');
 await assert.rejects(renewSession(saved,async()=>({access_token:'new',token_type:'bearer',expires_in:-1}),2000),/Invalid/);
 assert.equal(saved.accessToken,'old-access');
});
