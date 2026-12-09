import {emptyTotals,mergeTotals,type UsageTotals} from '../src/usage-types.js';
export type DayRow={day:string;agent:string;model:string;category?:'code-explanation'|'chatbot'|'other';totals:UsageTotals};
export type ProjectUsage={timezone:string;days:DayRow[];coverage:string;warnings?:string[]};
export const totalRows=(rows:DayRow[])=>rows.reduce((sum,row)=>mergeTotals(sum,row.totals),emptyTotals());
export function activity(rows:DayRow[],year:number,mode:'daily'|'weekly'|'cumulative',today=new Date().toISOString().slice(0,10)){
 const daily=new Map<string,UsageTotals>();
 for(const row of rows)daily.set(row.day,mergeTotals(daily.get(row.day)??emptyTotals(),row.totals));
 const start=`${year}-01-01`,end=`${year}-12-31`;
 let cumulative=rows.filter(r=>r.day<start).reduce((n,r)=>n+r.totals.values.totalTokens,0);
 const points:{start:string;end:string;tokens:number;requests:number;missing:number;reported:number}[]=[];
 for(let date=new Date(start+'T00:00:00Z');date.toISOString().slice(0,10)<=end;date.setUTCDate(date.getUTCDate()+1)){
  const day=date.toISOString().slice(0,10);if(day>today)break;
  const t=daily.get(day)??emptyTotals();cumulative+=t.values.totalTokens;
  const point={start:day,end:day,tokens:mode==='cumulative'?cumulative:t.values.totalTokens,requests:t.requests,missing:t.unreportedRequests,reported:t.reported.totalTokens};
  if(mode==='weekly'&&points.length&&date.getUTCDay()!==1){const last=points.at(-1)!;last.end=day;last.tokens+=point.tokens;last.requests+=point.requests;last.missing+=point.missing;last.reported+=point.reported;}
  else points.push(point);
 }
 return points;
}
