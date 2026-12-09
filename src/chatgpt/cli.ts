import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID, createHash, createPublicKey, verify } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';

const AUTH = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const directory = join(homedir(), '.oneminute-chatgpt');
export type Session = { clientId: string; subject: string; email?: string; accessToken: string;
  refreshToken?: string; idToken: string; scopes: string[]; expiresAt: number; refreshBlocked?: boolean; refreshRetryAt?: number; refreshStatus?: string };
type State = { hostId: string; active?: string; sessions: Record<string, Session> };

async function jsonRequest(url: string, init: RequestInit = {}): Promise<any> {
  try {
    const response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(30000) });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error(`ChatGPT endpoint returned HTTP ${response.status}; no retry attempted.`);
    }
    const reader = response.body!.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 2 * 1024 * 1024) throw Error('Response too large');
        chunks.push(value);
      }
    } finally { await reader.cancel(); }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (e) {
    if (e instanceof Error && /^ChatGPT endpoint returned HTTP \d+; no retry attempted\.$/.test(e.message)) throw e;
    throw Error('ChatGPT network request failed; no credentials or response body logged.');
  }
}

async function readState(): Promise<State> {
  try {
    const file = await fs.open(join(directory, 'session.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o077))
        throw Error('Session file must be owned by you with permissions 0600.');
      return JSON.parse(await file.readFile('utf8'));
    } finally { await file.close(); }
  } catch (e: any) {
    if (e.code !== 'ENOENT') throw Error('Cannot read protected ChatGPT session storage.');
    return { hostId: `urn:uuid:${randomUUID()}`, sessions: {} };
  }
}
async function saveState(state: State) {
  const temporary = join(directory, `session-${randomUUID()}.tmp`);
  try {
    const file = await fs.open(temporary, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(state)); await file.sync(); } finally { await file.close(); }
    await fs.rename(temporary, join(directory, 'session.json'));
  } finally { await fs.rm(temporary, { force: true }); }
}

