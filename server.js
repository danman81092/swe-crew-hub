import { registerIncidentReports } from './incident-reports.js';
import { registerProjects } from './projects.js';
import { registerJobSwms } from './job-swms.js';
import { registerXero } from './xero.js';
import express from 'express';
import webpush from 'web-push';
import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import helmet from 'helmet';
import {rateLimit} from 'express-rate-limit';
import path from 'node:path';
import fs from 'node:fs';
import { createServiceHistoryPdf, serviceHistoryFilename } from './service-history-pdf.js';
import { createToolboxPdf, toolboxFilename } from './toolbox-pdf.js';
const app=express(), PORT=process.env.PORT||3000;
fs.mkdirSync(process.env.DATA_DIR||'./data',{recursive:true});
const db=new Database(path.join(process.env.DATA_DIR||'./data','swe.sqlite'));
db.pragma('journal_mode = WAL'); db.pragma('foreign_keys = ON');
db.exec(`CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE COLLATE NOCASE,pin_hash TEXT NOT NULL,role TEXT NOT NULL CHECK(role IN ('employee','manager')),active INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY,user_id INTEGER NOT NULL,expires_at INTEGER NOT NULL,FOREIGN KEY(user_id) REFERENCES users(id));
CREATE TABLE IF NOT EXISTS catalog(id INTEGER PRIMARY KEY,kind TEXT NOT NULL CHECK(kind IN ('job','machine','material')),name TEXT NOT NULL,unit TEXT,active INTEGER DEFAULT 1,UNIQUE(kind,name));
CREATE TABLE IF NOT EXISTS records(id INTEGER PRIMARY KEY,user_id INTEGER NOT NULL,type TEXT NOT NULL CHECK(type IN ('timesheet','docket')),date TEXT NOT NULL,week TEXT,status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','submitted','approved','returned')),data TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,submitted_at TEXT,approved_by INTEGER,FOREIGN KEY(user_id) REFERENCES users(id));
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY,record_id INTEGER,actor_id INTEGER,action TEXT NOT NULL,at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,details TEXT);`);
const hashPin=(pin,salt=crypto.randomBytes(16).toString('hex'))=>salt+':'+crypto.scryptSync(pin,salt,64).toString('hex');
function verify(pin,stored){let [salt,hash]=stored.split(':');return crypto.timingSafeEqual(Buffer.from(hash,'hex'),crypto.scryptSync(pin,salt,64));}
if(!db.prepare('SELECT 1 FROM users WHERE role=?').get('manager')){let name=process.env.ADMIN_NAME,pin=process.env.ADMIN_PIN;if(!name||!/^\d{4}$/.test(pin||''))throw Error('Set ADMIN_NAME and ADMIN_PIN (4 digits) for first startup');db.prepare('INSERT INTO users(name,pin_hash,role) VALUES (?,?,?)').run(name,hashPin(pin),'manager');}
for(const [kind,values] of Object.entries({job:['Fulton Hogan','Walkers Swamp','Dunkeld Pastoral','General / Yard'],machine:['CAT 120M Grader','CAT CS563E Roller','CAT CB22 Roller','Hitachi ZX225','Hitachi ZX135','Skid Steer','Tipper Truck'],material:['Crushed Rock','Topsoil','Sand','Drainage Aggregate','Concrete']}))for(const name of values)db.prepare('INSERT OR IGNORE INTO catalog(kind,name,unit) VALUES (?,?,?)').run(kind,name,kind==='material'?'tonnes':kind==='machine'?'hours':null);
app.use(helmet({contentSecurityPolicy:false}));app.use(express.json({limit:'10mb'}));app.use(express.static('public'));
const cookies=req=>Object.fromEntries((req.headers.cookie||'').split(';').filter(Boolean).map(x=>{let i=x.indexOf('=');return [x.slice(0,i).trim(),decodeURIComponent(x.slice(i+1))]}));
const sessionLifetime=7*864e5;
const sessionCookieOptions={httpOnly:true,sameSite:'strict',secure:process.env.NODE_ENV==='production',path:'/'};
const sessionHash=token=>crypto.createHash('sha256').update(token).digest('hex');
function sessionUser(token){
  if(!token)return null;
  return db.prepare('SELECT u.id,u.name,u.role,s.expires_at FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.active=1').get(sessionHash(token),Date.now());
}
function setSessionCookie(res,name,token,expiresAt){
  res.cookie(name,token,{...sessionCookieOptions,maxAge:Math.max(0,expiresAt-Date.now())});
}
function revokeSession(token){
  if(token)db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sessionHash(token));
}
function auth(req,res,next){
  const token=cookies(req).swe_session;
  if(!token)return res.status(401).json({error:'Please log in'});
  const user=sessionUser(token);
  if(!user)return res.status(401).json({error:'Session expired'});
  req.user={id:user.id,name:user.name,role:user.role};
  next();
}
function manager(req,res,next){if(req.user.role!=='manager')return res.status(403).json({error:'Management access required'});next();}

db.exec("CREATE TABLE IF NOT EXISTS offline_receipts(user_id INTEGER NOT NULL,token TEXT NOT NULL,response TEXT NOT NULL,PRIMARY KEY(user_id,token))");
function offlineOnce(req,res,next){let token=req.get('X-Offline-Token');if(!token)return next();if(!/^[a-f0-9-]{36}$/.test(token))return res.status(400).json({error:'Invalid sync token'});let old=db.prepare('SELECT response FROM offline_receipts WHERE user_id=? AND token=?').get(req.user.id,token);if(old)return res.json(JSON.parse(old.response));let send=res.json.bind(res);res.json=function(data){if(res.statusCode<400)db.prepare('INSERT INTO offline_receipts VALUES (?,?,?)').run(req.user.id,token,JSON.stringify(data));return send(data)};return db.transaction(()=>next())()}

