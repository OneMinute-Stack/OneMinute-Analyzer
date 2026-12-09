import type { DiffHunk } from '../changes/types.js';
import { ChangeJournal } from '../changes/store.js';
import { SnapshotReader } from '../changes/snapshots.js';
import { decodeText, exactDiff } from '../changes/diff.js';
import { AgentStore } from './store.js';

/** Request identity comes only from captured UserPromptSubmit, never file/timestamp clusters. */
export class RequestHistory {
  constructor(readonly journal: ChangeJournal) {}
  private available() { return !!this.journal.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_tasks'").get(); }
  private title(start:any,task:any){
    const titles=this.journal.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_request_titles'").get();
    const row=titles&&task.sessionId&&task.turnId ? this.journal.db.prepare('SELECT title FROM agent_request_titles WHERE sessionId=? AND turnId=?').get(task.sessionId,task.turnId) as {title:string}|undefined : undefined;
    return row?.title??start.payload.prompt.title??`${start.payload.provider==='codex'?'Codex':'Claude Code'} request`;
  }
  list(limit=100) {
    if (!Number.isInteger(limit)||limit<1||limit>10000) throw Error('Invalid limit');
    if (!this.available()) return {requests:[],unassignedChanges:(this.journal.db.prepare('SELECT COUNT(*) AS n FROM changes').get() as {n:number}).n};
    const store=new AgentStore(this.journal,false);
    const requests=store.tasks(limit).map(task=>{
      const start=store.evidence(task.startEventId);
      const counts=this.journal.db.prepare('SELECT COUNT(DISTINCT a.changeId) AS transitions,COUNT(DISTINCT c.path) AS files FROM agent_associations a JOIN changes c ON c.id=a.changeId WHERE a.taskId=?').get(task.id) as {transitions:number;files:number};
      return {...task,identityBasis:start.payload.source==='codex-session-log'?'native-session-turn':'native-prompt-event',provider:start.payload.provider,
        title:this.title(start,task),
        prompt:{retained:false as const,present:start.payload.prompt.present,titleRetained:!!start.payload.prompt.title},
        startedAt:start.receivedAt,completedAt:task.endEventId?store.evidence(task.endEventId).receivedAt:null,...counts,interpretationStatus:'not-generated' as const};
    });
    const unassigned=this.journal.db.prepare('SELECT COUNT(*) AS n FROM changes c WHERE NOT EXISTS(SELECT 1 FROM agent_associations a WHERE a.changeId=c.id)').get() as {n:number};
    return {requests,unassignedChanges:unassigned.n};
  }
  inspect(id:string) {
    // One read transaction fixes the association watermark and both boundary pointers.
    return this.journal.db.transaction(()=>{
      if (!this.available()) throw Error('Task history unavailable');
      const store=new AgentStore(this.journal,false), history=store.inspect(id);
      const task=history.task,start=store.evidence(task.startEventId),end=task.endEventId?store.evidence(task.endEventId):null;
      const links=this.journal.db.prepare('SELECT * FROM event_snapshots WHERE eventId=? OR eventId=?').all(task.startEventId,task.endEventId) as {eventId:string;observationId:number;quality:string}[];
      const before=links.find(l=>l.eventId===task.startEventId),after=links.find(l=>l.eventId===task.endEventId);
      const transitions=history.associations.sort((a,b)=>a.changeId-b.changeId);
      const files=[...new Set(transitions.map(a=>a.diff.path as string))].map(path=>({path,changeIds:transitions.filter(a=>a.diff.path===path).map(a=>a.changeId)}));
      const netFiles:{path:string;previousRevisionId:number|null;currentRevisionId:number|null;previousContent:string|null;currentContent:string|null;status:string;addedLines:number|null;removedLines:number|null;hunks:DiffHunk[]}[]=[];
      const net={status:'unavailable',reason:task.state==='active'&&['observed','synchronized'].includes(task.boundaryQuality)?'This request is still running. The task-level net diff will be available after completion.':start.payload.source==='codex-session-log'?'Capture began mid-request or a boundary was missed. Only changes actually observed are retained.':'Reliable native boundary snapshots are required.',beforeSnapshotId:before?.observationId??null,afterSnapshotId:after?.observationId??null,files:netFiles,scopeChanges:[] as string[],attribution:'unknown' as const};
      // Persisted boundary evidence survives a collector restart. Legacy collectors
      // marked the task missing on every restart even when both snapshots remained valid.
      if(task.state!=='active'&&task.state!=='incomplete'&&before&&after&&['synchronized','observed'].includes(before.quality)&&['synchronized','observed'].includes(after.quality)) {
        const reader=new SnapshotReader(this.journal),a=reader.inspectSnapshot(before.observationId),b=reader.inspectSnapshot(after.observationId);
        if(a.full&&b.full&&!a.coverage.unavailable.length&&!b.coverage.unavailable.length&&![...a.files,...b.files].some(f=>f.status==='unavailable')) {
          const old=new Map(a.files.map(f=>[f.path,f])),next=new Map(b.files.map(f=>[f.path,f]));
          for(const path of [...new Set([...old.keys(),...next.keys()])].sort()) {
            const x=old.get(path),y=next.get(path);
            if(x?.status==='excluded'||y?.status==='excluded'){if(x?.status!==y?.status)net.scopeChanges.push(path);continue;}
            const previousRevisionId=x?.status==='present'?x.revisionId:null,currentRevisionId=y?.status==='present'?y.revisionId:null;
            if(previousRevisionId===currentRevisionId)continue;
            // Identical bytes at different occurrences are a net revert, still retained in transitions.
            if(previousRevisionId&&currentRevisionId&&this.journal.revision(previousRevisionId).hash===this.journal.revision(currentRevisionId).hash)continue;
            const previousContent=previousRevisionId?decodeText(this.journal.content(previousRevisionId)):null,currentContent=currentRevisionId?decodeText(this.journal.content(currentRevisionId)):null;
            const binary=(previousRevisionId!==null&&previousContent===null)||(currentRevisionId!==null&&currentContent===null);
            const diff=binary?null:exactDiff(previousContent??'',currentContent??'');
            netFiles.push({path,previousRevisionId,currentRevisionId,previousContent,currentContent,status:binary?'binary':diff?'exact':'limited',addedLines:diff?.addedLines??null,removedLines:diff?.removedLines??null,hunks:diff?.hunks??[]});
          }
          net.status='available';net.reason=before.quality==='observed'||after.quality==='observed'?'Net diff between snapshots taken when native session events were observed; asynchronous capture may miss changes before the start snapshot or include changes after completion.':'Observed project-state difference across synchronized native boundaries; not an authorship claim.';
        } else net.reason='Boundary snapshots are partial or contain unreadable inputs.';
      }
      return {schemaVersion:1,request:{...task,provider:start.payload.provider,identityBasis:start.payload.source==='codex-session-log'?'native-session-turn':'native-prompt-event',title:this.title(start,task),prompt:{retained:false,present:start.payload.prompt.present,titleRetained:!!start.payload.prompt.title}},
        boundaries:{startEventId:task.startEventId,endEventId:task.endEventId,startCursor:task.startCursor,endCursor:task.endCursor,quality:task.boundaryQuality,startReceivedAt:start.receivedAt,endReceivedAt:end?.receivedAt??null},
        associationWatermark:Math.max(0,...history.associationHistory.map(a=>a.id)),files,transitions,associationHistory:history.associationHistory,net,
        interpretation:{status:'not-generated',features:[],behavior:[]},
        coverage:['Task membership records observed changes within native boundaries; manual edits and concurrent agent work may be included.','Operation attribution is separate from task membership.','No behavioral or feature interpretation has been generated.']};
    })();
  }
}