/** OAuth refresh only; never sends a prompt or starts inference. Caller holds the storage lock. */
export async function renewSession(session: Session, request = jsonRequest, now = Date.now()): Promise<Session> {
  if (session.expiresAt > now + 120000) return session;
  if (session.refreshBlocked) throw Error('ChatGPT sign-in is required again.');
  if (!session.refreshToken) throw Error('No renewable ChatGPT session; sign in again.');
  if ((session.refreshRetryAt ?? 0) > now) throw Error('ChatGPT renewal is temporarily unavailable.');
  const tokens = await request(`${AUTH}/api/accounts/oauth/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({grant_type:'refresh_token',client_id:session.clientId,
      refresh_token:session.refreshToken,resource:RESOURCE}),
  });
  if (typeof tokens.access_token !== 'string' || !tokens.access_token ||
      tokens.token_type?.toLowerCase() !== 'bearer' || !Number.isFinite(tokens.expires_in) || tokens.expires_in <= 0 ||
      (tokens.refresh_token !== undefined && (typeof tokens.refresh_token !== 'string' || !tokens.refresh_token)) ||
      (tokens.scope !== undefined && typeof tokens.scope !== 'string'))
    throw Error('Invalid ChatGPT renewal response; sign in again.');
  // Identity stays bound to the previously validated account. Access tokens remain opaque.
  return {...session,accessToken:tokens.access_token,refreshToken:tokens.refresh_token ?? session.refreshToken,
    scopes:typeof tokens.scope === 'string' ? tokens.scope.split(/\s+/) : session.scopes,
    expiresAt:now + tokens.expires_in * 1000,refreshBlocked:false,refreshRetryAt:0,refreshStatus:'Auto-refresh enabled'};
}
async function renewAndSave(state:State,id:string) {
  const session=state.sessions[id];
  if(session.expiresAt > Date.now()+120000)return session;
  try {
    const renewed=await renewSession(session);
    state.sessions[id]=renewed;await saveState(state);return renewed;
  } catch(e) {
    const message=e instanceof Error?e.message:'';
    const blocked=!session.refreshToken || /HTTP (400|401|403)|sign.in.*again|Invalid ChatGPT renewal/.test(message);
    state.sessions[id]={...session,refreshBlocked:session.refreshBlocked || blocked,
      refreshRetryAt:Date.now()+60000,refreshStatus:blocked?'Sign-in required':'Refresh temporarily unavailable'};
    await saveState(state);throw Error(blocked?'ChatGPT sign-in is required again.':'ChatGPT renewal temporarily unavailable.');
  }
}
async function sessionLock<T>(action:()=>Promise<T>):Promise<T> {
  const stat=await fs.lstat(directory);
  if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==process.getuid!()||(stat.mode&0o077))throw Error('ChatGPT storage permissions are unsafe.');
  const lockPath=join(directory,'.lock');let lock;
  for(let i=0;i<20;i++){
    try{lock=await fs.open(lockPath,'wx',0o600);break;}catch(e:any){if(e.code!=='EEXIST')throw e;await new Promise(r=>setTimeout(r,100));}
  }
  if(!lock)throw Error('ChatGPT session storage is busy; try again shortly.');
  try{return await action();}finally{await lock.close();await fs.unlink(lockPath);}
}
/** Shared by the server timer and provider. Re-read under the cross-process rotation lock. */
export async function refreshChatGPTSession() {
  return sessionLock(async()=>{
    const state=await readState();const id=state.active;
    if(!id||!state.sessions[id])return;
    const session=state.sessions[id];
    if(session.refreshBlocked || (session.refreshRetryAt??0)>Date.now())return;
    await renewAndSave(state,id);
  });
}

async function validateIdToken(token: string, clientId: string, nonce: string) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) throw Error();
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
    if (header.alg !== 'RS256' || !header.kid || header.crit) throw Error();
    const jwks = await jsonRequest(`${AUTH}/.well-known/jwks.json`);
    const keys = jwks.keys.filter((k: any) => k.kid === header.kid && k.kty === 'RSA' && (!k.use || k.use === 'sig') && (!k.alg || k.alg === 'RS256'));
    if (keys.length !== 1 || !verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`),
      createPublicKey({ key: keys[0], format: 'jwk' }), Buffer.from(parts[2], 'base64url'))) throw Error();
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    const now = Date.now() / 1000;
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== AUTH || !audiences.includes(clientId) ||
      (audiences.length > 1 && claims.azp !== clientId) || (claims.azp && claims.azp !== clientId) ||
      !Number.isFinite(claims.exp) || claims.exp <= now || (claims.nbf !== undefined && claims.nbf > now) ||
      claims.nonce !== nonce || typeof claims.sub !== 'string' || !claims.sub) throw Error();
    return claims;
  } catch { throw Error('ID token validation failed; account credentials were not saved.'); }
}

