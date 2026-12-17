import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import fs from 'node:fs';

export const incidentTypes = ['Injury','Near miss','Plant/property damage','Environmental','Other'];
const outcomes = ['To be assessed','Yes','No'];
const text = (v, label, max, required=false) => {
  if(v == null) v='';
  if(typeof v !== 'string' || v.length>max || (required&&!v.trim())) throw Error('Enter '+label);
  return v.trim();
};
const day = (v,label,required=false) => {
  v=text(v,label,10,required);
  if(v && (!/^\d{4}-\d{2}-\d{2}$/.test(v)||!Number.isFinite(Date.parse(v))||new Date(v).toISOString().slice(0,10)!==v))throw Error('Enter a valid '+label);
  return v;
};
function image(v,kind,max,required=false){
  if(!v&&!required)return '';
  if(typeof v!=='string'||v.length>max||!new RegExp('^data:image/'+kind+';base64,[A-Za-z0-9+/]+={0,2}$').test(v))throw Error('Invalid '+(kind==='png'?'signature':'photo'));
  const b=Buffer.from(v.split(',')[1],'base64');
  if(kind==='png' ? b.subarray(0,8).toString('hex')!=='89504e470d0a1a0a' : b.subarray(0,2).toString('hex')!=='ffd8')throw Error('Invalid image');
  return v;
}
export function validateIncident(body,actor){
  if(!body||typeof body!=='object')throw Error('Invalid report');
  const time=text(body.time,'incident time',5,true);
  if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(time))throw Error('Enter a valid incident time');
  if(!Array.isArray(body.types)||!body.types.length||body.types.some(t=>!incidentTypes.includes(t)))throw Error('Select an incident type');
  if(!Array.isArray(body.photos)||body.photos.length>8)throw Error('Attach no more than 8 photos');
  return {date:day(body.date,'incident date',true),time,project:text(body.project,'project',300,true),location:text(body.location,'location',300,true),
    people:text(body.people,'person(s) involved',1000),types:[...new Set(body.types)],description:text(body.description,'what happened',6000,true),
    injury:text(body.injury,'injury or damage details',3000),action:text(body.action,'immediate action taken',3000),
    witnesses:text(body.witnesses,'witness names',1000),supervisor:text(body.supervisor,'supervisor notified',300),
    reporter:actor.name,reportDate:day(body.reportDate,'report date',true),signature:image(body.signature,'png',500000,true),
    photos:body.photos.map(p=>image(p,'jpeg',400000,true))};
}
export function validateReview(body,actor){
  if(!body||!outcomes.includes(body.worksafe))throw Error('Select WorkSafe notification assessment');
  return {followup:text(body.followup,'follow-up and corrective actions',6000,true),assigned:text(body.assigned,'action assigned to',300),
    due:day(body.due,'due date'),worksafe:body.worksafe,reviewer:actor.name,reviewDate:day(body.reviewDate,'review date',true),
    signature:image(body.signature,'png',500000,true)};
}
export function registerIncidentReports({app,db,auth,manager,fail}){
  db.exec(`CREATE TABLE IF NOT EXISTS incident_reports (
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), request_id TEXT NOT NULL,
    data TEXT NOT NULL, review TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id,request_id)
  ); CREATE TABLE IF NOT EXISTS incident_review_history (
    id INTEGER PRIMARY KEY, incident_id INTEGER NOT NULL REFERENCES incident_reports(id),
    review TEXT NOT NULL, saved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  app.use('/api/incidents',(_req,res,next)=>{res.set('Cache-Control','no-store');next()});
  const access=(req,res,next)=>{
    const row=db.prepare('SELECT * FROM incident_reports WHERE id=? AND (?=1 OR user_id=?)').get(Number(req.params.id),Number(req.user.role==='manager'),req.user.id);
    if(!row)return res.status(404).json({error:'Incident report not found'});
    req.incident=row;next();
  };
  const detail=(row,actor)=>({id:row.id,created_at:row.created_at,data:JSON.parse(row.data),reviewed:!!row.review,
    ...(actor.role==='manager'?{review:row.review?JSON.parse(row.review):null}:{})});
  app.get('/api/incidents',auth,(req,res)=>{
    const rows=db.prepare("SELECT id, created_at, json_extract(data,'$.date') date, json_extract(data,'$.project') project, json_extract(data,'$.reporter') reporter, json_extract(data,'$.types') types, review IS NOT NULL reviewed FROM incident_reports WHERE (?=1 OR user_id=?) ORDER BY id DESC").all(Number(req.user.role==='manager'),req.user.id);
    res.json(rows.map(r=>({...r,types:JSON.parse(r.types)})));
  });
  app.post('/api/incidents',auth,(req,res)=>{try{
    const token=req.body?.request_id;
    if(typeof token!=='string'||!(/^[a-f0-9-]{36}$/i.test(token)))throw Error('Invalid report reference');
    const old=db.prepare('SELECT id FROM incident_reports WHERE user_id=? AND request_id=?').get(req.user.id,token);
    if(old)return res.json({id:old.id});
    const data=validateIncident(req.body,req.user);
    const result=db.prepare('INSERT INTO incident_reports(user_id,request_id,data) VALUES (?,?,?)').run(req.user.id,token,JSON.stringify(data));
    res.json({id:Number(result.lastInsertRowid)});
  }catch(e){fail(res,e)}});
  app.get('/api/incidents/:id',auth,access,(req,res)=>res.json(detail(req.incident,req.user)));
  app.put('/api/incidents/:id/review',auth,manager,access,(req,res)=>{try{
    const review=validateReview(req.body,req.user);
    const json=JSON.stringify(review);
    db.exec('SAVEPOINT incident_review');
    try{
      db.prepare('INSERT INTO incident_review_history(incident_id,review) VALUES (?,?)').run(req.incident.id,json);
      db.prepare('UPDATE incident_reports SET review=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(json,req.incident.id);
      db.exec('RELEASE incident_review');
    }catch(e){db.exec('ROLLBACK TO incident_review; RELEASE incident_review');throw e}
    res.json({ok:true});
  }catch(e){fail(res,e)}});
  app.get('/api/incidents/:id/pdf',auth,access,async(req,res)=>{try{
    const report=detail(req.incident,req.user);let logo;
    try{logo=fs.readFileSync('public/logo.jpg')}catch{}
    const bytes=await createIncidentPdf(report,logo);
    res.type('application/pdf').attachment('SWE_Incident_Report_'+report.id+'_'+report.data.date+'.pdf').send(Buffer.from(bytes));
  }catch(e){console.error('Incident PDF generation failed:',e.message);res.status(500).json({error:'Could not generate incident PDF'})}});
}

const fmt=v=>v?String(v).replace(/^(\d{4})-(\d{2})-(\d{2})$/,'$3/$2/$1'):'Not recorded';
export async function createIncidentPdf(report,logoBytes){
  const doc=await PDFDocument.create(), normal=await doc.embedFont(StandardFonts.Helvetica), bold=await doc.embedFont(StandardFonts.HelveticaBold);
  doc.setTitle('SWE Incident Report '+report.id);doc.setAuthor('South West Earthworks Pty Ltd');
  const navy=rgb(.025,.13,.24),blue=rgb(.055,.42,.72),ink=rgb(.1,.15,.2),white=rgb(1,1,1);
  const W=595.28,H=841.89,M=42;let p,y,logo;
  if(logoBytes)try{logo=await doc.embedJpg(logoBytes)}catch{}
  function page(){
    p=doc.addPage([W,H]);p.drawRectangle({x:0,y:H-83,width:W,height:83,color:navy});
    let x=M;if(logo){let s=Math.min(72/logo.width,52/logo.height);p.drawRectangle({x:M,y:H-70,width:80,height:58,color:white});p.drawImage(logo,{x:M+4,y:H-67,width:logo.width*s,height:logo.height*s});x+=92}
    p.drawText('SOUTH WEST EARTHWORKS PTY LTD',{x,y:H-30,font:bold,size:11,color:white});
    p.drawText('Incident Report #'+report.id,{x,y:H-57,font:bold,size:22,color:white});y=H-108;
  }
  function ensure(h){if(!p||y-h<45)page()}
  function line(value,font=normal,size=11,color=ink){
    value=[...String(value??'').replace(/\r/g,'').replace(/\t/g,' ')].map(c=>{if(c==='\n')return c;try{font.encodeText(c);return c}catch{return '?'}}).join('');
    for(const para of value.split('\n')){let current='';for(const char of para){if(current&&font.widthOfTextAtSize(current+char,size)>W-2*M){ensure(17);p.drawText(current,{x:M,y,font,size,color});y-=16;current=''}current+=char}ensure(17);p.drawText(current,{x:M,y,font,size,color});y-=16}
  }
  function field(label,value){ensure(38);line(label,bold,10);line(value||'Not recorded');y-=7}
  function heading(label){ensure(55);y-=10;line(label,bold,15,blue);y-=8}
  async function picture(data,kind,label,maxW,maxH){if(!data)return;let im;try{im=await (kind==='png'?doc.embedPng(Buffer.from(data.split(',')[1],'base64')):doc.embedJpg(Buffer.from(data.split(',')[1],'base64')))}catch{field(label,'Image could not be rendered');return}
    let s=Math.min(maxW/im.width,maxH/im.height,1),h=im.height*s;ensure(h+35);line(label,bold,10);p.drawImage(im,{x:M,y:y-h,width:im.width*s,height:h});y-=h+15;
  }
  let d=report.data;page();heading('1. Incident details');field('Date and time',fmt(d.date)+' · '+((Number(d.time.slice(0,2))%12)||12)+d.time.slice(2)+' '+(Number(d.time.slice(0,2))<12?'AM':'PM'));field('Project',d.project);field('Location',d.location);field('Person(s) involved',d.people);field('Incident type',d.types.join(', '));heading('2. Description of incident');field('What happened?',d.description);
  heading('3. Injury, damage or immediate action');field('Injury / damage',d.injury);field('Treatment / action taken',d.action);field('Witnesses',d.witnesses);field('Supervisor notified',d.supervisor);field('Photos attached',d.photos.length?String(d.photos.length):'No');
  heading('4. Report completed by');field('Name and date',d.reporter+' · '+fmt(d.reportDate));await picture(d.signature,'png','Signature',260,80);
  if(report.review){let r=report.review;heading('5. Management follow-up');field('Follow-up and corrective actions',r.followup);field('Assigned to',r.assigned);field('Due date',fmt(r.due));field('WorkSafe notification required?',r.worksafe);field('Reviewed by',r.reviewer+' · '+fmt(r.reviewDate));await picture(r.signature,'png','Management signature',260,80)}
  if(d.photos.length){heading('Incident photos');for(let i=0;i<d.photos.length;i++)await picture(d.photos[i],'jpeg','Photo '+(i+1),W-2*M,360)}
  const pages=doc.getPages();pages.forEach((pg,i)=>pg.drawText('Confidential incident record  |  Page '+(i+1)+' of '+pages.length,{x:M,y:23,font:normal,size:9,color:ink}));
  return doc.save();
}
