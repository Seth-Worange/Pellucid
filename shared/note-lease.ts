export type NoteAccess = 'local' | 'ready' | 'editing' | 'busy' | 'lost' | 'limit' | 'offline' | 'conflict' | 'pending' | 'unavailable';
export type NoteLeaseCommand = { action:'status'|'start'|'renew'|'finish'; client:string };
export type NoteLeaseReply = {
  state:NoteAccess;
  validFor?:number;
  note?:{body:string;revision:number};
};
