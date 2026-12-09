import {diffArrays} from 'diff';
export type ModelCitation={file:string;side:string;startLine:number;text:string};
type Segment={kind:'shared'|'before-only'|'after-only'|'context';before?:string;after?:string;citation?:string;text:string};
/** Lossless wire representation. Local immutable citations retain their full source text. */
export function sourcePayload(citations:Record<string,ModelCitation>){
 const metadata=Object.fromEntries(Object.entries(citations).map(([id,{text,...rest}])=>[id,{...rest,characters:text.length}]));
 const files=[...new Set(Object.values(citations).map(c=>c.file))];
 const source=files.map(file=>{
  const entries=Object.entries(citations).filter(([,c])=>c.file===file);
  const tokens=(side:string)=>entries.filter(([,c])=>c.side===side).flatMap(([id,c])=>(c.text.match(/[^\n]*\n|[^\n]+$/g)??[]).map(text=>({id,text})));
  const before=tokens('before'),after=tokens('after'),segments:Segment[]=[];
  const add=(segment:Segment)=>{const last=segments.at(-1);if(last&&last.kind===segment.kind&&last.before===segment.before&&last.after===segment.after&&last.citation===segment.citation)last.text+=segment.text;else segments.push(segment);};
  let oldIndex=0,newIndex=0;
  // Compare excerpts, not complete files: unmatched text is side-only coverage,
  // never proof of deletion/addition. Preserve exact tokens and citation identity.
  for(const change of diffArrays(before.map(t=>t.text),after.map(t=>t.text))){
   for(const text of change.value){
    if(change.removed)add({kind:'before-only',before:before[oldIndex++].id,text});
    else if(change.added)add({kind:'after-only',after:after[newIndex++].id,text});
    else add({kind:'shared',before:before[oldIndex++].id,after:after[newIndex++].id,text});
   }
  }
  for(const [id,c] of entries)if(c.side!=='before'&&c.side!=='after')add({kind:'context',citation:id,text:c.text});
  return {file,segments};
 });
 return {citations:metadata,source};
}
