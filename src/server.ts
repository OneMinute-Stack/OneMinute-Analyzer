import {runtimeFile} from './runtime-paths.js';
import {claudeSignIn} from './claude-sign-in.js';
import {DashboardChat} from './dashboard-chat.js';
import {harnessStatus,nativeSignedIn,connectedChatProvider,type ChatRunner} from './chat-harness.js';
import {integrationSettings,saveIntegration} from './project-engine/integration-policy.js';
import {dashboardSignIn} from './chatgpt/dashboard-sign-in.js';
import {explanationJob,maintainChatHistory,jobIdleListeners} from './change-explanation/job.js';
import { createServer } from "node:http";
import { explanationPolicy,saveAutoApproval,saveInputLimit,RECOMMENDED_INPUT_LIMIT,MIN_INPUT_LIMIT,MAX_INPUT_LIMIT } from './change-explanation/policy.js';
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { Analysis } from "./types.js";
export async function startServer(
  analysis: Analysis,
  port = 4173,
  options: {
    projectRoot?: string;
    changesDatabase?: string;
    changeRecords?: string;
    /** Disable automatic inference for a local retrieval/dashboard verification run. */
    automaticExplanations?: boolean;
    /** Injectable harness for focused local transport tests. */
    chatRunner?: ChatRunner;
    /** Share the local tracker's write queue when capture runs in this process. */
    serializeMaintenance?: <T>(work: () => Promise<T>) => Promise<T>;
  } = {},
) {
  const assets = fileURLToPath(runtimeFile("./dashboard/"));
  const {taskEvents}=await import('./task-events.js');
  const liveTasks=taskEvents(options.changesDatabase??path.join(options.projectRoot??'.','.oneminute/changes.sqlite'),options.changeRecords??path.join(options.projectRoot??'.','.oneminute/change-explanations'));
  const signIn=dashboardSignIn(()=>liveTasks.settingsChanged());
  const claudeLogin=claudeSignIn(()=>liveTasks.settingsChanged());
  const retentionDatabase=options.changesDatabase??path.join(options.projectRoot??'.','.oneminute/changes.sqlite');
  const retentionRecords=options.changeRecords??path.join(options.projectRoot??'.','.oneminute/change-explanations');
  const {pruneChats,chatLimit,DEFAULT_CHAT_LIMIT,MAX_CHAT_LIMIT}=await import('./agents/retention.js');
  const dashboardChat=new DashboardChat(retentionDatabase,retentionRecords,options.projectRoot??'.',options.chatRunner);
  const pruneHistory=(limit?:number)=>options.serializeMaintenance
    ? options.serializeMaintenance(()=>pruneChats(retentionDatabase,retentionRecords,limit))
    : pruneChats(retentionDatabase,retentionRecords,limit);
  const cleanHistory=()=>{void maintainChatHistory(()=>pruneHistory()).catch(error=>console.error('Chat retention cleanup failed:',error.message));};
  await maintainChatHistory(()=>pruneHistory());
  const stopRetention=liveTasks.subscribe(cleanHistory);
  jobIdleListeners.add(cleanHistory);
  let automaticPolicy:{enabled:boolean;enabledAt:string;maxInputTokens:number}|null=null;
  let notifyAutomatic=()=>{};
  let stopAutomatic:()=>void=()=>{};
  if(options.automaticExplanations!==false)try{
    const policy=await explanationPolicy(options.projectRoot??'.');
    if(typeof policy.enabled==='boolean'&&Number.isFinite(Date.parse(policy.enabledAt))&&Number.isSafeInteger(policy.maxInputTokens)&&policy.maxInputTokens>0){
      automaticPolicy=policy;
      const {automaticExplanations}=await import('./change-explanation/automatic.js');
      const worker=automaticExplanations(options.changesDatabase??path.join(options.projectRoot??'.','.oneminute/changes.sqlite'),options.changeRecords??path.join(options.projectRoot??'.','.oneminute/change-explanations'),policy,undefined,options.projectRoot??'.');
      notifyAutomatic=worker.notify;
      const unsubscribe=liveTasks.subscribe(worker.notify);stopAutomatic=()=>{unsubscribe();worker.close();};
    }
  }catch{/* Automatic transmission requires a saved project policy. */}
  const server = createServer(async (req, res) => {
    const host = req.headers.host;
    if (
      host !== `127.0.0.1:${(server.address() as { port: number })?.port}` &&
      host !== `localhost:${(server.address() as { port: number })?.port}`
    ) {
      res.writeHead(403);
      res.end("Invalid host");
      return;
    }
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'",
    );
    const chatPath=new URL(req.url??'/', 'http://localhost').pathname;
    if(chatPath==='/api/chat/providers'&&req.method==='GET'){
      res.setHeader('Content-Type','application/json');
      const refresh=new URL(req.url??'/', 'http://localhost').searchParams.get('refresh')==='1';
      res.end(JSON.stringify({codex:await harnessStatus('codex',refresh),claude:await harnessStatus('claude',refresh)}));return;
    }
    const chatRoute=/^\/api\/tasks\/([a-f0-9-]{36})\/chat$/.exec(chatPath);
    if(chatRoute){
      if(req.method==='GET'){
        res.setHeader('Content-Type','application/json');
        try{res.end(JSON.stringify(dashboardChat.read(chatRoute[1])));}catch{res.writeHead(404);res.end(JSON.stringify({error:'Conversation request is unavailable.'}));}return;
      }
      if(req.method!=='POST'){res.writeHead(405);res.end();return;}
      if(req.headers.origin!==`http://${host}`||req.headers['content-type']!=='application/json'){res.writeHead(403);res.end();return;}
      const controller=new AbortController();
      res.on('close',()=>controller.abort());
      const emit=(event:unknown)=>{if(!res.destroyed)res.write(JSON.stringify(event)+'\n');};
      try{
        let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>16000)throw Error('Chat request too large.');}
        const body=JSON.parse(raw);
        // Routing is owned by the server, never by a dashboard dropdown.
        body.provider=options.chatRunner ? 'codex' : await connectedChatProvider(options.projectRoot??'.');
        res.writeHead(200,{'Content-Type':'application/x-ndjson','X-Accel-Buffering':'no'});
        await dashboardChat.send(chatRoute[1],body,controller.signal,emit);
      }catch(error){if(!res.headersSent)res.writeHead(400,{'Content-Type':'application/x-ndjson'});emit({type:'error',message:(error as Error).name==='AbortError'?'Response stopped.':(error as Error).message});}
      finally{res.end();}return;
    }
    const questionRoute=/^\/api\/tasks\/([a-f0-9-]{36})\/question$/.exec(new URL(req.url??'/', 'http://localhost').pathname);
    if(questionRoute){
      res.setHeader('Content-Type','application/json');
      if(req.method!=='POST'){res.writeHead(405);res.end();return;}
      if(req.headers.origin!==`http://${host}`||req.headers['content-type']!=='application/json'){res.writeHead(403);res.end(JSON.stringify({error:'Same-origin question required.'}));return;}
      try{let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>250000)throw Error('Question context too large.');}
        const result=await explanationJob({action:'question',database:retentionDatabase,directory:retentionRecords,projectRoot:options.projectRoot??'.',taskId:questionRoute[1],question:JSON.parse(raw)});res.end(JSON.stringify(result));
      }catch(e){res.writeHead(400);res.end(JSON.stringify({error:(e as Error).message}));}return;
    }
    const explanationRoute=/^\/api\/tasks\/([a-f0-9-]{36})\/explanation(?:\/(prepare|generate))?$/.exec(new URL(req.url??'/', 'http://localhost').pathname);
    if(explanationRoute){
      res.setHeader('Content-Type','application/json');
      const [,taskId,action]=explanationRoute;
      if((!action&&req.method!=='GET')||(action&&req.method!=='POST')){res.writeHead(405);res.end();return;}
      if(action&&(req.headers.origin!==`http://${host}`||req.headers['content-type']!=='application/json')){res.writeHead(403);res.end(JSON.stringify({error:'Same-origin explicit approval required.'}));return;}
      const database=options.changesDatabase??(options.projectRoot?path.join(options.projectRoot,'.oneminute/changes.sqlite'):undefined);
      if(!database){res.writeHead(404);res.end(JSON.stringify({error:'No journal configured.'}));return;}
      try{
        let body:any={};if(action){let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>4096)throw Error('Request too large');}body=JSON.parse(raw||'{}');}
        if(action==='generate'&&(body.approve!==true||typeof body.receiptId!=='string'))throw Error('Explicit approval required');
        const result=await explanationJob({action:action as 'prepare'|'generate'||'saved',database,directory:options.changeRecords??path.join(options.projectRoot??'.','.oneminute/change-explanations'),projectRoot:options.projectRoot??'.',taskId,receiptId:body.receiptId});
        res.end(JSON.stringify(result));
      }catch(e){res.writeHead(400);res.end(JSON.stringify({error:(e as Error).message.startsWith('This task needs')?(e as Error).message:'Unable to prepare or generate this explanation. Check your active account connection, task boundary availability and whether this plan was already submitted. No automatic retry was performed.'}));}
      return;
    }
    const settingsPath=new URL(req.url??'/', 'http://localhost').pathname;
    if(settingsPath==='/api/settings/accounts/claude/sign-in'||settingsPath==='/api/settings/accounts/claude/sign-in/cancel'){
      res.setHeader('Content-Type','application/json');
      if(req.method!=='POST'){res.writeHead(405);res.end();return;}
      if(req.headers.origin!==`http://${host}`||req.headers['content-type']!=='application/json'){res.writeHead(403);res.end(JSON.stringify({error:'Same-origin account action required.'}));return;}
      if(settingsPath.endsWith('/cancel'))claudeLogin.cancel();else claudeLogin.start();
      res.end(JSON.stringify(claudeLogin.status()));return;
    }
    if(settingsPath==='/api/settings/accounts/sign-in'||settingsPath==='/api/settings/accounts/sign-in/cancel'){
      res.setHeader('Content-Type','application/json');
      if(req.method!=='POST'){res.writeHead(405);res.end();return;}
      if(req.headers.origin!==`http://${host}`||req.headers['content-type']!=='application/json'){res.writeHead(403);res.end(JSON.stringify({error:'Same-origin account action required.'}));return;}
      try{
        if(settingsPath.endsWith('/cancel')){signIn.cancel();res.end(JSON.stringify({cancelled:true}));}
        else res.end(JSON.stringify({url:await signIn.start()}));
      }catch(error){res.writeHead(400);res.end(JSON.stringify({error:(error as Error).message}));}
      return;
    }
    if(settingsPath==='/api/settings/agent-integrations'){
      res.setHeader('Content-Type','application/json');
      if(req.method!=='POST'){res.writeHead(405);res.end();return;}
      if(req.headers.origin!==`http://${host}`||req.headers['content-type']!=='application/json'){res.writeHead(403);res.end(JSON.stringify({error:'Same-origin settings request required.'}));return;}
      try{
        let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>1024)throw Error('Settings request too large.');}
        const result=await saveIntegration(options.projectRoot??'.',JSON.parse(raw));
        liveTasks.settingsChanged();res.end(JSON.stringify(result));
      }catch{res.writeHead(400);res.end(JSON.stringify({error:'Unable to update agent integration settings. Check project configuration.'}));}
      return;
    }
    if(settingsPath==='/api/settings/accounts/native/disconnect'){
      res.setHeader('Content-Type','application/json');
      if(req.method!=='POST'){res.writeHead(405);res.end();return;}
      if(req.headers.origin!==`http://${host}`||req.headers['content-type']!=='application/json'){res.writeHead(403);res.end(JSON.stringify({error:'Same-origin account action required.'}));return;}
      try{
        let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>1024)throw Error('Account request too large.');}
        const {disconnectNativeAccount}=await import('./native-disconnect.js');
        const result=await disconnectNativeAccount(JSON.parse(raw));
        liveTasks.settingsChanged();res.end(JSON.stringify(result));
      }catch(error){res.writeHead(400);res.end(JSON.stringify({error:(error as Error).message}));}
      return;
    }
    if(settingsPath==='/api/settings/accounts/disconnect'){
      res.setHeader('Content-Type','application/json');
      if(req.method!=='POST'){res.writeHead(405);res.end();return;}
      if(req.headers.origin!==`http://${host}`||req.headers['content-type']!=='application/json'){res.writeHead(403);res.end(JSON.stringify({error:'Same-origin account action required.'}));return;}
      try{
        let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>1024)throw Error('Account request too large.');}
        const body=JSON.parse(raw);
        if(typeof body.accountId!=='string'||!/^[a-f0-9]{64}$/.test(body.accountId))throw Error('Invalid account connection.');
        const {disconnectChatGPTSession}=await import('./chatgpt/cli.js');
        await disconnectChatGPTSession(body.accountId);
        liveTasks.settingsChanged();
        res.end(JSON.stringify({disconnected:true}));
      }catch(error){res.writeHead(400);res.end(JSON.stringify({error:(error as Error).message}));}
      return;
    }
    if(settingsPath==='/api/settings/chat-retention'&&req.method==='POST'){
      res.setHeader('Content-Type','application/json');
      if(req.headers.origin!==`http://${host}`||req.headers['content-type']!=='application/json'){res.writeHead(403);res.end(JSON.stringify({error:'Same-origin settings request required.'}));return;}
      try{
        let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>1024)throw Error('Settings request too large.');}
        const result=await maintainChatHistory(()=>pruneHistory(JSON.parse(raw).limit));
        if(!result){res.writeHead(409);res.end(JSON.stringify({error:'An explanation is being processed. Try saving when it finishes.'}));return;}
        liveTasks.settingsChanged();res.end(JSON.stringify(result));
      }catch(e){res.writeHead(400);res.end(JSON.stringify({error:(e as Error).message}));}return;
    }
    if(['/api/settings/token-limit' ,'/api/settings/auto-approve'].includes(settingsPath)&&req.method==='POST'){
      res.setHeader('Content-Type','application/json');
      if(req.headers.origin!==`http://${host}`||req.headers['content-type']!=='application/json'){res.writeHead(403);res.end(JSON.stringify({error:'Same-origin settings request required.'}));return;}
      try{let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>1024)throw Error('Settings request too large.');}
        const body=JSON.parse(raw);
        const policy=settingsPath.endsWith('auto-approve')?await saveAutoApproval(options.projectRoot??'.',body.enabled):await saveInputLimit(options.projectRoot??'.',body.maxInputTokens);
        if(automaticPolicy)Object.assign(automaticPolicy,policy);
        liveTasks.settingsChanged();
        if(policy.enabled)notifyAutomatic();
        res.end(JSON.stringify({enabled:policy.enabled,maxInputTokens:policy.maxInputTokens}));
      }catch(e){res.writeHead(400);res.end(JSON.stringify({error:(e as Error).message}));}
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405);
      res.end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if(url.pathname==='/api/project-usage'){
      res.setHeader('Content-Type','application/json');
      if(req.method!=='GET'){res.writeHead(405);res.end();return;}
      try{
        const {ChangeJournal}=await import('./changes/store.js');
        const {syncProjectUsage}=await import('./project-usage.js');
        const journal=new ChangeJournal(retentionDatabase,false);
        try{res.end(JSON.stringify(await syncProjectUsage(journal,retentionRecords)));}finally{journal.close();}
      }catch{res.writeHead(500);res.end(JSON.stringify({error:'Project usage is unavailable. No missing telemetry was estimated.'}));}
      return;
    }
    const usageRoute=/^\/api\/tasks\/([a-f0-9-]{36})\/usage$/.exec(url.pathname);
    if(usageRoute){
      res.setHeader('Content-Type','application/json');
      try{
        const {ChangeJournal}=await import('./changes/store.js');const {taskUsage}=await import('./task-usage.js');
        const root=options.projectRoot??'.';const journal=new ChangeJournal(options.changesDatabase??path.join(root,'.oneminute/changes.sqlite'));
        try{res.end(JSON.stringify(await taskUsage(journal,root,options.changeRecords??path.join(root,'.oneminute/change-explanations'),usageRoute[1])));}finally{journal.close();}
      }catch{res.writeHead(404);res.end(JSON.stringify({error:'Task usage unavailable.'}));}
      return;
    }
    if(url.pathname==='/api/task-events'){liveTasks.connect(res);return;}
    if(url.pathname==='/api/settings'){
      res.setHeader('Content-Type','application/json');
      if(req.headers.origin&&req.headers.origin!==`http://${host}`){res.writeHead(403);res.end('{}');return;}
      try{
        const {settingsData}=await import('./settings.js');
        const filename=options.changesDatabase??(options.projectRoot?path.join(options.projectRoot,'.oneminute/changes.sqlite'):undefined);
        const data=await settingsData(filename,url.searchParams.get('table')??undefined,Number(url.searchParams.get('offset')??0));
        const policy=await explanationPolicy(options.projectRoot??'.');
        const {ChangeJournal}=await import('./changes/store.js');
        const retentionJournal=new ChangeJournal(retentionDatabase);let retentionLimit;try{retentionLimit=chatLimit(retentionJournal);}finally{retentionJournal.close();}
        res.end(JSON.stringify({...data,agentIntegrations:await integrationSettings(options.projectRoot??'.'),signIn:signIn.status(),claudeSignIn:claudeLogin.status(),nativeAccounts:{codex:await nativeSignedIn('codex'),claude:await nativeSignedIn('claude')},chatRetention:{limit:retentionLimit,default:DEFAULT_CHAT_LIMIT,max:MAX_CHAT_LIMIT},autoApproval:{enabled:policy.enabled===true},omaTokens:{maxInputTokens:policy.maxInputTokens??RECOMMENDED_INPUT_LIMIT,recommended:RECOMMENDED_INPUT_LIMIT,min:MIN_INPUT_LIMIT,max:MAX_INPUT_LIMIT}}));
      }catch{res.writeHead(400);res.end(JSON.stringify({error:'Settings or table unavailable.'}));}
      return;
    }
    if (url.pathname === '/api/tasks' || /^\/api\/tasks\/[^/]+$/.test(url.pathname)) {
      res.setHeader('Content-Type','application/json');
      const id=url.pathname.split('/')[3],limit=Number(url.searchParams.get('limit')??100);
      if ((id && id !== 'unassigned' && !/^[a-f0-9-]{36}$/.test(id)) || !Number.isInteger(limit) || limit<1 || limit>10000) {
        res.writeHead(400);res.end(JSON.stringify({error:'Invalid task identifier or limit.'}));return;
      }
      const database=options.changesDatabase??(options.projectRoot?path.join(options.projectRoot,'.oneminute/changes.sqlite'):undefined);
      if (!database) {res.writeHead(404);res.end(JSON.stringify({error:'No captured task journal configured.'}));return;}
      try {
        const {ChangeJournal}=await import('./changes/store.js');
        const {RequestHistory}=await import('./agents/requests.js');
        const journal=new ChangeJournal(database);
        try {
          const history=new RequestHistory(journal);
          if(id==='unassigned') {
            const hasTasks=journal.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_associations'").get();
            const changes=hasTasks?journal.db.prepare('SELECT c.* FROM changes c WHERE NOT EXISTS(SELECT 1 FROM agent_associations a WHERE a.changeId=c.id) ORDER BY c.id DESC LIMIT ?').all(limit):journal.changes(0,limit);
            res.end(JSON.stringify({changes}));
          } else res.end(JSON.stringify(id?history.inspect(id):{...history.list(limit),automaticExplanation:automaticPolicy}));
        }
        finally {journal.close();}
      } catch {res.writeHead(404);res.end(JSON.stringify({error:'Captured task unavailable.'}));}
      return;
    }
    if (url.pathname === "/api/changes" || /^\/api\/changes\/[^/]+$/.test(url.pathname)) {
      const database = options.changesDatabase ?? (options.projectRoot ? path.join(options.projectRoot, '.oneminute/changes.sqlite') : undefined);
      const records = options.changeRecords ?? path.join(options.projectRoot ?? '.', '.oneminute/change-explanations');
      const raw = url.pathname.split('/')[3];
      const id = raw === undefined ? undefined : Number(raw);
      const after = Number(url.searchParams.get('after') ?? 0);
      res.setHeader('Content-Type', 'application/json');
      if ((id !== undefined && (!Number.isSafeInteger(id) || id < 1)) || !Number.isSafeInteger(after) || after < 0) {
        res.writeHead(400); res.end(JSON.stringify({error:'Invalid change identifier.'})); return;
      }
      if (!database) { res.writeHead(404); res.end(JSON.stringify({error:'No captured change journal configured.'})); return; }
      try {
        const {changeExplorerData} = await import('./change-explanation/explorer.js');
        res.end(JSON.stringify(await changeExplorerData(database, records, id, after)));
      } catch {
        res.writeHead(404); res.end(JSON.stringify({error:'Captured change unavailable. Check the journal path and change ID.'}));
      }
      return;
    }
    if (url.pathname === "/api/analysis") {
      res.setHeader("Content-Type", "application/json");
      res.end(req.method === "HEAD" ? undefined : JSON.stringify(analysis));
      return;
    }
    try {
      const pathname = decodeURIComponent(url.pathname);
      const filename = path.resolve(
        assets,
        "." + (pathname === "/" ? "/index.html" : pathname),
      );
      if (!filename.startsWith(assets)) {
        res.writeHead(403);
        res.end();
        return;
      }
      const body = await readFile(filename);
      const mime: Record<string, string> = {
        ".html": "text/html",
        ".js": "text/javascript",
        ".css": "text/css",
        ".svg": "image/svg+xml",
      };
      res.setHeader(
        "Content-Type",
        mime[path.extname(filename)] ?? "application/octet-stream",
      );
      res.end(req.method === "HEAD" ? undefined : body);
    } catch {
      res.writeHead(404);
      res.end("Not found");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  // Authentication maintenance does not submit inference or touch provider usage budgets.
  const {refreshChatGPTSession}=await import('./chatgpt/cli.js');
  let renewing=false;
  const renew=async()=>{if(renewing)return;renewing=true;try{await refreshChatGPTSession();}catch{/* Sanitized status is available in Settings. */}finally{renewing=false;}};
  void renew();const authTimer=setInterval(()=>void renew(),60000);authTimer.unref();
  const close=server.close.bind(server);
  server.close=((callback?: (error?:Error)=>void)=>{dashboardChat.close();signIn.close();claudeLogin.close();clearInterval(authTimer);stopRetention();jobIdleListeners.delete(cleanHistory);stopAutomatic();liveTasks.close();return close(callback);}) as typeof server.close;
  return {
    server,
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
  };
}
