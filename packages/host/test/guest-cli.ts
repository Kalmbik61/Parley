/** Synthetic ACP v1 / Codex app-server peer; no account or external service. */
export const guestCliFixture = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const emit = x => process.stdout.write(JSON.stringify(x) + '\\n');
const codex = process.argv[2] === 'codex';
const id = 'synthetic-provider-session';
let pendingTurn;
const finishPermission = value => {
 if (codex) {
   emit({method:'item/completed',params:{threadId:id,turnId:pendingTurn,item:{type:'agentMessage',phase:'final_answer',text:value}}});
   emit({method:'turn/completed',params:{threadId:id,turn:{id:pendingTurn,status:'completed'}}});
 } else {
   emit({method:'session/update',params:{sessionId:id,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:value}}}});
   emit({jsonrpc:'2.0',id:pendingTurn,result:{stopReason:'end_turn'}});
 }
};
rl.on('line', line => {
 const r = JSON.parse(line), p = r.params || {};
 if (!r.method) {
   if (r.id === 'current-approval') finishPermission(codex ? (r.result?.decision === 'accept' ? 'approved:once' : 'declined')
     : (r.result?.outcome?.optionId === 'once' ? 'approved:once' : 'declined'));
   return;
 }
 const result = value => emit({jsonrpc:'2.0', id:r.id, result:value});
 if (r.method === 'initialize') return result(codex ? {userAgent:'synthetic'} : {protocolVersion:1,authMethods:[{id:'cached_token'}]});
 if (r.method === 'initialized') return;
 if (r.method === 'thread/start') return result({thread:{id}});
 if (r.method === 'session/new') return result({sessionId:id, configOptions:[{id:'model',category:'model',type:'select',options:[{value:'synthetic-model'},{value:'openai/synthetic-model'}]},{id:'thought',category:'thought_level',type:'select',options:[{value:'high'}]}]});
 if (r.method === 'session/set_config_option') return result({configOptions:[]});
 if (r.method === 'turn/start') {
   if (process.env.SYNTHETIC_EXIT_DURING_START === '1') return process.exit(1);
   result({turn:{id:'turn-'+r.id}});
   if (process.env.SYNTHETIC_APPROVAL === '1') {
     pendingTurn='turn-'+r.id;
     emit({id:'stale-approval',method:'item/fileChange/requestApproval',params:{threadId:id,turnId:'old-turn',itemId:'old-item'}});
     return emit({id:'current-approval',method:'item/fileChange/requestApproval',params:{threadId:id,turnId:pendingTurn,itemId:'current-item'}});
   }
   emit({method:'item/completed',params:{threadId:'foreign',turnId:'turn-'+r.id,item:{type:'agentMessage',phase:'final_answer',text:'FOREIGN'}}});
   emit({method:'item/completed',params:{threadId:id,turnId:'turn-'+r.id,item:{type:'agentMessage',phase:'commentary',text:'HIDDEN_THOUGHT'}}});
   emit({method:'item/completed',params:{threadId:id,turnId:'turn-'+r.id,item:{type:'agentMessage',phase:'final_answer',text:JSON.stringify(p.input)}}});
   return emit({method:'turn/completed',params:{threadId:id,turn:{id:'turn-'+r.id,status:'completed'}}});
 }
 if (r.method === 'session/prompt') {
   if (process.env.SYNTHETIC_APPROVAL === '1') {
     pendingTurn=r.id;
     return emit({jsonrpc:'2.0',id:'current-approval',method:'session/request_permission',params:{sessionId:id,
       toolCall:{toolCallId:'current-item',kind:'edit',title:'Synthetic edit',rawInput:{path:'synthetic.txt'}},
       options:[{optionId:'always',kind:'allow_always',name:'Always'},{optionId:'once',kind:'allow_once',name:'Once'}]}});
   }
   emit({method:'session/update',params:{sessionId:'foreign',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'FOREIGN'}}}});
   emit({method:'session/update',params:{sessionId:id,update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'HIDDEN_THOUGHT'}}}});
   emit({method:'session/update',params:{sessionId:id,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(p.prompt)}}}});
   return result({stopReason:'end_turn'});
 }
 emit({jsonrpc:'2.0',id:r.id,error:{code:-32601,message:'unsupported'}});
});
`;
