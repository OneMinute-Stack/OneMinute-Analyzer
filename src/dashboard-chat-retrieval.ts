import {ChangeJournal} from './changes/store.js';
import path from 'node:path';
import {realpath} from 'node:fs/promises';
import {sourceContext} from './project-engine/source-context.js';
import {openProjectIndex} from './project-engine/service.js';
import ts from 'typescript';

export type SelectedChatCode={file:string;excerpts?:{text:string}[];before?:string;after?:string};
/** Parse selected source, including incomplete snippets; comments/literals are not search terms. */
export function selectedCodeSymbols(selection:SelectedChatCode){
 const calls=new Set<string>(),names=new Set<string>();
 for(const text of selection.excerpts?.map(e=>e.text)??[selection.after??selection.before??'']){
  const source=ts.createSourceFile(selection.file,text,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
  const visit=(node:ts.Node)=>{
   if(ts.isCallExpression(node)||ts.isNewExpression(node)){
    const target=node.expression;
    if(ts.isIdentifier(target))calls.add(target.text);
    else if(ts.isPropertyAccessExpression(target))calls.add(target.name.text);
   }
   if(ts.isIdentifier(node))names.add(node.text);
   ts.forEachChild(node,visit);
  };
  visit(source);
 }
 return [...new Set([...calls,...names])];
}

/** Source and relationship lookup for dashboard chat; the model never gets tools. */
export async function retrieveChatEvidence(root:string,query:string,paths:string[],snapshotId?:number,selection?:SelectedChatCode){
 root=await realpath(root);
 const database=path.join(root,'.oneminute','changes.sqlite');
 for(const file of [path.dirname(database),database]){
  try{if(await realpath(file)!==file)throw Error('Dashboard source paths must not contain symlinks');}
  catch(error:any){if(error.code==='ENOENT')return null;throw error;}
 }
 const symbols=selection?selectedCodeSymbols(selection):[];
 // Reserve room for the question even when a selection contains many identifiers.
 const search=symbols.length?symbols.join(' ').slice(0,350)+' '+query.slice(0,150):query.slice(0,500);
 const options={query:search,paths:[...new Set(paths)],snapshotId,maxBytes:18000};
 const journal=new ChangeJournal(database);
 try {
  if(journal.metadata("root")!==root)throw Error("Journal belongs to a different project");
  let index:Awaited<ReturnType<typeof openProjectIndex>>|undefined;
  try{
   if(snapshotId===undefined)index=await openProjectIndex(root);
   const committed=index?.index.committed();
   const loaded=index?(committed??await index.index.refresh()):undefined;
   // A selected-code explanation explicitly requests its direct implementation
   // dependencies. MCP path scopes themselves remain strict.
   const dependencyPaths=(files:string[])=>{
    const scope=new Set(files);
    if(selection&&loaded)for(const edge of loaded.navigator.edges){
     const from=loaded.navigator.nodeById.get(edge.from),to=loaded.navigator.nodeById.get(edge.to);
     if(from&&to&&files.includes(from.file)&&scope.size<12)scope.add(to.file);
    }
    return [...scope];
   };
   options.paths=dependencyPaths(options.paths);
   const result=await sourceContext(root,options,journal,loaded?.navigator);
   if(selection){
    // Resolve one more dependency layer from the retrieved implementations (for
    // example a hook's state actions). This is bounded, never a recursive crawl.
    const implementations=result.sources.filter((s:any)=>s.scope==='symbol'&&symbols.some(name=>selectedCodeSymbols({file:s.file,excerpts:[{text:s.text}]}).includes(name)));
    const dependencyNames=[...new Set<string>(implementations.flatMap((s:any)=>selectedCodeSymbols({file:s.file,excerpts:[{text:s.text}]})))].filter(name=>!symbols.includes(name));
    if(dependencyNames.length){
     const dependencies=await sourceContext(root,{...options,query:dependencyNames.join(' ').slice(0,350)+' '+search.slice(0,150),paths:dependencyPaths([...new Set<string>(implementations.map((s:any)=>s.file))])},journal,loaded?.navigator);
     const seen=new Set(result.sources.map((s:any)=>s.id));
     result.sources.push(...dependencies.sources.filter((s:any)=>!seen.has(s.id)));
    }
   }
   // Directly referenced implementations precede incidental file matches. Preserve
   // the engine's dependency ordering for ties, without introducing another search.
   const rank=(source:any)=>{
    const names=new Set(selectedCodeSymbols({file:source.file,excerpts:[{text:source.text}]}));
    return symbols.reduce((n,s)=>n+Number(names.has(s)),0);
   };
   const sources=symbols.length?[...result.sources].sort((a:any,b:any)=>rank(b)-rank(a)):result.sources;
   return sources.map((source:any)=>({
    implementationEvidence:{file:source.file,startLine:source.startLine,endLine:source.endLine,text:source.text,
     freshness:source.freshness,fileHash:source.fileHash,scope:source.scope,complete:source.complete,basis:source.basis,
     qualification:snapshotId===undefined?'Current project source; may differ from the selected captured change.':'Source from the selected captured snapshot.'},
   }));
  }finally{index?.close();}
 }finally{journal.close();}
}
