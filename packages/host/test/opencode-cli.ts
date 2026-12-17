/** A native v2-shaped child for boundary tests; all identities and credentials are synthetic. */
export const openCodeCliFixture = (port: number, readOnly = false, providerID = 'fixture') => `
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
let stream, seq = 0, count = 0, pending;
const emit = (type, data, durable = true) => stream.write('data: ' + JSON.stringify({id:'evt_'+(++seq),type,data,...(durable?{durable:{seq}}:{})}) + '\\n\\n');
const server = createServer(async (req, res) => {
  if (req.headers.authorization !== 'Basic ' + Buffer.from('opencode:'+process.env.OPENCODE_PASSWORD).toString('base64')) { res.writeHead(401).end(); return; }
  let raw=''; for await (const part of req) raw+=part;
  const body=raw?JSON.parse(raw):{};
  const json = data => {res.setHeader('content-type','application/json');res.end(JSON.stringify({data}));};
  if(req.url==='/api/event') {stream=res;res.writeHead(200,{'content-type':'text/event-stream'});emit('server.connected',{});return;}
  if(req.url==='/api/integration') return json([{id:${JSON.stringify(providerID)}}]);
  if(req.url==='/api/model') return json([{id:'test-model',providerID:${JSON.stringify(providerID)},enabled:true,variants:[]}]);
  if(req.url==='/api/credential') return json({id:'cred_fixture'});
  if(req.url==='/api/session' && req.method==='POST') return json({id:'ses_fixture',model:body.model,location:{directory:process.cwd()}});
  if(req.url==='/api/session/ses_fixture/prompt') {
    count++;json({id:body.id});
    setTimeout(()=>{
      emit('session.text.ended',{sessionID:'ses_other',assistantMessageID:'msg_foreign',ordinal:0,text:'FOREIGN'});
      emit('session.inbox.delivered',{sessionID:'ses_fixture',inboxID:'msg_old'});
      emit('session.execution.succeeded',{sessionID:'ses_fixture'});
      emit('session.inbox.delivered',{sessionID:'ses_fixture',inboxID:body.id});
      emit('session.step.started',{sessionID:'ses_fixture',assistantMessageID:'msg_tool',model:{providerID:${JSON.stringify(providerID)},id:'test-model'}});
      emit('session.text.ended',{sessionID:'ses_fixture',assistantMessageID:'msg_tool',ordinal:0,text:'PRIVATE TOOL COMMENTARY'});
      pending=()=>{
        emit('session.step.started',{sessionID:'ses_fixture',assistantMessageID:'msg_final_'+count,model:{providerID:${JSON.stringify(providerID)},id:'test-model'}});
        emit('session.text.ended',{sessionID:'ses_fixture',assistantMessageID:'msg_final_'+count,ordinal:0,text:'Answer '+count+' fixture-key'});
        emit('session.execution.succeeded',{sessionID:'ses_fixture'});
      };
      emit('permission.asked',{sessionID:'ses_fixture',id:'ask_fixture',action:${JSON.stringify(readOnly ? 'edit' : 'shell')},resources:['echo fixture']},false);
    },10);return;
  }
  if(req.url.endsWith('/permission/ask_fixture/reply')) {appendFileSync('decisions.log',JSON.stringify(body)+'\\n');json(body);pending();return;}
  if(req.url.endsWith('/interrupt')) {json({});emit('session.execution.interrupted',{sessionID:'ses_fixture'});return;}
  res.writeHead(404).end();
});
server.listen(${port},'127.0.0.1',()=>console.log(JSON.stringify({url:'http://127.0.0.1:${port}'})));
process.stdin.resume();process.stdin.on('end',()=>{server.closeAllConnections();server.close(()=>process.exit());});
`;