async function signIn(state: State, previous?: Session, dashboard?: {authorize:(url:string)=>void;signal:AbortSignal}) {
  dashboard?.signal.throwIfAborted();
  const oauthState = randomBytes(32).toString('base64url');
  const nonce = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  let finish!: (p: URLSearchParams) => void;
  let fail!: (e: Error) => void;
  let consumed = false;
  const callback = new Promise<URLSearchParams>((resolve, reject) => { finish = resolve; fail = reject; });
  // Attach a handler immediately, including while the browser is opening.
  void callback.catch(() => {});
  let redirect = '';
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    let url: URL;
    try { url = new URL(req.url ?? '/', redirect); }
    catch { res.writeHead(400); res.end('Invalid callback URL.'); return; }
    if (consumed || req.method !== 'GET' || req.headers.host !== new URL(redirect).host ||
      url.pathname !== '/auth/callback' || url.searchParams.getAll('state').length !== 1 || url.searchParams.get('state') !== oauthState) {
      res.writeHead(400); res.end('Invalid authorization callback.'); return;
    }
    consumed = true;
    res.end(dashboard?'Authorization received. Return to the OneMinute Analyzer dashboard to check the result.':'Authorization received. Return to the OMA terminal to check the result.');
    finish(url.searchParams);
  });
  const cancel = () => fail(Error('ChatGPT sign-in cancelled.'));
  dashboard?.signal.addEventListener('abort',cancel,{once:true});
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  const timer = setTimeout(() => fail(Error('ChatGPT sign-in timed out.')), 300000);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as { port: number };
    redirect = `http://127.0.0.1:${address.port}/auth/callback`;
    const params = new URLSearchParams({ client_id: previous?.clientId ?? 'dynamic_agent_client',
      ext_agent_host_id: state.hostId, response_type: 'code', redirect_uri: redirect,
      scope: SCOPES, resource: RESOURCE, state: oauthState, nonce,
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') });
    if (!previous) params.set('agent_name_hint', 'OneMinute Analyzer');
    const url = `${AUTH}/api/accounts/authorize?${params}`;
    // Dashboard receives only the public authorization URL, never tokens.
    dashboard?.signal.throwIfAborted();
    if(dashboard)dashboard.authorize(url);
    else {
      console.log(`Continue with ChatGPT in your browser:\n${url}`);
      const child = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore' });
      child.on('error', () => console.log('Open the sign-in URL above manually.'));
      child.unref();
    }
    const result = await callback;
    if (result.has('error')) throw Error('ChatGPT sign-in was declined or failed.');
    const clientId = result.get('client_id') ?? previous?.clientId;
    const code = result.get('code');
    if (!clientId || clientId === 'dynamic_agent_client' || !code ||
      (previous && clientId !== previous.clientId) || result.getAll('code').length !== 1 || result.getAll('client_id').length > 1)
      throw Error('Invalid authorization response.');
    const tokens = await jsonRequest(`${AUTH}/api/accounts/oauth/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code,
        code_verifier: verifier, redirect_uri: redirect, resource: RESOURCE }),
    });
    if (typeof tokens.id_token !== 'string' || typeof tokens.access_token !== 'string' ||
      !tokens.access_token || tokens.token_type?.toLowerCase() !== 'bearer' ||
      !Number.isFinite(tokens.expires_in) || tokens.expires_in <= 0 || typeof tokens.scope !== 'string')
      throw Error('Invalid token response; credentials were not saved.');
    const claims = await validateIdToken(tokens.id_token, clientId, nonce);
    if ((previous && claims.sub !== previous.subject) || (state.sessions[clientId] && state.sessions[clientId].subject !== claims.sub))
      throw Error('Authenticated identity differs from the saved account.');
    dashboard?.signal.throwIfAborted();
    state.sessions[clientId] = { clientId, subject: claims.sub,
      ...(typeof claims.email === 'string' ? { email: claims.email } : {}),
      accessToken: tokens.access_token, idToken: tokens.id_token,
      ...(typeof tokens.refresh_token === 'string' ? { refreshToken: tokens.refresh_token } : {}),
      scopes: tokens.scope.split(/\s+/), expiresAt: Date.now() + tokens.expires_in * 1000 };
    state.active = clientId;
    await saveState(state);
    console.log('ChatGPT sign-in saved locally. No inference was requested.');
    if (!state.sessions[clientId].scopes.includes('chatgpt.tokens.use.direct'))
      console.log('ChatGPT plan permission was not granted; model discovery is disabled.');
    else console.log('ChatGPT plan permission enabled. Manage usage: https://chatgpt.com/settings/usage');
  } finally {
    clearTimeout(timer);
    dashboard?.signal.removeEventListener('abort',cancel);
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

/** Reuses CLI OAuth/PKCE, identity validation and protected local session storage. */
export async function dashboardChatGPTSignIn(authorize:(url:string)=>void,signal:AbortSignal){
  if(process.platform==='win32')throw Error('Protected ChatGPT storage requires macOS/Linux.');
  await fs.mkdir(directory,{mode:0o700,recursive:true});
  return sessionLock(async()=>{
    signal.throwIfAborted();
    const state=await readState();
    await saveState(state);
    await signIn(state,state.active?state.sessions[state.active]:undefined,{authorize,signal});
  });
}

export async function chatgptCli(args: string[]) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    new: { type: 'boolean' }, account: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) { console.log('oneminute chatgpt sign-in [--new | --account CLIENT_ID]\noneminute chatgpt models [--account CLIENT_ID]\noneminute chatgpt accounts'); return; }
  if (positionals.length !== 1 || !['sign-in', 'models', 'accounts'].includes(positionals[0]) ||
    (values.new && (values.account || positionals[0] !== 'sign-in'))) throw Error('Use oneminute chatgpt --help');
  if (process.platform === 'win32') throw Error('Protected ChatGPT session storage currently supports macOS/Linux only; Windows ACL support is not implemented.');
  await fs.mkdir(directory, { mode: 0o700, recursive: true });
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid!() || (stat.mode & 0o077))
    throw Error('ChatGPT storage directory must be owned by you with permissions 0700.');
  const lockPath = join(directory, '.lock');
  let lock;
  try { lock = await fs.open(lockPath, 'wx', 0o600); }
  catch { throw Error('ChatGPT session storage is locked. Close another OMA sign-in; after a crashed process, remove ~/.oneminute-chatgpt/.lock manually.'); }
  try {
    const state = await readState();
    await saveState(state); // Persist host identity before the first authorization.
    const id = values.account ?? state.active;
    const selected = id ? state.sessions[id] : undefined;
    if (values.account && !selected) throw Error('Unknown saved ChatGPT account; use chatgpt accounts.');
    if (positionals[0] === 'accounts') {
      console.log(JSON.stringify(Object.values(state.sessions).map(s => ({ clientId: s.clientId, email: s.email, active: s.clientId === state.active })), null, 2));
    } else if (positionals[0] === 'sign-in') {
      await signIn(state, values.new ? undefined : selected);
    } else {
      if (!selected) throw Error('Run oneminute chatgpt sign-in first.');
      if (!selected.scopes.includes('chatgpt.tokens.use.direct')) throw Error('ChatGPT plan permission was not granted.');
      const current = await renewAndSave(state, selected.clientId);
      const catalog = await jsonRequest(`${RESOURCE}/models`, { headers: { Authorization: `Bearer ${current.accessToken}` } });
      if (!Array.isArray(catalog.models)) throw Error('Unexpected ChatGPT model catalog format.');
      console.log(JSON.stringify(catalog.models.filter((m: any) => m.visibility === 'list')
        .map((m: any) => ({ slug: m.slug, display_name: m.display_name })), null, 2));
    }
  } finally { await lock.close(); await fs.unlink(lockPath); }
}

/** Refresh credentials before provider use; inference approval remains separate. */
export async function authenticatedChatGPTSession() {
  if (process.platform === 'win32') throw Error('Protected ChatGPT storage requires macOS/Linux.');
  return sessionLock(async()=>{
    const state=await readState();const id=state.active;
    if(!id||!state.sessions[id])throw Error('Sign in with ChatGPT plan permission first.');
    const session=await renewAndSave(state,id);
    if(!session.scopes.includes('chatgpt.tokens.use.direct'))throw Error('ChatGPT plan permission was not granted.');
    return {accessToken:session.accessToken,expiresAt:session.expiresAt,
      accountBinding:createHash('sha256').update(JSON.stringify([session.clientId,session.subject])).digest('hex')};
  });
}

const sessionId = (s:Session) => createHash('sha256').update(JSON.stringify([s.clientId,s.subject])).digest('hex');
/** Remove only the selected local connection; never silently select another account. */
export function removeSavedConnection(state:State,accountId:string) {
  if(!/^[a-f0-9]{64}$/.test(accountId))throw Error('Invalid account connection.');
  const entry=Object.entries(state.sessions).find(([,session])=>sessionId(session)===accountId);
  if(!entry)throw Error('Account connection was not found. Refresh and try again.');
  delete state.sessions[entry[0]];
  if(state.active===entry[0])delete state.active;
}
export async function disconnectChatGPTSession(accountId:string) {
  return sessionLock(async()=>{
    const state=await readState();
    removeSavedConnection(state,accountId);
    await saveState(state);
  });
}

/** Local status only: never refresh, validate remotely, or return credentials. */
export async function chatGPTSessionSummaries() {
  const state = await readState();
  return Object.values(state.sessions).map(s => ({
    id: sessionId(s), provider: 'ChatGPT', account: s.email ?? 'Saved account', selected: s.clientId === state.active,
    status: s.refreshBlocked ? 'Sign-in required' : s.expiresAt > Date.now()+30000 ? 'Connected' : s.refreshToken ? (s.refreshStatus ?? 'Renewal pending') : 'Sign-in required',
    autoRefresh: !!s.refreshToken && !s.refreshBlocked,
    expiresAt: new Date(s.expiresAt).toISOString(),
  }));
}
