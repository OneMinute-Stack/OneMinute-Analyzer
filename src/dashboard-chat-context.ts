import {sourcePayload} from './change-explanation/source-payload.js';
import type {ChatMessage} from './dashboard-chat.js';
export type ChatSource={file:string;side:string;revision:number;hash:string;start:number;end:number;startLine:number;text:string;aliases:string[]};
const stop=new Set('what which where when why how does do did is are was were the a an this that it these those please explain me about can could would should change changed changes code'.split(' '));
export function terms(text:string){return [...new Set((text.toLowerCase().match(/[a-z_$][\w$-]{2,}/g)??[]).filter(t=>!stop.has(t)))];}
export function relevance(text:string,query:string){const lower=text.toLowerCase();return terms(query).reduce((n,t)=>n+(lower.includes(t)?1:0),0);}
export function relevantChoices(choices:any[],selected:any[],question:string){
 if(selected.length)return selected;
 const ranked=choices.map((node,index)=>({node,index,score:relevance(node.title+' '+node.text+' '+(node.before??''),question)})).sort((a,b)=>b.score-a.score||a.index-b.index);
 if(ranked.some(r=>r.score))return ranked.filter(r=>r.score>0).slice(0,2).map(r=>r.node);
 // Broad task questions need an overview; a specific unmatched concept does not need unrelated nodes.
 return terms(question).length===0||/\b(summary|summarize|overview|task|request)\b/i.test(question)?choices.slice(0,6):[];
}
export function continuity(question:string,messages:ChatMessage[]){
 const followup=/\b(it|that|this|those|they|them|again|simpler|simplify|instead|previous|earlier|more|example)\b|didn.t (understand|catch)|couldn.t (understand|catch)/i.test(question);
 if(followup)return messages.slice(-2).map(m=>({role:m.role,content:m.content}));
 for(let i=messages.length-2;i>=0;i-=2){const pair=messages.slice(i,i+2);if(relevance(pair.map(m=>m.content).join(' '),question)>=2)return pair.map(m=>({role:m.role,content:m.content}));}
 return [];
}
/** Merge only exact overlapping ranges from the same revision and perspective. */
export function mergeChatSources(sources:ChatSource[]){
 const result:ChatSource[]=[];
 for(const source of [...sources].sort((a,b)=>a.file.localeCompare(b.file)||a.revision-b.revision||a.side.localeCompare(b.side)||a.start-b.start)){
  const last=result.at(-1);
  if(last&&last.file===source.file&&last.revision===source.revision&&last.hash===source.hash&&last.side===source.side&&source.start<=last.end&&last.text.slice(source.start-last.start,Math.min(last.end,source.end)-last.start)===source.text.slice(0,Math.min(last.end,source.end)-source.start)){
   if(source.end>last.end)last.text+=source.text.slice(last.end-source.start);
   last.end=Math.max(last.end,source.end);last.aliases=[...new Set([...last.aliases,...source.aliases])];
  }else result.push({...source,aliases:[...source.aliases]});
 }
 return result;
}
/** Extract exact text near matching lines; never replace source with an inferred summary. */
export function narrowSource(source:ChatSource,query:string,maxCharacters:number){
 let start=0,end=source.text.length;
 if(end>maxCharacters){
  const lines=source.text.match(/[^\n]*\n|[^\n]+$/g)??[];let offset=0,best=0,score=-1;
  for(const line of lines){const n=relevance(line,query);if(n>score){score=n;best=offset;}offset+=line.length;}
  // For minified/long lines, center on the first relevant term rather than the file prefix.
  const match=terms(query).map(t=>source.text.toLowerCase().indexOf(t,best)).filter(n=>n>=best).sort((a,b)=>a-b)[0];
  if(match!==undefined&&match-best>maxCharacters/2)best=match;
  start=Math.max(0,best-Math.floor(maxCharacters/3));end=Math.min(source.text.length,start+maxCharacters);
  const boundary=source.text.indexOf('\n',start);if(start>0&&boundary>=start&&boundary<best)start=boundary+1;
  const lastNewline=source.text.lastIndexOf('\n',end-1);if(lastNewline>best)end=lastNewline+1;
 }
 const prefix=source.text.slice(0,start),lineOffset=(prefix.match(/\n/g)??[]).length;
 return {...source,text:source.text.slice(start,end),start:source.start+start,end:source.start+end,startLine:source.startLine+lineOffset,startColumn:start-(source.text.lastIndexOf('\n',start-1)+1)+1,narrowed:start>0||end<source.text.length};
}
export function compactChatSources(sources:ChatSource[],query:string,maxCharacters:number){
 const narrowed=mergeChatSources(sources).map(s=>narrowSource(s,query,maxCharacters));
 const citations=Object.fromEntries(narrowed.map((s,i)=>[`c${s.revision}_${s.start}_${s.side}`,{file:s.file,side:s.side,startLine:s.startLine,text:s.text}]));
 const payload=sourcePayload(citations);
 return {...payload,citations:Object.fromEntries(Object.entries(payload.citations).map(([id,c],i)=>[id,{...c,revision:narrowed[i].revision,startColumn:narrowed[i].startColumn,aliases:narrowed[i].aliases,narrowed:narrowed[i].narrowed}])),qualification:'Exact captured excerpts, possibly narrowed. Shared segments apply to both cited sides; concatenate segments by citation ID. Omitted code and saved interpretations do not establish behavior. Do not infer enclosing conditions from partial excerpts.'};
}
