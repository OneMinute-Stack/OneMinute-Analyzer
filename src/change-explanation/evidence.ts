import {SourceSnapshot} from '../source-snapshot.js';
import {semanticRanges} from '../structural/syntax.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {ChangeJournal} from '../changes/store.js';
import type {RequestHistory} from '../agents/requests.js';
import {SnapshotReader} from '../changes/snapshots.js';
import type {ProjectExplanation} from '../explanation/types.js';
import type {RequestCitation} from './request.js';

/** Complete changed ranges, merged nearby context, and no project-wide reconstruction. */
export async function requestEvidence(journal:ChangeJournal,task:ReturnType<RequestHistory['inspect']>,root:string,agentResponse:string){
 const citations:Record<string,RequestCitation>={},aliases=new Map<string,string>();
 const add=(revision:number,side:string,start:number,end:number)=>{
  const r=journal.revision(revision),key=[r.path,r.hash,start,end].join(':');
  const prior=aliases.get(key);if(prior){if(citations[prior].side!==side)citations[prior].side='unchanged';return prior;}
  const id='s'+Object.keys(citations).length;citations[id]={file:r.path,revision,hash:r.hash,side,start,end,text:journal.content(revision).toString('utf8').slice(start,end)};aliases.set(key,id);return id;
 };
 const files=task.net.files.map(f=>{
  const side=(revision:number|null,text:string|null,perspective:'before'|'after')=>{
   if(revision===null||text===null)return [];
   const lines=text.match(/[^\n]*\n|[^\n]+$/g)??[],offsets=[0];for(const line of lines)offsets.push(offsets.at(-1)!+line.length);
   // Keep every changed line. Bound only optional context, including unusually long lines.
   const changed=f.hunks.map(h=>{const start=Math.max(0,(perspective==='before'?h.oldStart:h.newStart)-1),count=perspective==='before'?h.oldLines:h.newLines;return {start:Math.min(start,lines.length),end:Math.min(lines.length,start+count)};});
   const ranges=changed.map(r=>{
    let start=r.start,end=r.end,budget=1200;
    for(let n=0;n<3&&start>0;n++){if(lines[start-1].length>budget)break;budget-=lines[--start].length;}
    budget=1200;
    for(let n=0;n<3&&end<lines.length;n++){if(lines[end].length>budget)break;budget-=lines[end++].length;}
    return {start:offsets[start],end:offsets[end]};
   });
   const merge=(items:{start:number;end:number}[])=>{
    const merged:{start:number;end:number}[]=[];
    for(const range of items.sort((a,b)=>a.start-b.start)){const last=merged.at(-1);if(last&&range.start<=last.end)last.end=Math.max(last.end,range.end);else merged.push({...range});}
    return merged;
   };
   let selected=merge(ranges);
   if(/\.[cm]?[jt]sx?$/.test(f.path)){
    const source=new SourceSnapshot(new Map([[f.path,text]])).parse(f.path,text);
    if(!(source as any).parseDiagnostics?.length){
     const spans=changed.map(r=>({start:offsets[r.start],end:offsets[r.end]}));
     const semantic=semanticRanges(source,spans);
     const size=(items:{start:number;end:number}[])=>items.reduce((n,r)=>n+r.end-r.start,0);
     // Large enclosing declarations are not a license to send whole components/classes.
     if(size(semantic)<=6000&&size(semantic)<=size(selected)+2000)selected=merge([...semantic,...spans]);
    }
   }
   return selected.filter(r=>r.end>r.start).map(r=>add(revision,perspective,r.start,r.end));
  };
  return {file:f.path,operation:f.previousRevisionId===null?'created':f.currentRevisionId===null?'deleted':'modified',before:side(f.previousRevisionId,f.previousContent,'before'),after:side(f.currentRevisionId,f.currentContent,'after'),netHunks:f.hunks.map(h=>({beforeLine:h.oldStart,removed:h.oldLines,afterLine:h.newStart,added:h.newLines}))};
 });
 // The saved graph is a lookup aid, never a reason to rebuild a graph or trust stale claims.
 // Only explicitly referenced unchanged files with matching snapshot evidence are added.
 const graphContext:{label:string;citations:string[]}[]=[];
 const limitations=['All task net changes are included. Small JavaScript/TypeScript declarations may be included in full; large declarations and other files use bounded nearby context. Excerpts can omit enclosing conditions and dependencies; do not claim behavior that requires unseen code. Unshown code is not verified.','Agent replies describe claimed work; source citations support verification, not proof of runtime correctness.'];
 try{
  const filename=path.join(root,'.oneminute/graph.json');if((await fs.stat(filename)).size>2_000_000)throw Error('Graph exceeds lookup budget');
  const graph=JSON.parse(await fs.readFile(filename,'utf8')) as ProjectExplanation;
  const changed=new Set(files.map(f=>f.file));
  const relevant=graph.nodes.filter(n=>n.files.some(f=>changed.has(f)));
  const candidates=graph.evidence.filter(e=>!changed.has(e.file)&&agentResponse.includes(e.file)&&relevant.some(n=>n.evidenceIds.includes(e.id))).slice(0,3);
  if(candidates.length&&task.net.afterSnapshotId){
   const snapshot=new SnapshotReader(journal).inspectSnapshot(task.net.afterSnapshotId);
   for(const evidence of candidates){
    const entry=snapshot.files.find(f=>f.path===evidence.file&&f.status==='present');if(!entry?.revisionId||journal.revision(entry.revisionId).hash!==evidence.fileHash)continue;
    const text=journal.content(entry.revisionId).toString('utf8'),lines=text.match(/[^\n]*\n|[^\n]+$/g)??[];
    const start=lines.slice(0,evidence.startLine-1).join('').length,end=lines.slice(0,evidence.endLine).join('').length;
    if(evidence.startLine<1||evidence.endLine<evidence.startLine||end-start>6000||text.slice(start,end)!==evidence.text)continue;
    graphContext.push({label:'Supporting source referenced by the agent',citations:[add(entry.revisionId,'unchanged',start,end)]});
   }
  }
 }catch{/* Optional graph lookup: missing, malformed or oversized graph data cannot block explanation. */}
 if(!graphContext.length)limitations.push('No additional matching graph evidence was needed or available. Do not infer unseen dependencies.');
 return {files,citations,graphContext,limitations};
}
