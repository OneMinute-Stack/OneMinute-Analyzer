import type {FunctionalExplanation,RequestCitation} from '../src/change-explanation/request.js';

// Presentation only: extract complete sentences verbatim; never synthesize behavior or edges.
export function completeSentences(text:string):string[]{
 return (text.match(/[^.!?]+[.!?](?=\s|$)/g)??[]).map(s=>s.trim()).filter(Boolean);
}
export function behaviorPresentation(explanation:FunctionalExplanation,citations:Record<string,RequestCitation>){
 const supporting=(file:string)=>/(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[^.]+$|\.(?:md|mdx|txt)$/i.test(file);
 const support=explanation.groups.filter(g=>g.citations.length>0&&g.citations.every(id=>citations[id]&&supporting(citations[id].file)));
 const groups=explanation.groups.filter(g=>!support.includes(g));
 const ids=new Set(groups.map(g=>g.id));
 const relationships=explanation.relationships.filter(r=>ids.has(r.source)&&ids.has(r.target));
 return {groups,support,relationships};
}
