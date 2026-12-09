import path from 'node:path';
/** Recognize the original OMA-generated launcher, never an arbitrary server named oma. */
export function legacyMcp(entry:any,root:string){
 return !!entry&&typeof entry.command==='string'&&path.isAbsolute(entry.command)&&/^node(?:\.exe)?$/.test(path.basename(entry.command))&&
  Array.isArray(entry.args)&&[3,5].includes(entry.args.length)&&typeof entry.args[0]==='string'&&path.isAbsolute(entry.args[0])&&/[\\/](?:dist|src)[\\/]cli\.[cm]?js$/.test(entry.args[0])&&
  entry.args[1]==='mcp'&&entry.args[2]===root&&(entry.args.length===3||entry.args[3]==='--db');
}
export function codexMcpBlock(text:string){
 const match=/^[ \t]*\[mcp_servers\.(?:oma|"oma")\][^\S\r\n]*\r?\n[\s\S]*?(?=^\s*\[|(?![\s\S]))/m.exec(text);
 return match?{text:match[0],start:match.index,end:match.index+match[0].length}:undefined;
}
export function legacyCodexBlock(block:string,root:string){
 const entry:Record<string,unknown>={};
 try{
  for(const line of block.split(/\r?\n/).slice(1)){
   if(!line.trim())continue;
   const m=/^\s*(command|args|startup_timeout_sec|tool_timeout_sec)\s*=\s*(.+?)\s*$/.exec(line);
   if(!m||m[1] in entry)return false;
   entry[m[1]]=JSON.parse(m[2]);
  }
 }catch{return false;}
 return legacyMcp(entry,root)&&entry.startup_timeout_sec===30&&entry.tool_timeout_sec===120;
}
