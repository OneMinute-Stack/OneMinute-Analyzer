import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {removeSavedConnection,type Session} from '../src/chatgpt/cli.js';
const session=(clientId:string):Session=>({clientId,subject:'subject',accessToken:'test-only',refreshToken:'test-refresh',idToken:'test-id',scopes:[],expiresAt:0});
const id=(s:Session)=>createHash('sha256').update(JSON.stringify([s.clientId,s.subject])).digest('hex');
test('disconnect removes the selected local credentials without selecting another account',()=>{
 const first=session('first'),second=session('second'),state={hostId:'host',active:'first',sessions:{first,second} as Record<string,Session>};
 removeSavedConnection(state,id(first));assert.equal(state.active,undefined);assert.deepEqual(Object.keys(state.sessions),['second']);assert.equal(state.sessions.second,second);assert.equal(state.hostId,'host');
});
test('disconnecting an inactive account preserves the active connection; invalid or unknown IDs do not mutate state',()=>{
 const first=session('first'),second=session('second'),state={hostId:'host',active:'first',sessions:{first,second} as Record<string,Session>};
 const before=JSON.stringify(state);assert.throws(()=>removeSavedConnection(state,'bad'));assert.throws(()=>removeSavedConnection(state,'a'.repeat(64)));assert.equal(JSON.stringify(state),before);
 removeSavedConnection(state,id(second));assert.equal(state.active,'first');assert.deepEqual(Object.keys(state.sessions),['first']);
});