const fail=(res,e)=>res.status(400).json({error:e.message||'Invalid request'});
app.post('/api/login',rateLimit({windowMs:15*60*1000,limit:12,standardHeaders:'draft-7',legacyHeaders:false}),(req,res)=>{
  const {name,pin,rememberSwitch}=req.body||{};
  if(typeof name!=='string'||!/^\d{4}$/.test(pin||''))return res.status(401).json({error:'Invalid name or PIN'});
  const user=db.prepare('SELECT * FROM users WHERE name=? COLLATE NOCASE AND active=1').get(name.trim());
  if(!user||!verify(pin,user.pin_hash))return res.status(401).json({error:'Invalid name or PIN'});
  const {swe_session:currentToken,swe_switch_session:previousToken}=cookies(req);
  const current=rememberSwitch===true?sessionUser(currentToken):null;
  const pair=current&&current.id!==user.id&&current.role!==user.role;
  const token=crypto.randomBytes(32).toString('hex');
  const expiresAt=Date.now()+sessionLifetime;
  db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES (?,?,?)').run(sessionHash(token),user.id,expiresAt);
  if(previousToken!==currentToken)revokeSession(previousToken);
  if(pair)setSessionCookie(res,'swe_switch_session',currentToken,current.expires_at);
  else res.clearCookie('swe_switch_session',sessionCookieOptions);
  setSessionCookie(res,'swe_session',token,expiresAt);
  res.json({id:user.id,name:user.name,role:user.role});
});
app.post('/api/switch-account',auth,(req,res)=>{
  const {swe_session:currentToken,swe_switch_session:alternateToken}=cookies(req);
  const current=sessionUser(currentToken);
  const alternate=sessionUser(alternateToken);
  if(!current||!alternate||current.id===alternate.id||current.role===alternate.role){
    res.clearCookie('swe_switch_session',sessionCookieOptions);
    return res.json({switched:false});
  }
  setSessionCookie(res,'swe_session',alternateToken,alternate.expires_at);
  setSessionCookie(res,'swe_switch_session',currentToken,current.expires_at);
  res.json({switched:true});
});
app.post('/api/logout',(req,res)=>{
  const {swe_session:currentToken,swe_switch_session:alternateToken}=cookies(req);
  revokeSession(currentToken);
  revokeSession(alternateToken);
  res.clearCookie('swe_session',sessionCookieOptions);
  res.clearCookie('swe_switch_session',sessionCookieOptions).json({ok:true});
});
app.get('/api/me',auth,(req,res)=>res.json(req.user));
app.post('/api/me/account',auth,rateLimit({windowMs:15*60*1000,limit:10,standardHeaders:'draft-7',legacyHeaders:false}),(req,res)=>{try{let {name,currentPin,newPin}=req.body||{};if(typeof name!=='string'||!name.trim()||name.trim().length>100||typeof currentPin!=='string'||!/^\d{4}$/.test(currentPin))throw Error('Enter a valid name and current PIN');if(newPin!==undefined&&newPin!==''&&(typeof newPin!=='string'||!/^\d{4}$/.test(newPin)))throw Error('New PIN must be four digits');let u=db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);if(!verify(currentPin,u.pin_hash))return res.status(403).json({error:'Current PIN is incorrect'});if(db.prepare('SELECT id FROM users WHERE name=? COLLATE NOCASE AND id<>?').get(name.trim(),u.id))throw Error('That name is already in use');db.transaction(()=>{db.prepare('UPDATE users SET name=?,pin_hash=? WHERE id=?').run(name.trim(),newPin?hashPin(newPin):u.pin_hash,u.id);if(newPin){let token=crypto.createHash('sha256').update(cookies(req).swe_session).digest('hex');db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').run(u.id,token)}})();res.json({id:u.id,name:name.trim(),role:u.role})}catch(e){fail(res,e)}});

app.get('/api/catalog',auth,(req,res)=>res.json(db.prepare('SELECT id,kind,name,unit FROM catalog WHERE active=1 ORDER BY kind,name').all()));
app.get('/api/users',auth,manager,(req,res)=>res.json(db.prepare('SELECT id,name,role,active FROM users ORDER BY name').all()));
app.post('/api/users',auth,manager,(req,res)=>{try{const {name,pin,role='employee'}=req.body;if(!name?.trim()||!/^\d{4}$/.test(pin)||!['employee','manager'].includes(role))throw Error('Name and four-digit PIN required');const x=db.prepare('INSERT INTO users(name,pin_hash,role) VALUES (?,?,?)').run(name.trim(),hashPin(pin),role);res.json({id:x.lastInsertRowid});}catch(e){fail(res,e)}});

app.put('/api/users/:id',auth,manager,(req,res)=>{try{const id=Number(req.params.id),old=db.prepare('SELECT id,name,role,active FROM users WHERE id=?').get(id);if(!old)return res.status(404).json({error:'Employee not found'});const {name=old.name,role=old.role,active=!!old.active,pin=''}=req.body;if(typeof name!=='string'||!name.trim()||name.trim().length>100||!['employee','manager'].includes(role)||typeof active!=='boolean'||typeof pin!=='string'||(pin&&!/^\d{4}$/.test(pin)))throw Error('Invalid account details');if(id===req.user.id&&(role!=='manager'||!active))throw Error('You cannot deactivate or demote your own account');db.transaction(()=>{if(old.role==='manager'&&old.active&&(role!=='manager'||!active)&&db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='manager' AND active=1").get().n<=1)throw Error('Keep at least one active manager');db.prepare('UPDATE users SET name=?,role=?,active=? WHERE id=?').run(name.trim(),role,active?1:0,id);if(pin)db.prepare('UPDATE users SET pin_hash=? WHERE id=?').run(hashPin(pin),id);if(pin||!active||role!==old.role)db.prepare('DELETE FROM sessions WHERE user_id=?').run(id)})();res.json({id,name:name.trim(),role,active:active?1:0})}catch(e){fail(res,e)}});

app.get('/api/catalog/manage',auth,manager,(req,res)=>res.json(db.prepare('SELECT id,kind,name,unit,active FROM catalog ORDER BY kind,name').all()));
app.put('/api/catalog/:id',auth,manager,(req,res)=>{try{let {name,unit,active}=req.body;if(typeof name!=='string'||!name.trim()||name.length>200||typeof active!=='boolean')throw Error('Invalid item');let x=db.prepare('UPDATE catalog SET name=?,unit=?,active=? WHERE id=?').run(name.trim(),String(unit||'').trim(),active?1:0,+req.params.id);if(!x.changes)throw Error('Item not found');res.json({ok:true})}catch(e){fail(res,e)}});
app.delete('/api/catalog/:id',auth,manager,(req,res)=>{try{let id=Number(req.params.id);let item=db.prepare("SELECT id,kind,name FROM catalog WHERE id=?").get(id);if(!item||item.kind!=='machine')throw Error('Docket equipment not found');db.prepare('DELETE FROM catalog WHERE id=?').run(id);res.json({ok:true})}catch(e){fail(res,e)}});
app.post('/api/catalog',auth,manager,(req,res)=>{try{const {kind,name,unit}=req.body;if(!['job','machine','material'].includes(kind)||!name?.trim())throw Error('Invalid catalog entry');const x=db.prepare('INSERT INTO catalog(kind,name,unit) VALUES (?,?,?)').run(kind,name.trim(),unit||null);res.json({id:x.lastInsertRowid});}catch(e){fail(res,e)}});
function archivedDocketProject(data){
  if(data.job_catalog_id)return Boolean(db.prepare("SELECT 1 FROM catalog WHERE kind='job' AND id=? AND active=0").get(Number(data.job_catalog_id)));
  return Boolean(db.prepare("SELECT 1 FROM catalog WHERE kind='job' AND lower(trim(name))=lower(trim(?)) AND active=0").get(String(data.job||'')));
}
function requireActiveDocketProject(user,type,data){
  if(user.role!=='manager'&&type==='docket'&&archivedDocketProject(data))throw Error('This project is archived. Select an active project.');
}
const docketRevision=r=>crypto.createHash('sha256').update(JSON.stringify([r.data,r.date,r.week,r.status,r.updated_at])).digest('hex');
app.get('/api/records',auth,(req,res)=>{const rows=req.user.role==='manager'?db.prepare('SELECT r.*,u.name employee FROM records r JOIN users u ON u.id=r.user_id ORDER BY r.date DESC,r.id DESC').all():db.prepare('SELECT r.*,u.name employee FROM records r JOIN users u ON u.id=r.user_id WHERE r.user_id=? ORDER BY r.date DESC,r.id DESC').all(req.user.id);res.json(rows.map(r=>({...r,data:JSON.parse(r.data),...(req.user.role==='manager'&&r.type==='docket'?{revision:docketRevision(r)}:{})})).filter(r=>req.user.role==='manager'||r.type!=='docket'||!archivedDocketProject(r.data)));});
function validRecord(type,data){if(!['timesheet','docket'].includes(type)||!data||typeof data!=='object'||Array.isArray(data))throw Error('Invalid record');if(type==='timesheet'){if(!Array.isArray(data.days)||data.days.length!==7)throw Error('Seven days required');for(const d of data.days){if(!['work','holiday','public holiday','sick leave','day off'].includes(d.kind))throw Error('Invalid day type');if(d.kind==='work'&&(d.start||d.finish)){if(!/^\d\d:\d\d$/.test(d.start||'')||!/^\d\d:\d\d$/.test(d.finish||'')||!Number.isFinite(+d.break)||+d.break<0)throw Error('Invalid work hours');let minutes=(+d.finish.slice(0,2)*60 + +d.finish.slice(3))-(+d.start.slice(0,2)*60 + +d.start.slice(3));if(minutes<=0||minutes-(+d.break*60)<0)throw Error('Finish must be after start and break cannot exceed shift');}}}else{if(!data.job||!Array.isArray(data.machines)||!Array.isArray(data.materials))throw Error('Job, machines and materials required');if(data.photos!==undefined&&(!Array.isArray(data.photos)||data.photos.length>20||data.photos.some(p=>!p||typeof p.src!=='string'||p.src.length>400000||!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(p.src))))throw Error('Invalid photos');if(data.loads!==undefined&&(!Array.isArray(data.loads)||data.loads.some(l=>!l||typeof l!=='object'||(l.photo!=null&&(typeof l.photo.src!=='string'||l.photo.src.length>400000||!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(l.photo.src))))))throw Error('Invalid weighbridge photos');if((data.loads||[]).reduce((n,l)=>n+(l.photo?.src?.length||0),0)+(data.photos||[]).reduce((n,p)=>n+p.src.length,0)>8500000)throw Error('Docket photo limit reached; split loads into another docket');for(const item of [...data.machines,...data.materials])if(!item.name||!Number.isFinite(+item.qty)||+item.qty<0)throw Error('Invalid quantity');}}
app.post('/api/records',auth,offlineOnce,(req,res)=>{try{const {type,date,week,data}=req.body;if(!/^\d{4}-\d\d-\d\d$/.test(date||''))throw Error('Valid date required');validRecord(type,data);requireActiveDocketProject(req.user,type,data);const x=db.prepare('INSERT INTO records(user_id,type,date,week,data,status,submitted_at) VALUES (?,?,?,?,?,?,?)').run(req.user.id,type,date,week||null,JSON.stringify(data),type==='docket'?'submitted':'draft',type==='docket'?new Date().toISOString():null);db.prepare('INSERT INTO audit(record_id,actor_id,action) VALUES (?,?,?)').run(x.lastInsertRowid,req.user.id,'created');res.json({id:x.lastInsertRowid});}catch(e){fail(res,e)}});
// Correct all affected saved dockets together; never partially save a day's corrections.
app.put('/api/records/docket-day',auth,manager,(req,res)=>{try{
  const {day,changes}=req.body;
  if(!/^\d{4}-\d{2}-\d{2}$/.test(day||'')||!Number.isFinite(Date.parse(day))||!Array.isArray(changes)||!changes.length||new Set(changes.map(c=>c.id)).size!==changes.length)throw Error('Invalid day corrections');
  db.transaction(()=>{
    for(const {id,revision,data} of changes){
      const r=db.prepare("SELECT * FROM records WHERE id=? AND type='docket' AND status IN ('draft','submitted','approved','returned')").get(id);
      if(!r||docketRevision(r)!==revision)throw Error('A docket changed while you were editing. Close and reopen Edit day before saving.');
      const previous=JSON.parse(r.data);
      const start=new Date((r.week||r.date)+'T12:00:00Z');
      start.setUTCDate(start.getUTCDate()-(start.getUTCDay()+6)%7);
      const offset=(Date.parse(day)-Date.parse(start.toISOString().slice(0,10)))/864e5;
      if(!Number.isInteger(offset)||offset<0||offset>6)throw Error('Day is outside the docket week');
      validRecord('docket',data);
      if(data.job!==previous.job||data.job_catalog_id!==previous.job_catalog_id)throw Error('Use the weekly docket editor to change the project');
      for(const item of [...data.machines,...data.materials])if(item.daily!==undefined&&(!Array.isArray(item.daily)||item.daily.length>7||item.daily.some(q=>!Number.isFinite(Number(q))||Number(q)<0)))throw Error('Invalid daily quantity');
      db.prepare("INSERT INTO audit(record_id,actor_id,action,details) VALUES (?,?,?,?)").run(r.id,req.user.id,'docket day correction',JSON.stringify({day,previous:{date:r.date,week:r.week,data:previous,status:r.status}}));
      db.prepare("UPDATE records SET data=?,status=?,approved_by=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(JSON.stringify(data),'submitted',r.id);
    }
  })();
  res.json({ok:true});
}catch(e){fail(res,e)}});
app.put('/api/records/:id',auth,offlineOnce,(req,res)=>{try{const r=db.prepare('SELECT * FROM records WHERE id=?').get(+req.params.id);const correction=r?.type==='docket'&&(req.user.role==='manager'?['draft','submitted','approved','returned'].includes(r.status):['submitted','approved','returned'].includes(r.status)&&r.user_id===req.user.id);if(!r||(!correction&&(r.user_id!==req.user.id||!['draft','returned'].includes(r.status))))return res.status(403).json({error:'Cannot edit this record'});requireActiveDocketProject(req.user,r.type,JSON.parse(r.data));validRecord(r.type,req.body.data);requireActiveDocketProject(req.user,r.type,req.body.data);const requestedWeek=req.body.week??r.week??r.date;if(r.type==='docket'&&(!/^\d{4}-\d{2}-\d{2}$/.test(requestedWeek)||!Number.isFinite(Date.parse(requestedWeek))||new Date(requestedWeek).getUTCDay()!==1))throw Error('Week commencing must be a Monday');if(correction){db.transaction(()=>{db.prepare('INSERT INTO audit(record_id,actor_id,action,details) VALUES (?,?,?,?)').run(r.id,req.user.id,'docket correction',JSON.stringify({previous:{date:r.date,week:r.week,data:JSON.parse(r.data),status:r.status},newWeek:requestedWeek}));db.prepare("UPDATE records SET data=?,date=?,week=?,status=?,approved_by=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(JSON.stringify(req.body.data),requestedWeek,requestedWeek,'submitted',r.id)})();return res.json({ok:true});}db.prepare('UPDATE records SET data=?,date=?,week=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(JSON.stringify(req.body.data),r.type==='docket'?requestedWeek:r.date,r.type==='docket'?requestedWeek:r.week,r.id);db.prepare('INSERT INTO audit(record_id,actor_id,action) VALUES (?,?,?)').run(r.id,req.user.id,'edited');res.json({ok:true});}catch(e){fail(res,e)}});
app.post('/api/records/:id/submit',auth,offlineOnce,(req,res)=>{const r=db.prepare('SELECT * FROM records WHERE id=?').get(+req.params.id);if(r?.type==='docket'&&r.user_id===req.user.id&&['submitted','approved'].includes(r.status))return res.json({ok:true});if(!r||r.user_id!==req.user.id||!['draft','returned'].includes(r.status))return res.status(403).json({error:'Cannot submit'});const data=JSON.parse(r.data);if(req.user.role!=='manager'&&r.type==='docket'&&archivedDocketProject(data))return res.status(400).json({error:'This project is archived.'});if(r.type==='timesheet'&&(!data.signature||!data.signature.startsWith('data:image/png;base64,')))return res.status(400).json({error:'Signature required'});db.prepare("UPDATE records SET status='submitted',submitted_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(r.id);db.prepare('INSERT INTO audit(record_id,actor_id,action) VALUES (?,?,?)').run(r.id,req.user.id,'submitted');res.json({ok:true});});

app.put('/api/records/:id/admin-timesheet',auth,manager,(req,res)=>{try{const id=+req.params.id,r=db.prepare("SELECT * FROM records WHERE id=? AND type='timesheet' AND status IN ('submitted','approved','returned')").get(id);if(!r)throw Error('Timesheet must have been submitted');const old=JSON.parse(r.data);if(old.archivedAt)throw Error('Restore archived timesheet before correcting');const note=String(req.body.note||'').trim(),week=req.body.week||r.week||r.date;if(!note||note.length>1000)throw Error('Enter a reason for the correction');if(!/^\d{4}-\d{2}-\d{2}$/.test(week)||isNaN(Date.parse(week))||new Date(week).getUTCDay()!==1)throw Error('Choose a Monday');const data={...old,days:req.body.days,adminCorrected:true};validRecord('timesheet',data);db.transaction(()=>{db.prepare("INSERT INTO audit(record_id,actor_id,action,details) VALUES (?,?,?,?)").run(id,req.user.id,'admin correction',JSON.stringify({note,previous:{date:r.date,week:r.week,data:old,status:r.status}}));db.prepare("UPDATE records SET data=?,date=?,week=?,status='submitted',approved_by=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(JSON.stringify(data),week,week,id)})();res.json({ok:true})}catch(e){fail(res,e)}});

app.post('/api/records/:id/review',auth,manager,(req,res)=>{const status=req.body.status;if(!['approved','returned'].includes(status))return res.status(400).json({error:'Invalid status'});const r=db.prepare("SELECT * FROM records WHERE id=? AND status='submitted'").get(+req.params.id);if(!r)return res.status(400).json({error:'Record not submitted'});db.prepare('UPDATE records SET status=?,approved_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(status,req.user.id,r.id);db.prepare('INSERT INTO audit(record_id,actor_id,action,details) VALUES (?,?,?,?)').run(r.id,req.user.id,status,req.body.note||'');res.json({ok:true});});

app.post('/api/records/:id/archive',auth,manager,(req,res)=>{try{const id=+req.params.id;db.transaction(()=>{const r=db.prepare("SELECT * FROM records WHERE id=? AND type='timesheet' AND status='approved'").get(id);if(!r)throw Error('Approve the timesheet first');const data=JSON.parse(r.data);if(req.body.restore===true){if(!data.archivedAt)throw Error('Not archived');delete data.archivedAt;delete data.actionedAt;delete data.archivedBy;}else{if(data.archivedAt)throw Error('Already archived');data.archivedAt=new Date().toISOString();data.actionedAt=data.archivedAt;data.archivedBy=req.user.id;}db.prepare('UPDATE records SET data=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(JSON.stringify(data),id);db.prepare('INSERT INTO audit(record_id,actor_id,action) VALUES (?,?,?)').run(id,req.user.id,req.body.restore===true?'restored from archive':'payroll actioned and archived')})();res.json({ok:true})}catch(e){fail(res,e)}});

app.get('/api/audit/:id',auth,(req,res)=>{const r=db.prepare('SELECT * FROM records WHERE id=?').get(+req.params.id);if(!r||(req.user.role!=='manager'&&r.user_id!==req.user.id))return res.status(403).json({error:'Access denied'});res.json(db.prepare('SELECT a.*,u.name actor FROM audit a JOIN users u ON u.id=a.actor_id WHERE record_id=? ORDER BY a.id').all(r.id));});
app.get('/api/export',auth,manager,(req,res)=>{const rows=db.prepare('SELECT r.*,u.name employee FROM records r JOIN users u ON u.id=r.user_id ORDER BY r.date').all();const csv=[['Employee','Type','Date','Week','Status','Hours','Job','Machine details','Materials details'],...rows.map(r=>{const d=JSON.parse(r.data);let hrs=r.type==='timesheet'?d.days.reduce((sum,x)=>{if(x.kind!=='work'||!x.start||!x.finish)return sum;return sum+Math.max(0,((+x.finish.slice(0,2)*60 + +x.finish.slice(3))-(+x.start.slice(0,2)*60 + +x.start.slice(3)))/60-(+x.break||0));},0).toFixed(2):'';return [r.employee,r.type,r.date,r.week||'',r.status,hrs,d.job||'',(d.machines||[]).map(x=>x.name+': '+x.qty+' h').join('; '),(d.materials||[]).map(x=>x.name+': '+x.qty+' '+(x.unit||'')).join('; ')]})].map(a=>a.map(x=>'"'+String(x??'').replaceAll('"','""')+'"').join(',')).join('\r\n');res.type('text/csv').attachment('SWE-records.csv').send(csv);});

db.exec("CREATE TABLE IF NOT EXISTS qualifications(id INTEGER PRIMARY KEY,user_id INTEGER NOT NULL,name TEXT NOT NULL,expiry TEXT,notes TEXT,photos TEXT NOT NULL DEFAULT '[]',replaces INTEGER,created_at TEXT DEFAULT CURRENT_TIMESTAMP,FOREIGN KEY(user_id) REFERENCES users(id))");
app.get('/api/qualifications',auth,(req,res)=>{res.set('Cache-Control','no-store');const rows=req.user.role==='manager'?db.prepare('SELECT q.id,q.user_id,q.name,q.expiry,q.issued_on,q.notes,q.replaces,q.created_at,u.name employee FROM qualifications q JOIN users u ON u.id=q.user_id ORDER BY q.id DESC').all():db.prepare('SELECT q.id,q.user_id,q.name,q.expiry,q.issued_on,q.notes,q.replaces,q.created_at,u.name employee FROM qualifications q JOIN users u ON u.id=q.user_id WHERE q.user_id=? ORDER BY q.id DESC').all(req.user.id);res.json(rows)});

if(!db.prepare('PRAGMA table_info(qualifications)').all().some(x=>x.name==='licence_number'))db.exec('ALTER TABLE qualifications ADD COLUMN licence_number TEXT');
if(!db.prepare('PRAGMA table_info(qualifications)').all().some(x=>x.name==='issued_on'))db.exec('ALTER TABLE qualifications ADD COLUMN issued_on TEXT');
app.post('/api/qualifications/:id/private',auth,(req,res)=>{res.set('Cache-Control','no-store');let q=db.prepare('SELECT user_id,licence_number,photos FROM qualifications WHERE id=?').get(Number(req.params.id));if(!q||(req.user.role!=='manager'&&q.user_id!==req.user.id))return res.status(404).json({error:'Qualification not found'});res.json({number:q.licence_number||'',photos:JSON.parse(q.photos||'[]')})});
app.post('/api/qualifications',auth,(req,res)=>{try{if(req.user.role!=='employee')throw Error('Employee access required');const name=String(req.body.name||'').trim(),expiry=req.body.expiry||null,issued=req.body.issued_on||null,notes=String(req.body.notes||''),replaces=req.body.replaces||null,number=String(req.body.number||'').trim(),photos=req.body.photos||[];if(!name||name.length>150||notes.length>1000||number.length>100||issued&&(!/^\d{4}-\d{2}-\d{2}$/.test(issued)||isNaN(Date.parse(issued)))||expiry&&(!/^\d{4}-\d{2}-\d{2}$/.test(expiry)||isNaN(Date.parse(expiry))))throw Error('Invalid qualification details');if(replaces&&!db.prepare('SELECT id FROM qualifications WHERE id=? AND user_id=?').get(replaces,req.user.id))throw Error('Invalid renewal');if(!Array.isArray(photos)||photos.length>2||photos.some(p=>typeof p!=='string'||p.length>1500000||p&&!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(p)))throw Error('Invalid licence photos');let x=db.prepare('INSERT INTO qualifications(user_id,name,expiry,issued_on,notes,replaces,licence_number,photos) VALUES (?,?,?,?,?,?,?,?)').run(req.user.id,name,expiry,issued,notes,replaces,number,JSON.stringify(photos));res.set('Cache-Control','no-store');res.json({id:x.lastInsertRowid})}catch(e){fail(res,e)}});



db.exec("CREATE TABLE IF NOT EXISTS equipment(id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE,category TEXT NOT NULL,checklist TEXT NOT NULL,service_interval REAL NOT NULL,last_service REAL NOT NULL,current_hours REAL NOT NULL); CREATE TABLE IF NOT EXISTS prestarts(id INTEGER PRIMARY KEY,equipment_id INTEGER NOT NULL,user_id INTEGER NOT NULL,hours REAL NOT NULL,checks TEXT NOT NULL,notes TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP,FOREIGN KEY(equipment_id) REFERENCES equipment(id)); CREATE TABLE IF NOT EXISTS plant_services(id INTEGER PRIMARY KEY,equipment_id INTEGER NOT NULL,hours REAL NOT NULL,notes TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP)");
for(const [table,cols] of Object.entries({equipment:{next_hours:'REAL',next_kms:'REAL',next_date:'TEXT',current_kms:'REAL'},prestarts:{kms:'REAL',photo:'TEXT',signature:'TEXT'},plant_services:{kms:'REAL',service_date:'TEXT',service_type:'TEXT',service_checklist:'TEXT',recorded_by:'INTEGER',performed_by:'TEXT',hours_entered:'INTEGER',historical:'INTEGER',next_hours:'REAL',next_kms:'REAL',next_date:'TEXT'}})){let existing=db.prepare('PRAGMA table_info('+table+')').all().map(c=>c.name);for(let [col,type] of Object.entries(cols))if(!existing.includes(col)){db.exec('ALTER TABLE '+table+' ADD COLUMN '+col+' '+type);if(table==='equipment'&&col==='next_hours')db.exec('UPDATE equipment SET next_hours=last_service+service_interval WHERE service_interval>0')}}
db.exec(`CREATE TABLE IF NOT EXISTS plant_service_documents(
  service_id INTEGER PRIMARY KEY REFERENCES plant_services(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  pdf BLOB NOT NULL
)`);
// Service checklists are distinct from daily pre-start inspections.
const serviceChecklistItems=[
  'Engine oil changed','Engine oil filter replaced','Fuel filter replaced',
  'Air filter serviced','Hydraulic oil serviced','Hydraulic filter replaced',
  'Transmission / drivetrain oil serviced','Differential / final drive oil serviced',
  'Coolant checked / serviced','Grease points lubricated',
  'Belts and hoses checked','Leaks checked','Tyres / tracks checked',
  'Brakes and steering checked','Service indicator reset (where applicable)'
];
function serviceDate(value){
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))throw Error('Enter a valid service date');
  const parsed=new Date(value+'T00:00:00Z');
  if(!Number.isFinite(+parsed)||parsed.toISOString().slice(0,10)!==value)throw Error('Enter a valid service date');
  return value;
}
function serviceRows(equipmentId=null){
  const where=equipmentId==null?'':' WHERE s.equipment_id=?';
  const sql='SELECT s.*,u.name AS recorder,EXISTS(SELECT 1 FROM plant_service_documents d WHERE d.service_id=s.id) AS has_document FROM plant_services s LEFT JOIN users u ON u.id=s.recorded_by'+where+' ORDER BY coalesce(s.service_date,substr(s.created_at,1,10)) DESC,s.id DESC';
  const query=db.prepare(sql);
  const rows=equipmentId==null?query.all():query.all(equipmentId);
  return rows.map(row=>({...row,service_checklist:row.service_checklist?JSON.parse(row.service_checklist):[]}));
}
function optionalMeter(v){if(v==null||v==='')return null;let n=Number(v);if(!Number.isFinite(n)||n<0)throw Error('Invalid meter');return n}
function targets(b){let date=b.next_date||null;if(date)serviceDate(date);return [optionalMeter(b.next_hours),optionalMeter(b.next_kms),date]}
app.get('/api/equipment',auth,(req,res)=>res.json(db.prepare('SELECT * FROM equipment ORDER BY name').all().map(e=>({...e,checklist:JSON.parse(e.checklist)}))));

db.exec(`
  CREATE TABLE IF NOT EXISTS equipment_photos (
    equipment_id INTEGER PRIMARY KEY REFERENCES equipment(id) ON DELETE CASCADE,
    photo TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS equipment_maintenance (
    id INTEGER PRIMARY KEY,
    equipment_id INTEGER NOT NULL REFERENCES equipment(id),
    description TEXT NOT NULL,
    reported_by INTEGER NOT NULL REFERENCES users(id),
    reported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    completed_by INTEGER REFERENCES users(id),
    completed_at TEXT
  );
  CREATE TABLE IF NOT EXISTS equipment_maintenance_photos (
    task_id INTEGER PRIMARY KEY REFERENCES equipment_maintenance(id) ON DELETE CASCADE,
    photo TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS equipment_maintenance_machine
    ON equipment_maintenance(equipment_id, completed_at);
`);

function validEquipmentPhoto(photo) {
  return typeof photo === 'string' && photo.length <= 400000 &&
    /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(photo);
}

function saveEquipmentPhoto(id, photo) {
  db.prepare(`
    INSERT INTO equipment_photos (equipment_id, photo) VALUES (?, ?)
    ON CONFLICT(equipment_id) DO UPDATE SET photo = excluded.photo
  `).run(id, photo);
}

app.get('/api/equipment/:id/photo', auth, (req, res) => {
  const row = db.prepare('SELECT photo FROM equipment_photos WHERE equipment_id = ?').get(req.params.id);
  res.set('Cache-Control', 'no-store');
  if (!row) return res.sendStatus(404);
  res.type('image/jpeg').send(Buffer.from(row.photo.slice('data:image/jpeg;base64,'.length), 'base64'));
});

app.get('/api/equipment-maintenance', auth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(db.prepare(`
    SELECT e.id, e.name, e.category, COUNT(t.id) AS open_count,
           EXISTS(SELECT 1 FROM equipment_photos p WHERE p.equipment_id = e.id) AS has_photo
    FROM equipment e
    LEFT JOIN equipment_maintenance t ON t.equipment_id = e.id AND t.completed_at IS NULL
    GROUP BY e.id ORDER BY e.name COLLATE NOCASE
  `).all());
});

app.get('/api/equipment-maintenance/:machineId', auth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const machine = db.prepare(`
    SELECT e.id, e.name, e.category, e.current_hours, e.current_kms,
           e.next_hours, e.next_kms, e.next_date,
           EXISTS(SELECT 1 FROM equipment_photos p WHERE p.equipment_id = e.id) AS has_photo
    FROM equipment e WHERE e.id = ?
  `).get(req.params.machineId);
  if (!machine) return res.status(404).json({error: 'Equipment not found'});
  const tasks = db.prepare(`
    SELECT t.id, t.description, t.reported_at, reporter.name AS reporter,
           t.completed_at, completer.name AS completer,
           EXISTS(SELECT 1 FROM equipment_maintenance_photos p WHERE p.task_id = t.id) AS has_photo
    FROM equipment_maintenance t
    JOIN users reporter ON reporter.id = t.reported_by
    LEFT JOIN users completer ON completer.id = t.completed_by
    WHERE t.equipment_id = ?
    ORDER BY t.completed_at IS NOT NULL, t.completed_at DESC, t.id DESC
  `).all(machine.id);
  res.json({machine, tasks, services:serviceRows(machine.id), serviceChecklist:serviceChecklistItems});
});

app.post('/api/equipment-maintenance/:machineId', auth, offlineOnce, (req, res) => {
  const machine = db.prepare('SELECT id FROM equipment WHERE id = ?').get(req.params.machineId);
  if (!machine) return res.status(404).json({error: 'Equipment not found'});
  const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
  if (!description || description.length > 500) {
    return res.status(400).json({error: 'Enter a repair item of up to 500 characters'});
  }
  const {photo} = req.body;
  if (photo !== undefined && !validEquipmentPhoto(photo)) {
    return res.status(400).json({error: 'Choose a valid repair photo'});
  }
  const id = db.transaction(() => {
    const result = db.prepare(`
      INSERT INTO equipment_maintenance(equipment_id, description, reported_by) VALUES (?, ?, ?)
    `).run(machine.id, description, req.user.id);
    if (photo) {
      db.prepare('INSERT INTO equipment_maintenance_photos(task_id, photo) VALUES (?, ?)')
        .run(result.lastInsertRowid, photo);
    }
    return result.lastInsertRowid;
  })();
  res.status(201).json({id});
});

app.get('/api/equipment-maintenance/:machineId/:taskId/photo', auth, (req, res) => {
  const row = db.prepare(`
    SELECT p.photo FROM equipment_maintenance_photos p
    JOIN equipment_maintenance t ON t.id = p.task_id
    WHERE t.equipment_id = ? AND t.id = ?
  `).get(req.params.machineId, req.params.taskId);
  res.set('Cache-Control', 'no-store');
  if (!row) return res.sendStatus(404);
  res.type('image/jpeg').send(Buffer.from(row.photo.slice('data:image/jpeg;base64,'.length), 'base64'));
});

app.put('/api/equipment-maintenance/:machineId/:taskId/complete', auth, (req, res) => {
  const task = db.prepare('SELECT id FROM equipment_maintenance WHERE id = ? AND equipment_id = ?')
    .get(req.params.taskId, req.params.machineId);
  if (!task) return res.status(404).json({error: 'Repair item not found'});
  db.prepare(`
    UPDATE equipment_maintenance SET completed_by = ?, completed_at = CURRENT_TIMESTAMP
    WHERE id = ? AND completed_at IS NULL
  `).run(req.user.id, task.id);
  res.json({ok: true});
});

const extraPrestartChecks=['Pins & bushes','Cab and unit clean and tidy'];
function ensurePrestartChecks(items){return [...items,...extraPrestartChecks.filter(x=>!items.some(y=>String(y).trim().toLowerCase()===x.toLowerCase()))]}
db.transaction(()=>{for(const e of db.prepare('SELECT id,checklist FROM equipment').all()){let old=JSON.parse(e.checklist),next=ensurePrestartChecks(old);if(next.length!==old.length)db.prepare('UPDATE equipment SET checklist=? WHERE id=?').run(JSON.stringify(next),e.id)}})();
app.post('/api/equipment',auth,manager,(req,res)=>{try{let {name,category,checklist}=req.body;let nums=[0,0,optionalMeter(req.body.current_hours)||0];if(!name?.trim()||!category?.trim()||!Array.isArray(checklist)||!checklist.length||checklist.length>60||checklist.some(x=>typeof x!=='string'||!x.trim())||nums.some(x=>!Number.isFinite(x)||x<0)||nums[2]<nums[1])throw Error('Enter valid equipment, checklist and service hours');const {photo}=req.body;if(photo!==undefined&&!validEquipmentPhoto(photo))throw Error('Choose a valid equipment photo');const id=db.transaction(()=>{let x=db.prepare('INSERT INTO equipment(name,category,checklist,service_interval,last_service,current_hours,next_hours,next_kms,next_date,current_kms) VALUES (?,?,?,?,?,?,?,?,?,?)').run(name.trim(),category.trim(),JSON.stringify(ensurePrestartChecks(checklist)),...nums,...targets(req.body),optionalMeter(req.body.current_kms));if(photo)saveEquipmentPhoto(x.lastInsertRowid,photo);return x.lastInsertRowid})();res.json({id})}catch(e){fail(res,e)}});
app.put('/api/equipment/:id', auth, manager, (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const category = typeof req.body?.category === 'string' ? req.body.category.trim() : '';
  if (!name || !category || name.length > 200 || category.length > 100) {
    return res.status(400).json({error: 'Enter a machine name and type'});
  }
  const machine = db.prepare('SELECT id FROM equipment WHERE id = ?').get(req.params.id);
  if (!machine) return res.status(404).json({error: 'Equipment not found'});
  const duplicate = db.prepare('SELECT id FROM equipment WHERE name = ? COLLATE NOCASE AND id <> ?')
    .get(name, machine.id);
  if (duplicate) return res.status(409).json({error: 'Equipment with that name already exists'});
  const {photo} = req.body;
  if (photo !== undefined && photo !== null && !validEquipmentPhoto(photo)) {
    return res.status(400).json({error: 'Choose a valid equipment photo'});
  }
  db.transaction(() => {
    db.prepare('UPDATE equipment SET name = ?, category = ? WHERE id = ?').run(name, category, machine.id);
    if (photo === null) db.prepare('DELETE FROM equipment_photos WHERE equipment_id = ?').run(machine.id);
    if (photo) saveEquipmentPhoto(machine.id, photo);
  })();
  res.json({ok: true});
});
app.put('/api/equipment/:id/targets',auth,offlineOnce,(req,res)=>{try{let x=db.prepare('UPDATE equipment SET next_hours=?,next_kms=?,next_date=? WHERE id=?').run(...targets(req.body),+req.params.id);if(!x.changes)throw Error('Equipment not found');res.json({ok:true})}catch(e){fail(res,e)}});
app.get('/api/prestarts',auth,(req,res)=>{let rows=req.user.role==='manager'?db.prepare('SELECT p.*,u.name employee,e.name equipment FROM prestarts p JOIN users u ON u.id=p.user_id JOIN equipment e ON e.id=p.equipment_id ORDER BY p.id DESC').all():db.prepare('SELECT p.*,u.name employee,e.name equipment FROM prestarts p JOIN users u ON u.id=p.user_id JOIN equipment e ON e.id=p.equipment_id WHERE p.user_id=? ORDER BY p.id DESC').all(req.user.id);res.json(rows.map(p=>({...p,checks:JSON.parse(p.checks)})))});
app.post('/api/prestarts',auth,offlineOnce,(req,res)=>{try{let {project_id,equipment_id,hours,checks,notes,confirmed}=req.body,e=db.prepare('SELECT * FROM equipment WHERE id=?').get(equipment_id);let {photo,signature}=req.body;if(!safetyProject(project_id))throw Error('Select client and project');if(typeof photo!=='string'||photo.length>400000||!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(photo))throw Error('Equipment photo required');if(typeof signature!=='string'||signature.length>2000000||!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(signature))throw Error('Employee signature required');let kms=optionalMeter(req.body.kms);hours=optionalMeter(hours)??e?.current_hours;if(!e||!Number.isFinite(hours)||hours<e.current_hours||(kms!==null&&kms<(e.current_kms??0))||confirmed!==true)throw Error('Check meter reading and confirm inspection');let list=JSON.parse(e.checklist);if(!Array.isArray(checks)||checks.length!==list.length||checks.some((c,i)=>c.item!==list[i]||!['pass','fail','na'].includes(c.result)))throw Error('Complete every inspection item');if(checks.some(c=>c.result==='fail')&&!String(notes||'').trim())throw Error('Describe reported defects');db.transaction(()=>{db.prepare('INSERT INTO prestarts(equipment_id,user_id,hours,checks,notes,kms,photo,signature,project_id) VALUES (?,?,?,?,?,?,?,?,?)').run(e.id,req.user.id,hours,JSON.stringify(checks),String(notes||''),kms,photo,signature,project_id);db.prepare('UPDATE equipment SET current_hours=?,current_kms=coalesce(?,current_kms) WHERE id=?').run(hours,kms,e.id)})();res.json({ok:true})}catch(e){fail(res,e)}});
// Export is deliberately manager-only; crew can still view ordinary service history.
app.get('/api/equipment/:id/service-history/pdf',auth,manager,async(req,res)=>{
  try{
    const machine=db.prepare('SELECT id,name,category,next_hours,next_kms,next_date FROM equipment WHERE id=?').get(req.params.id);
    if(!machine)return res.status(404).json({error:'Equipment not found'});
    let logo=null;
    try{logo=fs.readFileSync(path.join('public','logo.jpg'))}catch{}
    const bytes=await createServiceHistoryPdf(machine,serviceRows(machine.id),logo);
    res.set('Cache-Control','no-store');
    res.type('application/pdf').set('Content-Disposition',(req.query.download==='1'?'attachment':'inline')+'; filename="'+serviceHistoryFilename(machine)+'"').send(Buffer.from(bytes));
  }catch(error){console.error('Service history PDF generation failed',error.message);res.status(500).json({error:'Could not generate the service history PDF'})}
});
app.get('/api/equipment/:id/service-records/:serviceId/document',auth,manager,(req,res)=>{
  const row=db.prepare('SELECT d.filename,d.pdf FROM plant_service_documents d JOIN plant_services s ON s.id=d.service_id WHERE s.equipment_id=? AND s.id=?').get(req.params.id,req.params.serviceId);
  if(!row)return res.status(404).json({error:'Service document not found'});
  res.set('Cache-Control','no-store');
  res.type('application/pdf').attachment(row.filename).send(row.pdf);
});
app.get('/api/plant-services',auth,manager,(req,res)=>res.json(serviceRows()));
app.post('/api/plant-services',auth,offlineOnce,(req,res)=>{
  try{
    const b=req.body||{};
    const historical=b.historical===true;
    if((historical||b.document)&&req.user.role!=='manager')return res.status(403).json({error:'Management access required to add previous service records'});
    if(b.document&&!historical)throw Error('Attach previous service documents using Add previous service');
    const document=b.document;
    let pdf=null,filename=null;
    if(document){
      if(typeof document.filename!=='string'||document.filename.length>200||!validFormPdf(document.pdf))throw Error('Choose a valid PDF under 3 MB');
      pdf=Buffer.from(document.pdf,'base64');
      if(pdf.length>3000000||pdf.subarray(0,5).toString()!=='%PDF-')throw Error('Choose a valid PDF under 3 MB');
      filename=document.filename.replace(/[^a-zA-Z0-9 ._()-]/g,'-').slice(0,195);
      if(!/\.pdf$/i.test(filename))filename+='.pdf';
    }
    const e=db.prepare('SELECT * FROM equipment WHERE id=?').get(b.equipment_id);
    if(!e)return res.status(404).json({error:'Equipment not found'});
    const actualHours=optionalMeter(b.hours),kms=optionalMeter(b.kms);
    const date=serviceDate(historical?b.service_date:b.service_date||new Date().toLocaleDateString('en-CA',{timeZone:'Australia/Melbourne'}));
    if(date>new Date().toLocaleDateString('en-CA',{timeZone:'Australia/Melbourne'}))throw Error('Service date cannot be in the future');
    const name=typeof b.service_type==='string'?b.service_type.trim():'Service';
    const notes=typeof b.notes==='string'?b.notes.trim():'';
    const performedBy=typeof b.performed_by==='string'?b.performed_by.trim():'';
    if(!name||name.length>200||notes.length>5000||performedBy.length>200)throw Error('Enter valid service details');
    const checklist=b.service_checklist??[];
    if(!Array.isArray(checklist)||checklist.length>serviceChecklistItems.length||
       checklist.some(item=>!serviceChecklistItems.includes(item))||new Set(checklist).size!==checklist.length)throw Error('Invalid service checklist');
    if(!checklist.length&&!notes&&!pdf)throw Error('Tick the work completed, enter service notes or attach a previous service record');
    const next=targets(b);
    if(next[2])serviceDate(next[2]);
    const hasNewDue=next.some(value=>value!==null);
    if(historical&&hasNewDue)throw Error('Previous records do not change the current service schedule');
    if(next[0]!==null&&actualHours!==null&&next[0]<actualHours)throw Error('Next service hours cannot be below serviced hours');
    if(next[1]!==null&&kms!==null&&next[1]<kms)throw Error('Next service kilometres cannot be below serviced kilometres');
    if(next[2]&&next[2]<date)throw Error('Next service date cannot be before the service date');
    const result=db.transaction(()=>{
      const latest=db.prepare('SELECT max(coalesce(service_date,substr(created_at,1,10))) AS date FROM plant_services WHERE equipment_id=?').get(e.id).date;
      if(hasNewDue&&latest&&date<latest)throw Error('For an older service, leave next service fields blank and edit the current schedule separately');
      const due=[next[0]??e.next_hours,next[1]??e.next_kms,next[2]??e.next_date];
      const historyDue=historical||latest&&date<latest?[null,null,null]:due;
      const id=db.prepare(`INSERT INTO plant_services(equipment_id,hours,notes,kms,service_date,service_type,service_checklist,recorded_by,performed_by,hours_entered,historical,next_hours,next_kms,next_date)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(e.id,actualHours??e.current_hours,notes,kms,date,name,JSON.stringify(checklist),req.user.id,performedBy,actualHours===null?0:1,historical?1:0,...historyDue).lastInsertRowid;
      if(pdf)db.prepare('INSERT INTO plant_service_documents(service_id,filename,pdf) VALUES (?,?,?)').run(id,filename,pdf);
      // Historical services must not rewind a machine's meter readings or current schedule.
      if(!historical)db.prepare(`UPDATE equipment SET last_service=max(last_service,coalesce(?,last_service)),
        current_hours=max(current_hours,coalesce(?,current_hours)),
        current_kms=CASE WHEN ? IS NULL THEN current_kms ELSE max(coalesce(current_kms,0),?) END,
        next_hours=?,next_kms=?,next_date=? WHERE id=?`).run(actualHours,actualHours,kms,kms,...due,e.id);
      return id;
    })();
    res.json({ok:true,id:result});
  }catch(e){fail(res,e)}
});


db.exec("CREATE TABLE IF NOT EXISTS site_forms(id INTEGER PRIMARY KEY,user_id INTEGER NOT NULL,assigned_by INTEGER NOT NULL,title TEXT NOT NULL,job TEXT, instructions TEXT,filename TEXT NOT NULL,pdf TEXT NOT NULL,created_at TEXT DEFAULT CURRENT_TIMESTAMP,completed_at TEXT,response TEXT,signature TEXT,returned_pdf TEXT,FOREIGN KEY(user_id) REFERENCES users(id))");
function validFormPdf(p){return typeof p==='string'&&p.length<=4000000&&/^JVBERi0[A-Za-z0-9+/=]+$/.test(p)}
function formAccess(req,res,next){res.set('Cache-Control','no-store');let row=db.prepare('SELECT * FROM site_forms WHERE id=?').get(Number(req.params.id));if(!row||(req.user.role!=='manager'&&row.user_id!==req.user.id))return res.status(404).json({error:'Form not found'});req.siteForm=row;next()}
db.exec(`CREATE TABLE IF NOT EXISTS swms_documents (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  pdf TEXT NOT NULL,
  uploaded_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  deleted_at TEXT
)`);

if(!db.pragma('table_info(swms_documents)').some(column=>column.name==='deleted_at')){
  db.exec('ALTER TABLE swms_documents ADD COLUMN deleted_at TEXT');
}

app.get('/api/swms',auth,manager,(req,res)=>{
  res.set('Cache-Control','no-store');
  res.json(db.prepare('SELECT id,title,created_at FROM swms_documents WHERE deleted_at IS NULL ORDER BY title COLLATE NOCASE,id DESC').all());
});

app.post('/api/swms',auth,manager,(req,res)=>{
  try{
    const {title,pdf}=req.body||{};
    if(typeof title!=='string'||!title.trim()||title.length>200||!validFormPdf(pdf))throw Error('Enter a title and choose a PDF up to 3 MB.');
    const saved=db.prepare('INSERT INTO swms_documents(title,pdf,uploaded_by) VALUES (?,?,?)').run(title.trim(),pdf,req.user.id);
    res.status(201).json({id:saved.lastInsertRowid});
  }catch(error){fail(res,error)}
});

app.delete('/api/swms/:id',auth,manager,(req,res)=>{
  const id=Number(req.params.id);
  if(!Number.isSafeInteger(id)||id<=0)return res.sendStatus(404);
  const result=db.prepare('UPDATE swms_documents SET deleted_at=CURRENT_TIMESTAMP WHERE id=? AND deleted_at IS NULL').run(id);
  if(!result.changes&&!db.prepare('SELECT id FROM swms_documents WHERE id=?').get(id))return res.sendStatus(404);
  res.json({ok:true});
});

app.get('/api/swms/:id/file',auth,manager,(req,res)=>{
  const document=db.prepare('SELECT title,pdf FROM swms_documents WHERE id=? AND deleted_at IS NULL').get(req.params.id);
  if(!document)return res.sendStatus(404);
  const filename=document.title.replace(/[^a-z0-9 _-]/gi,'').trim().slice(0,100)||('SWMS-'+req.params.id);
  res.set({'Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'"});
  if(req.query.download==='1')res.attachment(filename+'.pdf');
  else res.set('Content-Disposition','inline');
  res.type('application/pdf').send(Buffer.from(document.pdf,'base64'));
});

app.get('/api/site-forms',auth,(req,res)=>{res.set('Cache-Control','no-store');let fields='SELECT id,user_id,title,job,instructions,filename,created_at,completed_at,response,CASE WHEN returned_pdf IS NULL OR returned_pdf=\'\' THEN 0 ELSE 1 END has_return FROM site_forms';res.json(req.user.role==='manager'?db.prepare(fields+' ORDER BY id DESC').all():db.prepare(fields+' WHERE user_id=? ORDER BY id DESC').all(req.user.id))});
app.post('/api/site-forms',auth,manager,(req,res)=>{try{const {userId,title,job='',instructions='',filename,pdf}=req.body;if(!db.prepare("SELECT id FROM users WHERE id=? AND active=1 AND role='employee'").get(userId)||typeof title!=='string'||!title.trim()||title.length>200||typeof job!=='string'||job.length>200||typeof instructions!=='string'||instructions.length>2000||typeof filename!=='string'||filename.length>200||!validFormPdf(pdf))throw Error('Select an active employee and PDF under 3 MB');let x=db.prepare('INSERT INTO site_forms(user_id,assigned_by,title,job,instructions,filename,pdf) VALUES (?,?,?,?,?,?,?)').run(userId,req.user.id,title.trim(),job,instructions,filename,pdf);res.json({id:x.lastInsertRowid})}catch(e){fail(res,e)}});
app.get('/api/site-forms/:id/file',auth,formAccess,(req,res)=>{let f=req.siteForm,p=req.query.returned==='1'?f.returned_pdf:f.pdf;if(!p)return res.sendStatus(404);res.type('application/pdf').attachment('site-form-'+f.id+(req.query.returned==='1'?'-completed':'')+'.pdf').send(Buffer.from(p,'base64'))});
app.get('/api/site-forms/:id/evidence',auth,formAccess,(req,res)=>res.json({signature:req.siteForm.signature,response:req.siteForm.response,completed_at:req.siteForm.completed_at}));
app.post('/api/site-forms/:id/complete',auth,formAccess,(req,res)=>{try{let f=req.siteForm,{response='',signature,returnedPdf=''}=req.body;if(req.user.id!==f.user_id||req.user.role!=='employee'||f.completed_at)throw Error('Form cannot be submitted');if(typeof response!=='string'||response.length>4000||typeof signature!=='string'||signature.length>1000000||!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(signature)||returnedPdf&&!validFormPdf(returnedPdf))throw Error('Signature and valid PDF required');let x=db.prepare('UPDATE site_forms SET completed_at=CURRENT_TIMESTAMP,response=?,signature=?,returned_pdf=? WHERE id=? AND completed_at IS NULL').run(response,signature,returnedPdf,f.id);if(!x.changes)throw Error('Already submitted');res.json({ok:true})}catch(e){fail(res,e)}});


db.exec("CREATE TABLE IF NOT EXISTS safety_clients(id INTEGER PRIMARY KEY,name TEXT UNIQUE NOT NULL,active INTEGER DEFAULT 1); CREATE TABLE IF NOT EXISTS safety_projects(id INTEGER PRIMARY KEY,client_id INTEGER NOT NULL,name TEXT NOT NULL,active INTEGER DEFAULT 1,UNIQUE(client_id,name)); CREATE TABLE IF NOT EXISTS toolbox_talks(id INTEGER PRIMARY KEY,user_id INTEGER NOT NULL,data TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'draft',created_at TEXT DEFAULT CURRENT_TIMESTAMP,updated_at TEXT DEFAULT CURRENT_TIMESTAMP)");
if(!db.prepare("PRAGMA table_info(prestarts)").all().some(x=>x.name==='project_id'))db.exec("ALTER TABLE prestarts ADD COLUMN project_id INTEGER");
if(!db.prepare('SELECT 1 FROM safety_clients LIMIT 1').get())db.transaction(()=>{for(let n of ['Fulton Hogan','Ace Contracting','Parks Victoria','South West Earthworks'])db.prepare('INSERT INTO safety_clients(name) VALUES (?)').run(n);let c=db.prepare("SELECT id FROM safety_clients WHERE name='Fulton Hogan'").get();for(let n of ['Road patching','Shoulder grading'])db.prepare('INSERT INTO safety_projects(client_id,name) VALUES (?,?)').run(c.id,n)})();
function safetyProject(id){return db.prepare('SELECT p.id FROM safety_projects p JOIN safety_clients c ON c.id=p.client_id WHERE p.id=? AND p.active=1 AND c.active=1 AND NOT EXISTS (SELECT 1 FROM project_folders f JOIN catalog j ON j.id=f.job_id WHERE f.safety_id=p.id AND j.active=0)').get(id)}
db.prepare("INSERT OR IGNORE INTO safety_clients(name) VALUES ('Other')").run();
app.post('/api/safety-project/one-off',auth,(req,res)=>{try{let cid=Number(req.body.client_id),name=String(req.body.name||'').trim().replace(/\s+/g,' ');if(!name||name.length>150||!db.prepare('SELECT id FROM safety_clients WHERE id=? AND active=1').get(cid))throw Error('Select client and enter a job name');let p=db.prepare('SELECT * FROM safety_projects WHERE client_id=? AND name=? COLLATE NOCASE').get(cid,name);if(p&&!p.active)throw Error('Project archived; ask office to restore it');if(!p){let x=db.prepare('INSERT INTO safety_projects(client_id,name) VALUES (?,?)').run(cid,name);p=db.prepare('SELECT * FROM safety_projects WHERE id=?').get(x.lastInsertRowid)}res.json({id:p.id,name:p.name})}catch(e){fail(res,e)}});
app.get('/api/safety-register',auth,(req,res)=>res.json({clients:db.prepare('SELECT * FROM safety_clients ORDER BY name').all(),projects:db.prepare('SELECT p.id,p.client_id,p.name,CASE WHEN j.active=0 THEN 0 ELSE p.active END AS active FROM safety_projects p LEFT JOIN project_folders f ON f.safety_id=p.id LEFT JOIN catalog j ON j.id=f.job_id ORDER BY p.name').all()}));
app.post('/api/safety-register',auth,manager,(req,res)=>{try{let {kind,id,name,client_id,active=1}=req.body;if(!['client','project'].includes(kind)||typeof name!=='string'||!name.trim()||name.length>150)throw Error('Invalid name');let table=kind==='client'?'safety_clients':'safety_projects';if(kind==='project'&&!db.prepare('SELECT id FROM safety_clients WHERE id=?').get(client_id))throw Error('Select client');if(id)db.prepare('UPDATE '+table+' SET name=?,active=? WHERE id=?').run(name.trim(),active?1:0,id);else if(kind==='client')db.prepare('INSERT INTO safety_clients(name) VALUES (?)').run(name.trim());else db.prepare('INSERT INTO safety_projects(client_id,name) VALUES (?,?)').run(client_id,name.trim());res.json({ok:true})}catch(e){fail(res,e)}});
const toolboxMorning=["Today's work, work areas and crew roles confirmed.","Changes from yesterday discussed with the crew.","Previous work areas checked for damage, open excavations and displaced barriers.","Traffic control in place before starting work.","Plant pre-starts completed and defects reported.","PPE and radios checked.","Relevant SWMS reviewed and suitable for today's work.","Dust control, weather and ground conditions checked.","First aid and emergency access confirmed."], toolboxEnd=["Patches, excavations and road edges left safe.","Required signs and barriers left in place.","Plant secured and loose materials cleared from the road.","Defects, incidents and unfinished work reported to Fulton Hogan."];
function toolSig(x){return typeof x==='string'&&x.length<500000&&/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(x)}
app.get('/api/toolbox',auth,(req,res)=>{res.set('Cache-Control','no-store');let q='SELECT t.*,u.name employee FROM toolbox_talks t JOIN users u ON u.id=t.user_id';res.json((req.user.role==='manager'?db.prepare(q+' ORDER BY t.id DESC').all():db.prepare(q+' WHERE t.user_id=? ORDER BY t.id DESC').all(req.user.id)).map(r=>({...r,data:JSON.parse(r.data)})))});
app.get('/api/toolbox/:id/pdf',auth,async(req,res)=>{
  try{
    const record=db.prepare("SELECT t.*,u.name employee FROM toolbox_talks t JOIN users u ON u.id=t.user_id WHERE t.id=? AND t.status='completed' AND (?=1 OR t.user_id=?)").get(Number(req.params.id),Number(req.user.role==='manager'),req.user.id);
    if(!record)return res.status(404).json({error:'Completed toolbox talk not found'});
    record.data=JSON.parse(record.data);
    const project=db.prepare('SELECT p.name,c.name client FROM safety_projects p LEFT JOIN safety_clients c ON c.id=p.client_id WHERE p.id=?').get(record.data.project_id);
    let logo=null;
    try{logo=fs.readFileSync(path.join('public','logo.jpg'))}catch{}
    const name=project?[project.client,project.name].filter(Boolean).join(' / '):'Unallocated';
    const bytes=await createToolboxPdf(record,name,logo);
    res.set('Cache-Control','no-store').type('application/pdf').attachment(toolboxFilename(record,project?.name)).send(Buffer.from(bytes));
  }catch(error){console.error('Toolbox PDF generation failed',error.message);res.status(500).json({error:'Could not generate the toolbox talk PDF'})}
});
app.post('/api/toolbox',auth,(req,res)=>{try{let d=req.body;if(!safetyProject(d.project_id)||!d.site?.trim()||!d.presenter?.trim()||!/^\d{4}-\d{2}-\d{2}$/.test(d.date))throw Error('Select project, date, site and presenter');let x=db.prepare('INSERT INTO toolbox_talks(user_id,data) VALUES (?,?)').run(req.user.id,JSON.stringify({project_id:d.project_id,date:d.date,site:d.site,presenter:d.presenter,work:d.work||'',morning:[],attendance:[],end:[],morningQuestions:toolboxMorning,endQuestions:toolboxEnd}));res.json({id:x.lastInsertRowid})}catch(e){fail(res,e)}});
app.put('/api/toolbox/:id',auth,(req,res)=>{try{let r=db.prepare('SELECT * FROM toolbox_talks WHERE id=? AND user_id=?').get(Number(req.params.id),req.user.id);if(!r||r.status==='completed')throw Error('Talk unavailable or completed');let old=JSON.parse(r.data),n=req.body.data||{},action=req.body.action;let d={...old},status=r.status;if(status==='draft'){d.morning=n.morning;d.attendance=n.attendance;d.discussion=String(n.discussion||'');d.morningSignature=n.morningSignature;if(!Array.isArray(d.attendance)||d.attendance.length>40||d.attendance.some(a=>!a.name||!a.company||!toolSig(a.signature)))throw Error('Each attendee needs name, company and signature');if(action==='morning'){if(d.morning?.length!==9||d.morning.some(x=>!['Yes','No','N/A'].includes(x))||!d.attendance.length||!toolSig(d.morningSignature))throw Error('Complete checks, attendance and supervisor signature');if(d.morning.includes('No')&&!d.discussion.trim())throw Error('Explain unresolved morning checks');d.morningAt=new Date().toISOString();status='morning'}else if(action!=='draft')throw Error('Invalid stage')}else{d.end=n.end;d.handover=String(n.handover||'');d.endSignature=n.endSignature;if(action==='complete'){if(d.end?.length!==4||d.end.some(x=>!['Yes','No','N/A'].includes(x))||!toolSig(d.endSignature))throw Error('Complete end checks and signature');if(d.end.includes('No')&&!d.handover.trim())throw Error('Explain outstanding end checks');d.endAt=new Date().toISOString();status='completed'}else if(action!=='draft')throw Error('Invalid stage')}if(JSON.stringify(d).length>8000000)throw Error('Record too large');db.prepare('UPDATE toolbox_talks SET data=?,status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(JSON.stringify(d),status,r.id);res.json({ok:true})}catch(e){fail(res,e)}});


db.exec("CREATE TABLE IF NOT EXISTS employee_details(user_id INTEGER PRIMARY KEY,data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS push_config(id INTEGER PRIMARY KEY,public_key TEXT NOT NULL,private_key TEXT NOT NULL); CREATE TABLE IF NOT EXISTS push_devices(endpoint TEXT PRIMARY KEY,user_id INTEGER NOT NULL,subscription TEXT NOT NULL,last_day TEXT)");
function detailAccess(req,res,next){let id=Number(req.params.id);if(req.user.id!==id&&req.user.role!=='manager')return res.sendStatus(403);if(!db.prepare('SELECT id FROM users WHERE id=?').get(id))return res.sendStatus(404);res.set('Cache-Control','no-store');next()}
app.get('/api/personal/:id',auth,detailAccess,(req,res)=>res.json(JSON.parse(db.prepare('SELECT data FROM employee_details WHERE user_id=?').get(req.params.id)?.data||'{}')));
app.post('/api/personal/:id',auth,detailAccess,(req,res)=>{let d={};for(let k of ['phone','email','address','dob','emergencyName','emergencyRelationship','emergencyPhone'])d[k]=String(req.body[k]||'').trim().slice(0,300);db.prepare('INSERT INTO employee_details VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data').run(req.params.id,JSON.stringify(d));res.json({ok:true})});
let pc=db.prepare('SELECT * FROM push_config WHERE id=1').get();if(!pc){let k=webpush.generateVAPIDKeys();db.prepare('INSERT INTO push_config VALUES (1,?,?)').run(k.publicKey,k.privateKey);pc=db.prepare('SELECT * FROM push_config WHERE id=1').get()}webpush.setVapidDetails('https://swe-crew-hub.onrender.com',pc.public_key,pc.private_key);
app.get('/api/push-key',auth,(req,res)=>res.json({key:pc.public_key}));
app.post('/api/push-subscribe',auth,(req,res)=>{try{let s=req.body;if(typeof s.endpoint!=='string'||!/^https:\/\/(?:[a-z0-9-]+\.)*(?:googleapis\.com|push\.apple\.com|push\.services\.mozilla\.com|windows\.com)(?:\/|$)/i.test(s.endpoint)||!s.keys?.p256dh||!s.keys?.auth||JSON.stringify(s).length>10000)throw Error('Unsupported push subscription');db.prepare('INSERT INTO push_devices(endpoint,user_id,subscription) VALUES (?,?,?) ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id,subscription=excluded.subscription').run(s.endpoint,req.user.id,JSON.stringify(s));res.json({ok:true})}catch(e){fail(res,e)}});
app.post('/api/push-unsubscribe',auth,(req,res)=>{db.prepare('DELETE FROM push_devices WHERE endpoint=? AND user_id=?').run(String(req.body.endpoint||''),req.user.id);res.json({ok:true})});
app.post('/api/push-test',auth,(req,res)=>{let d=db.prepare('SELECT subscription FROM push_devices WHERE endpoint=? AND user_id=?').get(String(req.body.endpoint||''),req.user.id);if(!d)return res.status(404).json({error:'Enable notifications on this device first'});webpush.sendNotification(JSON.parse(d.subscription),JSON.stringify({title:'SWE Crew Hub — Test 💪',body:"Let's get it! Remember your timesheet and daily log. Tap to see today's motivation.",url:'/'}),{TTL:120,timeout:10000}).then(()=>res.json({ok:true})).catch(()=>res.status(502).json({error:'Push delivery failed'}))});
let pushRunning=false;async function morningPush(){if(pushRunning)return;let p=new Intl.DateTimeFormat('en-AU',{timeZone:'Australia/Melbourne',year:'numeric',month:'2-digit',day:'2-digit',weekday:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date()),v=k=>p.find(x=>x.type===k)?.value;if(['Sat','Sun'].includes(v('weekday'))||v('hour')!=='06'||Number(v('minute'))>=15)return;let day=v('year')+'-'+v('month')+'-'+v('day');pushRunning=true;try{for(let d of db.prepare("SELECT p.* FROM push_devices p JOIN users u ON u.id=p.user_id WHERE u.active=1 AND u.role='employee' AND coalesce(p.last_day,'')<>?").all(day)){try{await webpush.sendNotification(JSON.parse(d.subscription),JSON.stringify({title:"Rise and shine, boys! 💪",body:"Keep your timesheet and daily job log up to date. Check today's motivation and let's make it a bloody good day!",url:"/"}),{TTL:600,timeout:10000});db.prepare('UPDATE push_devices SET last_day=? WHERE endpoint=?').run(day,d.endpoint)}catch(e){if([404,410].includes(e.statusCode))db.prepare('DELETE FROM push_devices WHERE endpoint=?').run(d.endpoint)}}}finally{pushRunning=false}}
setInterval(()=>morningPush().catch(()=>{}),30000);


db.exec("CREATE TABLE IF NOT EXISTS costing_jobs(id INTEGER PRIMARY KEY,catalog_id INTEGER UNIQUE NOT NULL,client TEXT NOT NULL,budget REAL NOT NULL,margin REAL NOT NULL,start_day TEXT NOT NULL); CREATE TABLE IF NOT EXISTS costing_rates(kind TEXT NOT NULL,name TEXT NOT NULL,unit TEXT NOT NULL,rate REAL NOT NULL,PRIMARY KEY(kind,name,unit)); CREATE TABLE IF NOT EXISTS costing_extras(id INTEGER PRIMARY KEY,job_id INTEGER NOT NULL,day TEXT NOT NULL,label TEXT NOT NULL,amount REAL NOT NULL)");
const costNorm=x=>String(x||'').trim().toLowerCase();const costUnit=x=>['m3','m³'].includes(costNorm(x))?'m³':['ton','tonne','tonnes','t'].includes(costNorm(x))?'tonnes':['hour','hrs','hr','hours'].includes(costNorm(x))?'hours':costNorm(x);
function costNumber(x){if(x===''||x==null||!Number.isFinite(Number(x))||Number(x)<0)throw Error('Enter a valid non-negative amount');return Number(x)}
function costDate(x){if(!/^\d{4}-\d{2}-\d{2}$/.test(x||'')||!Number.isFinite(Date.parse(x)))throw Error('Enter a valid date');return x}
app.get('/api/costing',auth,manager,(req,res)=>{res.set('Cache-Control','no-store');res.json({jobs:db.prepare('SELECT j.*,c.name,c.active FROM costing_jobs j JOIN catalog c ON c.id=j.catalog_id').all(),rates:db.prepare('SELECT * FROM costing_rates ORDER BY kind,name').all(),catalog:db.prepare("SELECT kind,name,unit FROM catalog WHERE kind IN ('machine','material') ORDER BY kind,name").all()})});
app.post('/api/jobs/:id/lifecycle',auth,manager,(req,res)=>{try{let id=Number(req.params.id),action=req.body.action;if(!['archive','restore','delete'].includes(action))throw Error('Invalid action');db.transaction(()=>{let c=db.prepare("SELECT * FROM catalog WHERE kind='job' AND id=?").get(id);if(!c)throw Error('Job not found');if(action!=='delete'){db.prepare('UPDATE catalog SET active=? WHERE id=?').run(action==='restore'?1:0,id);return}let j=db.prepare('SELECT id FROM costing_jobs WHERE catalog_id=?').get(id);let used=db.prepare("SELECT data FROM records WHERE type='docket'").all().some(r=>{let d=JSON.parse(r.data);return Number(d.job_catalog_id)===id||costNorm(d.job)===costNorm(c.name)});const hasProjectRecords=db.prepare('SELECT 1 FROM project_folders WHERE job_id=? UNION ALL SELECT 1 FROM project_plans WHERE job_id=?').get(id,id);if(used||hasProjectRecords||db.prepare('SELECT 1 FROM job_swms WHERE job_id=? LIMIT 1').get(id)||j&&db.prepare('SELECT 1 FROM costing_extras WHERE job_id=? LIMIT 1').get(j.id))throw Error('This job has records. Archive it instead.');if(j)db.prepare('DELETE FROM costing_jobs WHERE id=?').run(j.id);db.prepare('DELETE FROM catalog WHERE id=?').run(id)})();res.json({ok:true})}catch(e){fail(res,e)}});
function renameCatalogProject(catalogId,name){
  const previous=db.prepare('SELECT name FROM catalog WHERE id=?').get(catalogId);
  if(previous.name===name)return;
  const conflict=db.prepare("SELECT 1 FROM catalog WHERE kind='job' AND id<>? AND lower(trim(name))=lower(?)").get(catalogId,name);
  if(conflict)throw Error('A project with this name already exists.');
  db.prepare("UPDATE catalog SET name=? WHERE id=?").run(name,catalogId);
  db.prepare(`
    UPDATE records SET data=json_set(data,'$.job',?,'$.job_catalog_id',?)
    WHERE type='docket' AND CASE WHEN json_extract(data,'$.job_catalog_id')
      THEN CAST(json_extract(data,'$.job_catalog_id') AS INTEGER)=?
      ELSE lower(trim(json_extract(data,'$.job')))=lower(trim(?))
    END
  `).run(name,catalogId,catalogId,previous.name);
}
function renameCostingProject(catalogId,name){
  const previous = db.prepare('SELECT name FROM catalog WHERE id=?').get(catalogId);
  if(previous.name===name)return;
  renameCatalogProject(catalogId,name);
  db.prepare(`
    UPDATE safety_projects SET name=? WHERE id=(SELECT safety_id FROM project_folders WHERE job_id=?)
      AND name=? COLLATE NOCASE
  `).run(name,catalogId,previous.name);
}
app.post('/api/costing/job',auth,manager,(req,res)=>{try{let b=req.body,name=String(b.name||'').trim(),client=String(b.client||'').trim(),budget=costNumber(b.budget),margin=costNumber(b.margin),day=costDate(b.start_day);if(!name||!client||name.length>200||client.length>200||margin>100)throw Error('Invalid project details');let id=db.transaction(()=>{if(b.id){let j=db.prepare('SELECT * FROM costing_jobs WHERE id=?').get(b.id);if(!j)throw Error('Unknown job');renameCostingProject(j.catalog_id,name);db.prepare('UPDATE costing_jobs SET client=?,budget=?,margin=?,start_day=? WHERE id=?').run(client,budget,margin,day,j.id);return j.id}let c;if(b.catalog_id!=null){c=db.prepare("SELECT id FROM catalog WHERE kind='job' AND id=? AND active=1").get(b.catalog_id);if(!c)throw Error('Choose an active project');const existing=db.prepare('SELECT id FROM costing_jobs WHERE catalog_id=?').get(c.id);if(existing)return existing.id}else{c=db.prepare("SELECT id FROM catalog WHERE kind='job' AND name=?").get(name);if(c)db.prepare('UPDATE catalog SET active=1 WHERE id=?').run(c.id);else c={id:createProject({name,client_name:client})};}return db.prepare('INSERT INTO costing_jobs(catalog_id,client,budget,margin,start_day) VALUES (?,?,?,?,?)').run(c.id,client,budget,margin,day).lastInsertRowid})();res.json({id})}catch(e){fail(res,e)}});
app.post('/api/costing/rate',auth,manager,(req,res)=>{try{let b=req.body,k=b.kind,n=costNorm(b.name),u=costUnit(b.unit);if(!['machine','material'].includes(k)||!n||!u||n.length>200)throw Error('Enter item and unit');db.prepare('INSERT INTO costing_rates VALUES (?,?,?,?) ON CONFLICT(kind,name,unit) DO UPDATE SET rate=excluded.rate').run(k,n,u,costNumber(b.rate));res.json({ok:true})}catch(e){fail(res,e)}});
app.post('/api/costing/extra',auth,manager,(req,res)=>{try{let b=req.body,label=String(b.label||'').trim();if(!label||!db.prepare('SELECT id FROM costing_jobs WHERE id=?').get(b.job_id))throw Error('Invalid cost');db.prepare('INSERT INTO costing_extras(job_id,day,label,amount) VALUES (?,?,?,?)').run(b.job_id,costDate(b.day),label.slice(0,200),costNumber(b.amount));res.json({ok:true})}catch(e){fail(res,e)}});
function docketQuantities(items,kind,defaultUnit){
  return items.map(item=>{
    const entries=Array.isArray(item.daily)&&item.daily.length?item.daily.slice(0,7):[item.qty];
    const qty=entries.reduce((total,value)=>{
      const hours=Number(value);
      return Number.isFinite(hours)&&hours>0?total+hours:total;
    },0);
    return {kind,name:item.name,unit:costUnit(item.unit||defaultUnit),qty};
  }).filter(item=>costNorm(item.name)&&item.qty>0);
}
function docketLoadCost(load,r,rates){
  const name=String(load.material||'').trim();
  const tonnes=Number(load.tonnes);
  const measuredQuantity=Number(load.quantityUnit==='m3'?load.volumeM3:load.tonnes);
  const day=String(load.date||'');
  if(!name||!Number.isFinite(measuredQuantity)||measuredQuantity<=0||!/^\d{4}-\d{2}-\d{2}$/.test(day))return null;
  const enteredRate=load.rate==null||String(load.rate).trim()===''?NaN:Number(load.rate);
  const hasRate=Number.isFinite(enteredRate)&&enteredRate>=0;
  const volumeRate=rates.get(JSON.stringify(['material',costNorm(name),'m³']));
  const unit=load.quantityUnit==='m3'||(load.rateUnit==='m3'&&(hasRate||volumeRate!==undefined))?'m³':'tonnes';
  const qty=unit==='m³'?Number(load.volumeM3):tonnes;
  const rate=hasRate&&(load.rateUnit==='m3')===(unit==='m³')?enteredRate:rates.get(JSON.stringify(['material',costNorm(name),unit]));
  const validQuantity=Number.isFinite(qty)&&qty>0;
  return {day,kind:'material',name,unit,qty:validQuantity?qty:0,rate:rate??null,
    amount:rate!==undefined&&validQuantity?qty*rate:null,
    issue:validQuantity?undefined:'Missing load volume',
    status:r.status,record_id:r.id};
}
function readJobCosting(id){let j=db.prepare('SELECT j.*,c.name FROM costing_jobs j JOIN catalog c ON c.id=j.catalog_id WHERE j.id=?').get(id);if(!j)throw Error('Job not found');let rates=new Map(db.prepare('SELECT * FROM costing_rates').all().map(r=>[JSON.stringify([r.kind,r.name,r.unit]),r.rate])),lines=[],machineHours=[],materialQuantities=[];for(let r of db.prepare("SELECT id,date,week,status,data FROM records WHERE type='docket'").all()){let d=JSON.parse(r.data);const matchesName=costNorm(d.job)===costNorm(j.name);
const matchesProject=d.job_catalog_id?Number(d.job_catalog_id)===j.catalog_id:matchesName;
if(matchesProject){
  machineHours.push(...docketQuantities(d.machines||[],'machine','hours'));
  const loads=docketQuantities((d.loads||[]).map(load=>({name:load.material,qty:load.quantityUnit==='m3'?load.volumeM3:load.tonnes,unit:load.quantityUnit==='m3'?'m³':'tonnes'})),'material','tonnes');
  const materials=(d.materials||[]).filter(item=>!loads.length||!item.fromCartage);
  materialQuantities.push(...docketQuantities(materials,'material','tonnes'),...loads);
}
if(!matchesProject)continue;
const loadCosts=(d.loads||[]).map(load=>docketLoadCost(load,r,rates)).filter(Boolean);
lines.push(...loadCosts.filter(line=>line.day>=j.start_day));
const costMaterials=(d.materials||[]).filter(item=>!loadCosts.length||!item.fromCartage);
for(let [kind,items] of [['machine',d.machines||[]],['material',costMaterials]])for(let x of items){let unit=costUnit(x.unit||(kind==='machine'?'hours':'tonnes')),key=JSON.stringify([kind,costNorm(x.name),unit]),rate=rates.get(key);let daily=Array.isArray(x.daily)?x.daily:[x.qty];for(let i=0;i<daily.length&&i<7;i++){let qty=Number(daily[i]);if(!Number.isFinite(qty)||qty<=0)continue;let dt=new Date(Date.parse(Array.isArray(x.daily)?r.week||r.date:r.date)+i*86400000);if(!Number.isFinite(+dt))continue;let day=dt.toISOString().slice(0,10);if(day<j.start_day)continue;lines.push({day,kind,name:x.name,unit,qty,rate:rate??null,amount:rate===undefined?null:qty*rate,status:r.status,record_id:r.id})}}}for(let x of db.prepare('SELECT * FROM costing_extras WHERE job_id=?').all(j.id))lines.push({day:x.day,kind:'extra',name:x.label,amount:x.amount,status:'manual'});return {job:j,lines,machineHours,materialQuantities};
}
app.get('/api/costing/job/:id',auth,manager,(req,res)=>{try{res.set('Cache-Control','no-store');res.json(readJobCosting(req.params.id))}catch(e){fail(res,e)}});
const approveJobForCosting=db.transaction(docketId=>{
  const docket=db.prepare("SELECT date,data FROM records WHERE id=? AND type='docket' AND status IN ('submitted','approved')").get(docketId);
  if(!docket)throw Error('A submitted or approved docket is required.');
  const data=JSON.parse(docket.data);
  const name=String(data.job||'').trim();
  if(!name||name.length>200)throw Error('Enter a valid job name on the docket.');
  const catalogJob=data.job_catalog_id
    ?db.prepare("SELECT id,name FROM catalog WHERE id=? AND kind='job'").get(Number(data.job_catalog_id))
    :db.prepare("SELECT id,name FROM catalog WHERE kind='job' AND lower(trim(name))=lower(?) ORDER BY (name=?) DESC,id LIMIT 1").get(name,name);
  if(data.job_catalog_id&&!catalogJob)throw Error('The project linked to this docket could not be found.');
  const catalogId=catalogJob?.id??db.prepare("INSERT INTO catalog(kind,name,active) VALUES ('job',?,1)").run(name).lastInsertRowid;
  const existing=db.prepare('SELECT id FROM costing_jobs WHERE catalog_id=?').get(catalogId);
  if(existing)return {id:existing.id,created:false};
  const result=db.prepare("INSERT INTO costing_jobs(catalog_id,client,budget,margin,start_day) VALUES (?,?,0,35,'0001-01-01')").run(catalogId,catalogJob?.name||name);
  const startDay=readJobCosting(result.lastInsertRowid).lines.map(line=>line.day).sort()[0]||costDate(docket.date);
  db.prepare('UPDATE costing_jobs SET start_day=? WHERE id=?').run(startDay,result.lastInsertRowid);
  return {id:result.lastInsertRowid,created:true};
});

app.post('/api/costing/approve-docket/:id',auth,manager,(req,res)=>{
  try{
    const id=Number(req.params.id);
    if(!Number.isSafeInteger(id)||id<=0)throw Error('Choose a submitted docket.');
    res.json(approveJobForCosting.immediate(id));
  }catch(error){fail(res,error)}
});

const createProject = registerProjects({app,db,auth,manager,fail,docketQuantities,renameCatalogProject});
registerJobSwms({app,db,auth,manager,fail,validFormPdf,createProject});
registerXero({app,db,auth,manager,readJobCosting});
registerIncidentReports({app,db,auth,manager,fail});


db.exec("CREATE TABLE IF NOT EXISTS equipment_costs(equipment_id INTEGER PRIMARY KEY,data TEXT NOT NULL)");
const machineCostFields=['fuel','finance','depreciation','servicing','repairs','insurance','operator','other'];
app.get('/api/equipment/:id/cost',auth,manager,(req,res)=>{res.set('Cache-Control','no-store');let e=db.prepare('SELECT id,name FROM equipment WHERE id=?').get(req.params.id);if(!e)return res.status(404).json({error:'Equipment not found'});let data=JSON.parse(db.prepare('SELECT data FROM equipment_costs WHERE equipment_id=?').get(e.id)?.data||'null');let rate=db.prepare("SELECT rate FROM costing_rates WHERE kind='machine' AND name=? AND unit='hours'").get(costNorm(e.name))?.rate??null;res.json({equipment:e,data,rate})});
app.post('/api/equipment/:id/cost',auth,manager,(req,res)=>{try{let e=db.prepare('SELECT id,name FROM equipment WHERE id=?').get(req.params.id);if(!e)throw Error('Equipment not found');let d={};for(let k of machineCostFields)d[k]=costNumber(req.body[k]);let total=Math.round(machineCostFields.reduce((a,k)=>a+d[k],0)*100)/100;if(total<=0)throw Error('Enter a positive operating cost');db.transaction(()=>{db.prepare('INSERT INTO equipment_costs VALUES (?,?) ON CONFLICT(equipment_id) DO UPDATE SET data=excluded.data').run(e.id,JSON.stringify(d));db.prepare("INSERT INTO costing_rates(kind,name,unit,rate) VALUES ('machine',?,'hours',?) ON CONFLICT(kind,name,unit) DO UPDATE SET rate=excluded.rate").run(costNorm(e.name),total)})();res.json({rate:total})}catch(e){fail(res,e)}});

app.listen(PORT,()=>console.log('SWE online system listening on '+PORT));
