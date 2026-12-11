import type {ChangeJournal} from './changes/store.js';
export const USAGE_RECEIPT_DAYS=90;
export const USAGE_RECEIPT_LIMIT=200000;
export const USAGE_RECEIPT_BYTES=64*1024*1024;
/** Seal complete old UTC days only after ingestion. Lifetime aggregates survive.
 * The monotonic watermark prevents pruned receipts from being replayed into totals.
 * Corrections/backfills before it are intentionally no longer accepted. */
export function compactUsage(journal:ChangeJournal,now=Date.now()){
 const day=new Date(now-USAGE_RECEIPT_DAYS*86400000).toISOString().slice(0,10),db=journal.db;
 return db.transaction(()=>{
  const prior=journal.metadata('usageSealedBefore')??'';
  const cutoff=prior>day?prior:day;
  const deleted=db.prepare("DELETE FROM project_usage_receipts WHERE json_extract(payload,'$.day')<?").run(cutoff).changes;
  journal.setMetadata('usageSealedBefore',cutoff);
  const size=db.prepare('SELECT COUNT(*) count,COALESCE(SUM(length(CAST(payload AS BLOB))),0) bytes FROM project_usage_receipts').get() as {count:number;bytes:number};
  journal.setMetadata('usageReceiptSize',JSON.stringify(size));
  return {deleted,sealedBefore:cutoff,...size};
 })();
}
