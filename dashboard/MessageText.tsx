import {Fragment} from 'react';

/** Render emphasis as React nodes; model output is never interpreted as HTML. */
export function MessageText({text}:{text:string}){
 // Leave code and escaped asterisks literal; unmatched streaming markers remain text.
 const parts=text.split(/(```[\s\S]*?```|`[^`\n]*`|\\\*|\*\*[^*]+\*\*)/g);
 return <>{parts.map((part,index)=>part.startsWith('**')&&part.endsWith('**')&&part.length>4
  ? <strong key={index}>{part.slice(2,-2)}</strong>
  : <Fragment key={index}>{part}</Fragment>)}</>;
}
