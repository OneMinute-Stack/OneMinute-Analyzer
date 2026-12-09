import {deflateSync,inflateSync} from 'node:zlib';
const magic=Buffer.from('OMAG1\0');
const limit=256*1024*1024;
/** Dictionary references share repeated paths, hashes, IDs and property names; compression is lossless. */
export function encodeGraphValue(value:unknown):Buffer{
 const strings:string[]=[],ids=new Map<string,number>();
 const intern=(s:string)=>{let id=ids.get(s);if(id===undefined){id=strings.length;strings.push(s);ids.set(s,id);}return id;};
 const pack=(v:any):any=>{
  if(typeof v==='string')return [0,intern(v)];
  if(Array.isArray(v))return [1,...v.map(x=>pack(x??null))];
  if(v&&typeof v==='object')return [2,...Object.entries(v).filter(([,x])=>x!==undefined).flatMap(([k,x])=>[intern(k),pack(x)])];
  return v;
 };
 const root=pack(value),json=Buffer.from(JSON.stringify([strings,root]));
 if(json.length>limit)throw Error('Graph storage payload exceeds budget');
 return Buffer.concat([magic,deflateSync(json)]);
}
export function decodeGraphValue(value:string|Buffer):any{
 // Legacy JSON remains readable until an atomic migration publishes the compact representation.
 if(typeof value==='string')return JSON.parse(value);
 if(!value.subarray(0,magic.length).equals(magic))throw Error('Unsupported graph storage format');
 const [strings,root]=JSON.parse(inflateSync(value.subarray(magic.length),{maxOutputLength:limit}).toString('utf8'));
 if(!Array.isArray(strings)||!strings.every(s=>typeof s==='string'))throw Error('Invalid string dictionary');
 const str=(id:any)=>{if(!Number.isSafeInteger(id)||id<0||id>=strings.length)throw Error('Invalid graph reference');return strings[id];};
 const unpack=(v:any):any=>{
  if(!Array.isArray(v))return v;
  if(v[0]===0&&v.length===2)return str(v[1]);
  if(v[0]===1)return v.slice(1).map(unpack);
  if(v[0]===2&&v.length%2===1){const entries:[string,unknown][]=[];for(let i=1;i<v.length;i+=2)entries.push([str(v[i]),unpack(v[i+1])]);return Object.fromEntries(entries);}
  throw Error('Invalid graph value');
 };return unpack(root);
}
