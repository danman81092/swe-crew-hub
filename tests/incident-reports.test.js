import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { PDFDocument } from 'pdf-lib';
import { registerIncidentReports, validateIncident } from '../incident-reports.js';
import { randomUUID } from 'node:crypto';

const signature='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7kAAAAAASUVORK5CYII=';
const data={request_id:randomUUID(),date:'2026-12-17',time:'14:30',project:'Test project',location:'Test site',types:['Near miss'],description:'Test description',reportDate:'2026-12-17',signature,photos:[]};
test('validation rejects missing fields and impossible dates',()=>{
  assert.throws(()=>validateIncident({...data,types:[]},{name:'Worker'}));
  assert.throws(()=>validateIncident({...data,date:'2026-02-30'},{name:'Worker'}));
  assert.throws(()=>validateIncident({...data,signature:'x'},{name:'Worker'}));
  assert.equal(validateIncident({...data,reporter:'Fake'},{name:'Worker'}).reporter,'Worker');
});
test('incident submission, privacy, review revisions and PDF downloads',async()=>{
  const db=new DatabaseSync(':memory:');db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1),(2),(3)");
  const app=express();app.use(express.json({limit:'10mb'}));
  const auth=(req,res,next)=>{const id=Number(req.get('X-User'));if(![1,2,3].includes(id))return res.sendStatus(401);req.user={id,name:'User '+id,role:id===3?'manager':'employee'};next()};
  const manager=(req,res,next)=>req.user.role==='manager'?next():res.sendStatus(403);
  registerIncidentReports({app,db,auth,manager,fail:(res,e)=>res.status(400).json({error:e.message})});
  const server=app.listen(0);
  await new Promise(resolve=>server.once('listening',resolve));
  const req=(url,id,method='GET',body)=>fetch('http://localhost:'+server.address().port+'/api/incidents'+url,{method,headers:{'X-User':id,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
  try{
    assert.equal((await req('',0)).status,401);
    assert.equal((await req('',1,'POST',{...data,description:''})).status,400);
    let response=await req('',1,'POST',data);assert.equal(response.status,200);let {id}=await response.json();
    assert.equal((await (await req('',1,'POST',data)).json()).id,id);
    assert.equal((await (await req('',1)).json()).length,1);
    assert.equal((await (await req('',2)).json()).length,0);
    assert.equal((await req('/'+id,2)).status,404);
    assert.equal((await req('/'+id+'/pdf',2)).status,404);
    assert.equal((await (await req('',3)).json()).length,1);
    const review={followup:'Review test',worksafe:'To be assessed',reviewDate:'2026-12-17',signature};
    assert.equal((await req('/'+id+'/review',1,'PUT',review)).status,403);
    assert.equal((await req('/'+id+'/review',3,'PUT',review)).status,200);
    assert.equal((await req('/'+id+'/review',3,'PUT',{...review,worksafe:'No'})).status,200);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM incident_review_history').get().n,2);
    let employee=await (await req('/'+id,1)).json();assert.equal(employee.review,undefined);assert.equal(employee.reviewed,true);
    let management=await (await req('/'+id,3)).json();assert.equal(management.review.worksafe,'No');
    const pdf=await req('/'+id+'/pdf',3);assert.equal(pdf.status,200);assert.match(pdf.headers.get('content-type'),/application\/pdf/);assert.ok((await PDFDocument.load(await pdf.arrayBuffer())).getPageCount()>0);
    assert.equal((await req('/'+id+'/pdf',1)).status,200);
  }finally{server.close();db.close()}
});
