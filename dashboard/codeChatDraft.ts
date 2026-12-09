import type {CodeAttachment} from '../src/dashboard-chat.js';
const questions=new Map<string,string>();
const drafts=new Map<string,CodeAttachment>();
export function attachCodeToChat(taskId:string,code:CodeAttachment){
 drafts.set(taskId,code);questions.set(taskId,'Explain this code snippet in simple language.');
 const url=new URL(location.href);url.searchParams.set('request',taskId);url.searchParams.delete('change');url.hash='changes';
 history.pushState(null,'',url);window.dispatchEvent(new PopStateEvent('popstate'));window.dispatchEvent(new HashChangeEvent('hashchange'));
}
export function takeCodeDraft(taskId?:string){if(!taskId)return;return drafts.get(taskId);}

export function clearCodeDraft(taskId?:string){if(taskId){drafts.delete(taskId);questions.delete(taskId);}}

export function codeDraftQuestion(taskId?:string){return taskId?questions.get(taskId)??'':'';}
export function openAttachedCode(taskId:string,code:CodeAttachment,question:string){
 drafts.set(taskId,code);questions.set(taskId,question);
 const url=new URL(location.href);url.searchParams.set('request',taskId);url.searchParams.set('file',code.file);url.searchParams.set('codeSelection','1');url.searchParams.delete('change');url.hash='files';
 history.pushState(null,'',url);window.dispatchEvent(new PopStateEvent('popstate'));window.dispatchEvent(new HashChangeEvent('hashchange'));
}
