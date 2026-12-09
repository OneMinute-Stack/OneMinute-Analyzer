/** Resolved beside the source root in development and root-level chunks in dist. */
export const runtimeFile=(relative:string)=>{
 const built=relative==='./agents/hook.js'?'./hook.js':relative==='./change-explanation/worker.js'?'./worker.js':relative;
 return new URL(import.meta.url.endsWith('.ts')?relative:built,import.meta.url);
};
export const packageFile=(relative:string)=>new URL('../'+relative,import.meta.url);
