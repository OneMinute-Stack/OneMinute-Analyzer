export type ExplanationConcern={text:string;citations:string[];kind?:'potential_bug'|'contradiction'|'unverified'};
/** Older records did not distinguish bugs from missing evidence. Preserve them as notes,
 * rather than guessing severity from keywords or running another model request. */
export function concernPresentation(concerns:ExplanationConcern[]){
 return {warnings:concerns.filter(c=>c.kind==='potential_bug'||c.kind==='contradiction'),details:concerns.filter(c=>c.kind!=='potential_bug'&&c.kind!=='contradiction')};
}
