import {MessageText} from './MessageText.js';
import './request-chat.css';
import {takeCodeDraft,clearCodeDraft,codeDraftQuestion,openAttachedCode} from './codeChatDraft.js';
import {cachedRequest,peekRequest,invalidateRequest,storeRequest} from './requestCache.js';
import React,{useEffect,useLayoutEffect,useRef,useState,useId} from 'react';
import {createPortal} from 'react-dom';
import {Info} from 'lucide-react';
import type {ChatState,ChatMessage} from '../src/dashboard-chat.js';
type Selection={id:string;title:string};
function MessageContext({items,taskId}:{items:string[];taskId?:string}){
 return <small>{items.map((label,index)=>{
  const file=label.endsWith(' · selected code')?label.slice(0,-' · selected code'.length):undefined;
  const url=new URL(location.href);
  if(file&&taskId){url.searchParams.set('request',taskId);url.searchParams.set('file',file);url.searchParams.delete('change');url.searchParams.delete('codeSelection');url.hash='files';}
  return <React.Fragment key={index}>{index>0?' · ':null}{file&&taskId?<a className="cc-chat-code-link" href={url.pathname+url.search+url.hash} onClick={event=>{
   if(event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
   event.preventDefault();history.pushState(null,'',url);window.dispatchEvent(new PopStateEvent('popstate'));window.dispatchEvent(new HashChangeEvent('hashchange'));
  }}>{label}</a>:label}</React.Fragment>;
 })}</small>;
}
function MessageUsage({role,usage,pending=false}:{role:ChatMessage['role'];usage?:ChatMessage['usage'];pending?:boolean}){
 const id=useId(),[position,setPosition]=useState<{left:number;top:number;above:boolean}>();
 const count=(value:number|undefined)=>value===undefined?'Not reported':value.toLocaleString();
 const show=(element:HTMLButtonElement)=>{const rect=element.getBoundingClientRect(),width=Math.min(260,window.innerWidth-24),above=rect.top>140;setPosition({left:Math.max(12,Math.min(rect.left,window.innerWidth-width-12)),top:above?rect.top-6:rect.bottom+6,above});};
 useEffect(()=>{if(!position)return;const close=()=>setPosition(undefined);window.addEventListener('scroll',close,true);window.addEventListener('resize',close);return()=>{window.removeEventListener('scroll',close,true);window.removeEventListener('resize',close);};},[position]);
 return <span className="cc-message-usage">
  <button type="button" aria-label={role==='user'?'Input token usage':'Output token usage'} aria-describedby={position?id:undefined}
   onMouseEnter={e=>show(e.currentTarget)} onMouseLeave={()=>setPosition(undefined)} onFocus={e=>show(e.currentTarget)} onBlur={()=>setPosition(undefined)} onKeyDown={e=>{if(e.key==='Escape')setPosition(undefined);}}><Info size={13} aria-hidden="true"/></button>
  {position&&createPortal(<div id={id} role="tooltip" className="cc-message-usage-content" style={{left:position.left,top:position.top,transform:position.above?'translateY(-100%)':undefined}}>
   {pending?<span>Available when the reply finishes.</span>:<>
    {role==='user'?<><div><span>Input tokens</span><strong>{count(usage?.inputTokens)}</strong></div><div><span>Cached input</span><strong>{count(usage?.cachedInputTokens)}</strong></div><small>Input includes request context. Cached tokens are included in input.</small></>:<div><span>Output tokens</span><strong>{count(usage?.outputTokens)}</strong></div>}
   </>}
  </div>,document.body)}
 </span>;
}

export function RequestChat({taskId,sessionTitle,explanationId,selected,onRemove,onClose}:{taskId?:string;sessionTitle?:string;explanationId?:string;selected:Selection[];onRemove:(id:string)=>void;onClose:()=>void}){
 const [code,setCode]=useState(()=>takeCodeDraft(taskId));
 const compose=useRef<HTMLTextAreaElement>(null);
 const [state,setState]=useState<ChatState>({messages:[],version:0,provider:'codex',pending:false});
 const [question,setQuestion]=useState(()=>codeDraftQuestion(taskId)),[busy,setBusy]=useState(false),[loading,setLoading]=useState(true),[error,setError]=useState(''),[answer,setAnswer]=useState(''),[asked,setAsked]=useState(''),[notice,setNotice]=useState('');
 const active=useRef<AbortController|null>(null),messages=useRef<HTMLDivElement>(null);
 useEffect(()=>{
  const c=new AbortController();const cached=taskId?peekRequest(`/api/tasks/${taskId}/chat`):undefined;setState(cached??{messages:[],version:0,provider:'codex',pending:false});setLoading(!cached);
  if(!taskId){setLoading(false);return ()=>c.abort();}
  cachedRequest(`/api/tasks/${taskId}/chat`)
   .then(value=>{if(!c.signal.aborted)setState(value);}).catch(e=>{if(!c.signal.aborted)setError(e.message);}).finally(()=>{if(!c.signal.aborted)setLoading(false);});
  return ()=>{c.abort();active.current?.abort();};
 },[taskId]);
 useLayoutEffect(()=>{
  const container=messages.current;
  if(container)container.scrollTop=container.scrollHeight;
 },[asked,answer,state.messages,busy,loading,error,notice]);
 useEffect(()=>{if(code&&!loading)compose.current?.focus();},[code,loading]);
 const send=async(e:React.FormEvent)=>{
  e.preventDefault();if(!taskId||active.current||busy||loading||state.pending||!question.trim())return;
  const c=new AbortController();active.current=c;invalidateRequest(`/api/tasks/${taskId}/chat`);setBusy(true);setError('');setAnswer('');setAsked(question.trim());setNotice('');
  let completed=false;
  try{
   const r=await fetch(`/api/tasks/${taskId}/chat`,{method:'POST',signal:c.signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({id:crypto.randomUUID(),version:state.version,question:question.trim(),nodes:selected.map(n=>n.id),explanationId,code})});
   if(!r.body)throw Error('No response stream was returned.');
   const reader=r.body.getReader(),decoder=new TextDecoder();let pending='';
   const event=(line:string)=>{
    if(!line.trim())return;const value=JSON.parse(line);
    if(value.type==='error')throw Error(value.message);
    if(value.type==='text')setAnswer(value.text);
    if(value.type==='context'&&(value.omittedContext||value.omittedMessages))setNotice('Some earlier context was left out to keep this reply focused.');
    if(value.type==='done'){completed=true;const next={messages:value.messages,version:value.version,provider:value.provider,pending:false};storeRequest(`/api/tasks/${taskId}/chat`,next);setState(next);setQuestion('');setAnswer('');setAsked('');}
   };
   while(true){const {done,value}=await reader.read();pending+=decoder.decode(value,{stream:!done});let end;
    while((end=pending.indexOf('\n'))>=0){event(pending.slice(0,end));pending=pending.slice(end+1);}
    if(done){if(pending.trim())event(pending);break;}
   }
   if(!completed)throw Error('The response ended before completion. Reload the conversation before retrying.');
  }catch(e){setError(c.signal.aborted?'Response stopped. Your question is kept below.':(e as Error).message);setAnswer('');setAsked('');}
  finally{setBusy(false);active.current=null;}
 };
 return <aside className="project-chat cc-chat" aria-label="Request chat">
  <div className="explain-panel-heading"><strong>Ask Analyzer</strong><button aria-label="Close request chat" onClick={onClose}>×</button></div>
  <div className="cc-chat-messages" ref={messages} aria-live="polite">
   {!state.messages.length&&!asked&&!loading&&<p className="cc-chat-empty">Have a question or need something clarified? I’m here to help.</p>}
   {loading&&<p className="cc-chat-status">Loading conversation…</p>}
   {state.messages.map((m,i)=><div className={`cc-chat-message ${m.role}`} key={m.createdAt+i}><strong>{m.role==='user'?'You':'OneMinute Analyzer'}</strong>{m.context?.length?<MessageContext items={m.context} taskId={taskId}/>:null}<p>{m.role==='assistant'?<MessageText text={m.content.trimEnd()}/>:m.content.trimEnd()}<MessageUsage role={m.role} usage={m.usage}/></p></div>)}
   {asked&&<div className="cc-chat-message user"><strong>You</strong><p>{asked}<MessageUsage role="user" pending/></p></div>}
   {busy&&<div className="cc-chat-message assistant"><strong>OneMinute Analyzer</strong><p>{answer.trimEnd()?<MessageText text={answer.trimEnd()}/>: 'Thinking…'}<MessageUsage role="assistant" pending/></p></div>}
  </div>
  <div className="cc-chat-attachments"><span title={sessionTitle}>{sessionTitle?.trim() ? sessionTitle.trim().split(/\s+/).slice(0, 6).join(" ") + (sessionTitle.trim().split(/\s+/).length > 6 ? "…" : "") : "Selected session"}</span>{code&&<span className="cc-code-attachment"><button disabled={busy} title="Show selected code in diff" onClick={()=>taskId&&openAttachedCode(taskId,code,question)}>{code.file} · {code.ranges.reduce((n,r)=>n+r.end-r.start+1,0)} selected lines</button><button disabled={busy} aria-label="Remove selected code" title="Remove selected code" onClick={()=>{clearCodeDraft(taskId);setCode(undefined);}}>×</button></span>}{selected.map(n=><button key={n.id} onClick={()=>onRemove(n.id)} disabled={busy} title={`Remove ${n.title}`}>{n.title} ×</button>)}</div>
  <form className="chat-compose" onSubmit={send}>
   <label htmlFor="request-question">Your question</label>
   <textarea ref={compose} id="request-question" placeholder="Ask about this request…" value={question} disabled={!taskId||busy||loading} onChange={e=>setQuestion(e.target.value)} maxLength={4000}
    onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();e.currentTarget.form?.requestSubmit();}}}/>
   <div style={{justifyContent:"flex-end"}}>{busy?<button type="button" onClick={()=>active.current?.abort()} aria-label="Stop response">■</button>:<button type="submit" disabled={!taskId||loading||state.pending||!question.trim()} aria-label="Send request question">↑</button>}</div>
  </form>
  {state.pending&&<p className="cc-chat-status">A response is running in another connection. Reload when it finishes.</p>}
  {error&&<p className="cc-chat-error" role="alert">{error}</p>}
  {notice&&<small className="cc-chat-status">{notice}</small>}
 </aside>;
}
