import {defineConfig} from 'tsup';
export default defineConfig({
 entry:{cli:'src/cli.ts',index:'src/index.ts',hook:'src/agents/hook.ts',worker:'src/change-explanation/worker.ts'},
 format:['esm'],platform:'node',target:'node20',splitting:false,minify:true,sourcemap:false,clean:true,
 // npm dependencies remain external, including native better-sqlite3 bindings.
 dts:{entry:{index:'src/index.ts'}},
});
