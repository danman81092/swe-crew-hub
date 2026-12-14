import { completedSwmsPdf } from './swms-pdf.js';

export const swmsFields = ['site','contractor','date','supervisor','emergency','hazards','controls'];

export function registerJobSwms({app,db,auth,manager,fail,validFormPdf,createProject}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS job_swms (
      id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL REFERENCES catalog(id),
      document_id INTEGER NOT NULL REFERENCES swms_documents(id),
      required INTEGER NOT NULL, assigned_by INTEGER NOT NULL REFERENCES users(id),
      UNIQUE(job_id,document_id)
    );
    CREATE TABLE IF NOT EXISTS job_swms_versions (
      assignment_id INTEGER NOT NULL REFERENCES job_swms(id),
      version INTEGER NOT NULL, details TEXT NOT NULL,
      saved_by INTEGER NOT NULL REFERENCES users(id),
      saved_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(assignment_id,version)
    );
    CREATE TABLE IF NOT EXISTS job_swms_workers (
      assignment_id INTEGER NOT NULL REFERENCES job_swms(id),
      user_id INTEGER NOT NULL REFERENCES users(id),
      PRIMARY KEY(assignment_id,user_id)
    );
    CREATE TABLE IF NOT EXISTS job_swms_supervisor_signatures (
      assignment_id INTEGER NOT NULL, version INTEGER NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id), name TEXT NOT NULL, signature TEXT NOT NULL,
      signed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(assignment_id,version),
      FOREIGN KEY(assignment_id,version) REFERENCES job_swms_versions(assignment_id,version)
    );
    CREATE TABLE IF NOT EXISTS job_swms_signatures (
      assignment_id INTEGER NOT NULL, version INTEGER NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id),
      name TEXT NOT NULL, role TEXT NOT NULL, signature TEXT NOT NULL,
      signed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(assignment_id,version,user_id),
      FOREIGN KEY(assignment_id,version) REFERENCES job_swms_versions(assignment_id,version)
    );
    CREATE TABLE IF NOT EXISTS job_swms_site_signatures (
      assignment_id INTEGER NOT NULL, version INTEGER NOT NULL, submission_id TEXT NOT NULL,
      recorded_by INTEGER NOT NULL REFERENCES users(id),
      name TEXT NOT NULL, role TEXT NOT NULL, signature TEXT NOT NULL,
      signed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(assignment_id,version,submission_id),
      FOREIGN KEY(assignment_id,version) REFERENCES job_swms_versions(assignment_id,version)
    );
  `);
  const select='SELECT a.id,a.job_id,a.document_id,a.required,d.title,c.name AS job,c.active AS job_active FROM job_swms a JOIN catalog c ON c.id=a.job_id JOIN swms_documents d ON d.id=a.document_id';
  const assignedToViewer=`(EXISTS (
    SELECT 1 FROM job_swms_workers w WHERE w.assignment_id=a.id AND w.user_id=?
  ) OR ? = (SELECT json_extract(v.details,'$.supervisorId') FROM job_swms_versions v
    WHERE v.assignment_id=a.id ORDER BY v.version DESC LIMIT 1))`;
  const assignment=id=>{
    const row=db.prepare(select+' WHERE a.id=?').get(id);
    if(!row)throw Error('Project SWMS not found.');
    return row;
  };
  const latest=id=>db.prepare('SELECT version,details FROM job_swms_versions WHERE assignment_id=? ORDER BY version DESC LIMIT 1').get(id);
  const pendingWorkers=id=>db.prepare('SELECT u.id,u.name FROM job_swms_workers w JOIN users u ON u.id=w.user_id WHERE w.assignment_id=? ORDER BY u.name').all(id);
  const signatures=(id,version,viewer)=>db.prepare(`SELECT user_id,name,role,signed_at,
    CASE WHEN ? OR user_id=? THEN signature END AS signature FROM job_swms_signatures
    WHERE assignment_id=? AND version=?
    UNION ALL
    SELECT NULL,name,role,signed_at,CASE WHEN ? THEN signature END
    FROM job_swms_site_signatures WHERE assignment_id=? AND version=?
    ORDER BY signed_at,user_id`).all(viewer.role==='manager'?1:0,viewer.id,id,version,viewer.role==='manager'?1:0,id,version);
  const supervisorSignOff=(id,version,includeImage=false)=>db.prepare(`SELECT user_id,name,signed_at,
    CASE WHEN ? THEN signature END AS signature FROM job_swms_supervisor_signatures
    WHERE assignment_id=? AND version=?`).get(includeImage?1:0,id,version);
  const summary=(row,viewer)=>{
    const current=latest(row.id);
    const workers=pendingWorkers(row.id);
    const signed=current?signatures(row.id,current.version,viewer):[];
    const missing=workers.filter(worker=>!signed.some(person=>person.user_id===worker.id));
    const details=current?JSON.parse(current.details):{};
    const supervisorSigned=current?supervisorSignOff(row.id,current.version):null;
    let status='Not started';
    if(current){
      if(!complete(details))status='Details required';
      else if(current.version>1&&!signed.length)status='Review required';
      else status=signed.length&&!missing.length&&(!details.supervisorId||supervisorSigned)?'Current':'Awaiting signatures';
    }
    return {...row,status,version:current?.version||0,details,workers,missing,signed,supervisorSigned};
  };
  function complete(details){return details.site&&details.date&&details.supervisor}
  const route=fn=>(req,res)=>{
    res.set('Cache-Control','no-store');
    try{fn(req,res)}catch(error){fail(res,error)}
  };
  app.get('/api/job-swms',auth,route((req,res)=>{
    const order=' ORDER BY c.name COLLATE NOCASE,d.title COLLATE NOCASE';
    const rows=req.user.role==='manager'?db.prepare(select+order).all()
      :db.prepare(select+' WHERE '+assignedToViewer+order).all(req.user.id,req.user.id);
    res.json(rows.map(row=>{
      const {status,version,signed,details,supervisorSigned}=summary(row,req.user);
      const signedByMe=signed.some(worker=>worker.user_id===req.user.id)&&
        (details.supervisorId!==req.user.id||Boolean(supervisorSigned));
      const previouslySigned=Boolean(db.prepare(`SELECT 1 FROM job_swms_signatures
        WHERE assignment_id=? AND user_id=? AND version<? LIMIT 1`).get(row.id,req.user.id,version));
      return {...row,status,version,signedByMe,previouslySigned};
    }));
  }));
  app.get('/api/job-swms/notifications',auth,route((req,res)=>{
    const rows=db.prepare(select+' WHERE '+assignedToViewer+
      ' ORDER BY c.name COLLATE NOCASE,d.title COLLATE NOCASE').all(req.user.id,req.user.id);
    res.json(rows.flatMap(row=>{
      const {details,missing,supervisorSigned}=summary(row,req.user);
      const supervisor=details.supervisorId===req.user.id&&!supervisorSigned;
      return supervisor||missing.some(worker=>worker.id===req.user.id)
        ?[{id:row.id,title:row.title,job:row.job,ready:Boolean(complete(details)),supervisor}]:[];
    }));
  }));
  const start=db.transaction((jobId,documentId,required,userId,projectName,clientName)=>{
    if(projectName!==undefined){
      if(jobId!==undefined)throw Error('Choose an existing project or create a new one.');
      jobId=createProject({name:projectName,client_name:clientName});
    }
    if(!Number.isSafeInteger(jobId)||!Number.isSafeInteger(documentId))throw Error('Select a project and SWMS.');
    if(!db.prepare("SELECT id FROM catalog WHERE id=? AND kind='job' AND active=1").get(jobId??null))throw Error('Select an active job.');
    if(!db.prepare('SELECT id FROM swms_documents WHERE id=? AND deleted_at IS NULL').get(documentId??null))throw Error('Select an available SWMS.');
    db.prepare('INSERT INTO job_swms(job_id,document_id,required,assigned_by) VALUES (?,?,?,?) ON CONFLICT(job_id,document_id) DO UPDATE SET required=1 WHERE excluded.required=1').run(jobId,documentId,required?1:0,userId);
    return db.prepare('SELECT id FROM job_swms WHERE job_id=? AND document_id=?').get(jobId,documentId);
  });
  app.post('/api/job-swms',auth,manager,route((req,res)=>{
    const {jobId,documentId,required,projectName,clientName}=req.body;
    res.json(start.immediate(jobId,documentId,required===true,req.user.id,projectName,clientName));
  }));
  const uploadForProject=db.transaction(({jobId,title,pdf,required},userId)=>{
    if(typeof title!=='string'||!title.trim()||title.length>200||!validFormPdf(pdf)){
      throw Error('Enter a title and choose a PDF up to 3 MB.');
    }
    const document=db.prepare('INSERT INTO swms_documents(title,pdf,uploaded_by) VALUES (?,?,?)').run(title.trim(),pdf,userId);
    return start(jobId,Number(document.lastInsertRowid),required===true,userId);
  });
  app.post('/api/job-swms/upload',auth,manager,route((req,res)=>{
    res.status(201).json(uploadForProject.immediate(req.body,req.user.id));
  }));
  app.get('/api/crew-projects/:jobId/swms',auth,route((req,res)=>{
    const rows=db.prepare(select+' WHERE a.job_id=? ORDER BY d.title COLLATE NOCASE').all(req.params.jobId);
    res.json(rows.map(row=>{
      const {status,version}=summary(row,req.user);
      return {...row,status,version};
    }));
  }));
  app.get('/api/job-swms/:id',auth,route((req,res)=>{
    const row=assignment(req.params.id);
    const record=summary(row,req.user);
    const managerView=req.user.role==='manager';
    const canFillDetails=Boolean(row.job_active)&&!complete(record.details);
    const versions=db.prepare('SELECT version,details,saved_at FROM job_swms_versions WHERE assignment_id=? ORDER BY version DESC').all(row.id)
      .filter(item=>managerView||item.version===record.version||db.prepare(
        'SELECT 1 FROM job_swms_signatures WHERE assignment_id=? AND version=? AND user_id=?'
      ).get(row.id,item.version,req.user.id))
      .map(item=>({...item,details:JSON.parse(item.details),signed:signatures(row.id,item.version,req.user)}));
    const supervisors=managerView||canFillDetails?db.prepare('SELECT name FROM users WHERE active=1 ORDER BY name COLLATE NOCASE').all():[];
    res.json({...record,versions,supervisors,canFillDetails});
  }));
  app.get('/api/job-swms/:id/master',auth,route((req,res)=>{
    const row=assignment(req.params.id);
    const item=db.prepare('SELECT d.pdf FROM job_swms a JOIN swms_documents d ON d.id=a.document_id WHERE a.id=?').get(row.id);
    res.set({'Content-Disposition':'inline','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'"});
    res.type('application/pdf').send(Buffer.from(item.pdf,'base64'));
  }));
  app.get('/api/job-swms/:id/versions/:version/pdf',auth,async(req,res)=>{
    res.set('Cache-Control','no-store');
    try{
      const row=assignment(req.params.id);
      const version=db.prepare('SELECT version,details FROM job_swms_versions WHERE assignment_id=? AND version=?').get(row.id,req.params.version);
      if(!version)return res.status(404).json({error:'SWMS version not found.'});
      if(req.user.role!=='manager'&&version.version!==latest(row.id)?.version&&!db.prepare(
        'SELECT 1 FROM job_swms_signatures WHERE assignment_id=? AND version=? AND user_id=?'
      ).get(row.id,version.version,req.user.id))return res.status(403).json({error:'This version is unavailable.'});
      const source=db.prepare('SELECT pdf FROM swms_documents WHERE id=?').get(row.document_id);
      const viewer=req.user.role==='manager'?req.user:{...req.user,role:'manager'};
      const document=await completedSwmsPdf(Buffer.from(source.pdf,'base64'),row.job,version.version,
        JSON.parse(version.details),signatures(row.id,version.version,viewer),supervisorSignOff(row.id,version.version,true));
      if(!document)return res.status(422).json({error:'This PDF template does not have the supported SWMS fields.'});
      res.type('application/pdf').send(Buffer.from(document));
    }catch(error){fail(res,error)}
  });
  const save=db.transaction((id,base,details,user)=>{
    const current=latest(id);
    if((current?.version||0)!==base)throw Error('Someone has updated this SWMS. Reopen it before saving.');
    const json=JSON.stringify(details);
    if(current?.details===json)return;
    db.prepare('INSERT INTO job_swms_versions(assignment_id,version,details,saved_by) VALUES (?,?,?,?)').run(id,base+1,json,user);
  });
  function cleanDetails(details,previous){
    if(!details||typeof details!=='object'||Array.isArray(details))throw Error('Invalid SWMS details.');
    const fields=Object.fromEntries(swmsFields.map(key=>{
      const value=details[key]??'';
      if(typeof value!=='string'||value.length>3000)throw Error('Keep each field under 3,000 characters.');
      return [key,value.trim()];
    }));
    if(fields.date&&(!/^\d{4}-\d{2}-\d{2}$/.test(fields.date)||!Number.isFinite(Date.parse(fields.date))||new Date(fields.date).toISOString().slice(0,10)!==fields.date))throw Error('Choose a valid work date.');
    const supervisorId=fields.supervisor===previous?.supervisor&&previous.supervisorId||
      db.prepare('SELECT id FROM users WHERE name=? COLLATE NOCASE AND active=1').get(fields.supervisor)?.id;
    if(supervisorId)fields.supervisorId=supervisorId;
    else if(fields.supervisor&&fields.supervisor!==previous?.supervisor)throw Error('Select a site supervisor from the Crew Hub account list.');
    return fields;
  }
  app.put('/api/job-swms/:id/details',auth,route((req,res)=>{
    const row=assignment(req.params.id);
    const {version,details}=req.body;
    if(!Number.isInteger(version))throw Error('Invalid SWMS version.');
    const previous=JSON.parse(latest(row.id)?.details||'{}');
    const fields=cleanDetails(details,previous);
    if(req.user.role!=='manager'){
      if(!row.job_active||complete(previous))return res.status(403).json({error:'Only the office can revise this SWMS.'});
      if(!complete(fields))throw Error('Complete the site, date and supervisor first.');
    }
    save.immediate(row.id,version,fields,req.user.id);
    res.json({ok:true});
  }));
  const findSigningWorker=db.prepare("SELECT id FROM users WHERE id=? AND active=1 AND (role='employee' OR id=?)");
  const addSigningWorker=db.prepare('INSERT OR IGNORE INTO job_swms_workers VALUES (?,?)');
  const assignSigningWorkers=db.transaction((id,userIds,actorId)=>{
    if(!complete(JSON.parse(latest(id)?.details||'{}')))throw Error('Save the site, date and supervisor before sending this SWMS.');
    for(const userId of new Set(userIds)){
      if(!findSigningWorker.get(userId,actorId))throw Error('Select active workers only.');
      addSigningWorker.run(id,userId);
    }
  });
  app.post('/api/job-swms/:id/workers',auth,manager,route((req,res)=>{
    const row=assignment(req.params.id);
    const userIds=req.body.userIds??[req.body.userId];
    if(!Array.isArray(userIds)||!userIds.length||userIds.some(id=>!Number.isSafeInteger(id)||id<1)){
      throw Error('Select at least one active worker.');
    }
    assignSigningWorkers.immediate(row.id,userIds,req.user.id);
    res.json({ok:true});
  }));
  const sign=db.transaction((id,version,role,signature,user,details)=>{
    const previous=latest(id);
    if((previous?.version||0)!==version)throw Error('The SWMS has changed. Reopen and review the current version.');
    if(details)save(id,version,details,user.id);
    const current=latest(id);
    if(!current)throw Error('Complete the site details before signing.');
    if(!complete(JSON.parse(current.details)))throw Error('Complete the site, date and supervisor first.');
    db.prepare('INSERT OR IGNORE INTO job_swms_signatures(assignment_id,version,user_id,name,role,signature) VALUES (?,?,?,?,?,?)')
      .run(id,current.version,user.id,user.name,role,signature);
    if(user.role==='employee'||JSON.parse(current.details).supervisorId===user.id)db.prepare('INSERT OR IGNORE INTO job_swms_workers VALUES (?,?)').run(id,user.id);
  });
  app.post('/api/job-swms/:id/sign',auth,route((req,res)=>{
    const row=assignment(req.params.id);
    if(!row.job_active&&req.user.role!=='manager'&&!db.prepare(select+' WHERE a.id=? AND '+assignedToViewer)
      .get(row.id,req.user.id,req.user.id))return res.status(403).json({error:'This project is archived.'});
    const {version,signature,reviewed,details}=req.body;
    const role=req.user.role==='employee'?'Worker':req.body.role;
    if(reviewed!==true||!Number.isInteger(version)||typeof role!=='string'||!role.trim()||role.length>100||
       typeof signature!=='string'||signature.length>1000000||!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(signature)){
      throw Error('Enter your work role and draw your signature.');
    }
    if(details!==undefined&&req.user.role!=='manager')return res.status(403).json({error:'Only the office can edit SWMS details.'});
    sign.immediate(row.id,version,role.trim(),signature,req.user,details===undefined?undefined:cleanDetails(details,JSON.parse(latest(row.id)?.details||'{}')));
    res.json({ok:true});
  }));
  const signOnSite=db.transaction((id,actor,{version,submissionId,name,role,signature})=>{
    const row=assignment(id);
    const duplicate=db.prepare(`SELECT 1 FROM job_swms_site_signatures
      WHERE assignment_id=? AND version=? AND submission_id=? AND recorded_by=?`).get(id,version,submissionId,actor);
    if(duplicate)return;
    if(!row.job_active)throw Error('This project is archived.');
    const current=latest(id);
    if(!current||current.version!==version)throw Error('The SWMS has changed. Reopen and review the current version.');
    if(!complete(JSON.parse(current.details)))throw Error('Complete the site, date and supervisor first.');
    db.prepare(`INSERT INTO job_swms_site_signatures
      (assignment_id,version,submission_id,recorded_by,name,role,signature) VALUES (?,?,?,?,?,?,?)`)
      .run(id,version,submissionId,actor,name.trim(),role.trim(),signature);
  });
  app.post('/api/job-swms/:id/site-sign',auth,route((req,res)=>{
    const {version,submissionId,name,role,signature,reviewed}=req.body;
    if(reviewed!==true||!Number.isSafeInteger(version)||typeof submissionId!=='string'||
      !/^[0-9a-f-]{36}$/.test(submissionId)||typeof name!=='string'||!name.trim()||name.length>150||
      typeof role!=='string'||!role.trim()||role.length>100||typeof signature!=='string'||
      signature.length>1000000||!/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]+$/.test(signature)){
      throw Error('Enter the signer’s name and work role or company, confirm review and draw a signature.');
    }
    signOnSite.immediate(req.params.id,req.user.id,{version,submissionId,name,role,signature});
    res.json({ok:true});
  }));
  const signSupervisor=db.transaction((id,version,signature,user)=>{
    const current=latest(id);
    if(!current||current.version!==version)throw Error('The SWMS has changed. Reopen and review the current version.');
    const details=JSON.parse(current.details);
    if(details.supervisorId!==user.id)throw Error('Only the selected site supervisor can sign here.');
    if(!signatures(id,version,user).some(worker=>worker.user_id===user.id)){
      throw Error('Complete your general signature first.');
    }
    db.prepare('INSERT OR IGNORE INTO job_swms_supervisor_signatures(assignment_id,version,user_id,name,signature) VALUES (?,?,?,?,?)')
      .run(id,version,user.id,user.name,signature);
  });
  app.post('/api/job-swms/:id/supervisor-sign',auth,route((req,res)=>{
    const row=assignment(req.params.id);
    const {version,signature,reviewed}=req.body;
    if(reviewed!==true||!Number.isInteger(version)||typeof signature!=='string'||signature.length>1000000||
       !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(signature))throw Error('Confirm your review and draw your supervisor signature.');
    signSupervisor.immediate(row.id,version,signature,req.user);
    res.json({ok:true});
  }));

}
