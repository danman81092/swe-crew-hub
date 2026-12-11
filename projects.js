import { prestartPdf } from './prestart-pdf.js';

export function registerProjects({app, db, auth, manager, fail, docketQuantities, renameCatalogProject}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_folders (
      job_id INTEGER PRIMARY KEY REFERENCES catalog(id),
      safety_id INTEGER UNIQUE REFERENCES safety_projects(id),
      notes TEXT NOT NULL DEFAULT '',
      schedule TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS project_plans (
      id INTEGER PRIMARY KEY,
      job_id INTEGER NOT NULL REFERENCES catalog(id),
      filename TEXT NOT NULL,
      pdf BLOB NOT NULL,
      uploaded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS project_plans_job ON project_plans(job_id);
    CREATE INDEX IF NOT EXISTS prestarts_project ON prestarts(project_id);
  `);

  function projectName(rawName) {
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    if (!name || name.length > 200) throw Error('Enter a project name of up to 200 characters.');
    return name;
  }

  function projectClient(clientId, rawClientName) {
    let client;
    if (clientId != null) {
      client = db.prepare('SELECT id,active FROM safety_clients WHERE id=?').get(clientId);
    } else {
      const clientName = typeof rawClientName === 'string' ? rawClientName.trim() : '';
      if (!clientName || clientName.length > 150) throw Error('Enter a client / contractor name of up to 150 characters.');
      client = db.prepare('SELECT id,active FROM safety_clients WHERE name=? COLLATE NOCASE ORDER BY active DESC,id LIMIT 1').get(clientName);
      if (!client) client = {id:db.prepare('INSERT INTO safety_clients(name) VALUES (?)').run(clientName).lastInsertRowid,active:1};
    }
    if (!client?.active) throw Error('Choose an active client / contractor.');
    return client;
  }

  const createProject = db.transaction(({name: rawName, client_id: clientId, client_name: rawClientName})=>{
    const name = projectName(rawName);
    if (db.prepare("SELECT 1 FROM catalog WHERE kind='job' AND trim(name)=? COLLATE NOCASE").get(name)) {
      throw Error('A project with this name already exists.');
    }
    const client = projectClient(clientId,rawClientName);
    const existing = db.prepare('SELECT id,active FROM safety_projects WHERE client_id=? AND name=? COLLATE NOCASE').get(client.id,name);
    if (existing && (!existing.active || db.prepare('SELECT 1 FROM project_folders WHERE safety_id=?').get(existing.id))) {
      throw Error('This client already has an archived or linked pre-start project with that name.');
    }
    const safetyId = existing?.id ?? db.prepare('INSERT INTO safety_projects(client_id,name) VALUES (?,?)').run(client.id,name).lastInsertRowid;
    const id = db.prepare("INSERT INTO catalog(kind,name) VALUES ('job',?)").run(name).lastInsertRowid;
    db.prepare('INSERT INTO project_folders(job_id,safety_id) VALUES (?,?)').run(id,safetyId);
    return id;
  });

  app.post('/api/project-folders',auth,manager,(req,res)=>{
    try {
      res.status(201).json({id:createProject.immediate(req.body)});
    } catch(error) { fail(res,error); }
  });

  const findJob = db.prepare("SELECT id,name,active FROM catalog WHERE kind='job' AND id=?");
  const findFolder = db.prepare('SELECT * FROM project_folders WHERE job_id=?');
  const findPlans = db.prepare('SELECT id,filename,uploaded_at FROM project_plans WHERE job_id=? ORDER BY id DESC');
  const findPrestarts = db.prepare(`
    SELECT p.id,p.created_at,p.hours,p.notes,p.checks,u.name AS employee,e.name AS equipment
    FROM prestarts p JOIN users u ON u.id=p.user_id
    LEFT JOIN equipment e ON e.id=p.equipment_id
    WHERE p.project_id=? ORDER BY p.id DESC
  `);
  function withJob(req, res, callback) {
    try {
      const job = findJob.get(Number(req.params.id));
      if (!job) return res.status(404).json({error:'Project not found'});
      res.set('Cache-Control','no-store');
      callback(job);
    } catch (error) {
      fail(res,error);
    }
  }
  const submittedDockets = db.prepare(`
    SELECT r.id,r.date,coalesce(r.week,r.date) AS week,r.status,r.user_id,r.data,u.name AS employee
    FROM records r JOIN users u ON u.id=r.user_id
    WHERE r.type='docket' AND (r.status IN ('submitted','approved') OR (?=1 AND r.status IN ('draft','returned')))
      AND (?='' OR coalesce(r.week,r.date)=?)
      AND CASE WHEN json_extract(r.data,'$.job_catalog_id')
        THEN CAST(json_extract(r.data,'$.job_catalog_id') AS INTEGER)=?
        ELSE lower(trim(json_extract(r.data,'$.job')))=lower(trim(?))
      END
    ORDER BY week DESC,r.id DESC
  `);
  function projectDockets(job, includeDrafts=false, week='') {
    return submittedDockets.all(Number(includeDrafts),week,week,job.id,job.name).map(row=>({...row,data:JSON.parse(row.data)}));
  }

  function crewDocket({data,user_id,...record},viewerId){
    const quantities = items=>(items||[]).map(({name,unit,qty,daily,fromCartage})=>({name,unit,qty,daily,fromCartage}));
    return {
      own: user_id===viewerId,
      ...record,
      data:{
        job:data.job,
        job_catalog_id:data.job_catalog_id,
        description:data.description||'',
        machines:quantities(data.machines),
        materials:quantities(data.materials),
        loads:(data.loads||[]).map(({date,material,tonnes,volumeM3,quantityUnit})=>({date,material,tonnes,volumeM3,quantityUnit}))
      }
    };
  }

  const otherActiveDockets=db.prepare(`
    SELECT r.id,r.date,coalesce(r.week,r.date) AS week,r.status,r.user_id,r.data,u.name AS employee
    FROM records r JOIN users u ON u.id=r.user_id
    WHERE r.type='docket' AND r.user_id<>? AND NOT EXISTS (
      SELECT 1 FROM catalog c WHERE c.kind='job' AND c.active=0 AND CASE
        WHEN json_extract(r.data,'$.job_catalog_id') THEN c.id=CAST(json_extract(r.data,'$.job_catalog_id') AS INTEGER)
        ELSE lower(trim(c.name))=lower(trim(json_extract(r.data,'$.job')))
      END
    )
    ORDER BY week DESC,r.id DESC
  `);
  app.get('/api/project-dockets',auth,(req,res)=>{
    res.set('Cache-Control','no-store');
    res.json(otherActiveDockets.all(req.user.id).map(row=>crewDocket({...row,data:JSON.parse(row.data)},req.user.id)));
  });

  app.get('/api/project-dockets/:id',auth,(req,res)=>withJob(req,res,job=>{
    if(req.user.role!=='manager'&&!job.active)return res.status(404).json({error:'Project not found'});
    const dockets=projectDockets(job,true,String(req.query.week||'')).map(row=>crewDocket(row,req.user.id));
    res.json({job,dockets});
  }));

  const submitProjectDockets=db.transaction((job,week,actor)=>{
    const drafts=projectDockets(job,true,week).filter(row=>['draft','returned'].includes(row.status));
    let submitted=0;
    for(const {id,data,employee} of drafts){
      const loads=data.loads||[];
      const weekEnd=new Date(Date.parse(week)+6*86400000).toISOString().slice(0,10);
      if(loads.some(load=>!String(load.material||'').trim()||!(Number(load.quantityUnit==='m3'?load.volumeM3:load.tonnes)>0)||!/^\d{4}-\d{2}-\d{2}$/.test(load.date||'')||load.date<week||load.date>weekEnd)){
        throw Error(employee+' has an incomplete load in this docket.');
      }
      if(!loads.length&&!data.photos?.length&&![...(data.machines||[]),...(data.materials||[])].some(item=>Number(item.qty)>0))continue;
      db.prepare("UPDATE records SET status='submitted',submitted_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(id);
      db.prepare("INSERT INTO audit(record_id,actor_id,action,details) VALUES (?,?,'submitted',?)").run(id,actor,'Shared project docket');
      submitted++;
    }
    if(!submitted)throw Error('There are no draft entries to submit for this week.');
    return submitted;
  });
  app.post('/api/project-dockets/:id/submit',auth,(req,res)=>withJob(req,res,job=>{
    const {week}=req.body;
    if(!job.active)throw Error('This project is archived.');
    if(typeof week!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(week)||new Date(week).getUTCDay()!==1)throw Error('Choose a valid Monday.');
    res.json({submitted:submitProjectDockets.immediate(job,week,req.user.id)});
  }));

  app.get('/api/project-folders/:id',auth,manager,(req,res)=>withJob(req,res,job=>{
    const folder = findFolder.get(job.id);
    const machines = [];
    for (const {id,week,status,employee,data} of projectDockets(job)) {
      for (const machine of docketQuantities(data.machines || [],'machine','hours')) {
        if (machine.unit === 'hours') machines.push({id,week,status,employee,name:machine.name,hours:machine.qty});
      }
    }
    const prestarts = folder?.safety_id ? findPrestarts.all(folder.safety_id).map(row=>{
      const {checks,...details} = row;
      return {...details,defects:JSON.parse(checks).filter(check=>check.result==='fail').map(check=>check.item)};
    }) : [];
    const costing = db.prepare('SELECT id,client FROM costing_jobs WHERE catalog_id=?').get(job.id);
    res.json({job,folder,machines,prestarts,costing,plans:findPlans.all(job.id)});
  }));

  app.get('/api/crew-projects',auth,(req,res)=>{
    res.set('Cache-Control','no-store');
    res.json(db.prepare("SELECT id,name,active FROM catalog WHERE kind='job' ORDER BY active DESC,name COLLATE NOCASE").all());
  });

  app.get('/api/crew-projects/:id',auth,(req,res)=>withJob(req,res,job=>{
    const safetyId = findFolder.get(job.id)?.safety_id;
    const prestarts = safetyId ? findPrestarts.all(safetyId).map(({id,created_at,employee,equipment})=>
      ({id,created_at,employee,equipment})) : [];
    res.json({job,prestarts,plans:findPlans.all(job.id)});
  }));

  const findPrestartPdf = db.prepare(`
    SELECT p.*,u.name AS employee,e.name AS equipment
    FROM prestarts p JOIN users u ON u.id=p.user_id
    LEFT JOIN equipment e ON e.id=p.equipment_id
    WHERE p.project_id=? AND p.id=?
  `);
  app.get('/api/crew-projects/:id/prestarts/:checkId/pdf',auth,(req,res)=>withJob(req,res,job=>{
    const safetyId = findFolder.get(job.id)?.safety_id;
    const check = safetyId && findPrestartPdf.get(safetyId,Number(req.params.checkId));
    if (!check) return res.status(404).json({error:'Pre-start not found'});
    prestartPdf(job.name,check)
      .then(bytes=>res.type('application/pdf').send(Buffer.from(bytes)))
      .catch(error=>fail(res,error));
  }));

  const updateProjectIdentity = db.transaction((job,{name: rawName,client_name: rawClientName})=>{
    const name = projectName(rawName);
    const client = projectClient(null,rawClientName);
    const folder = findFolder.get(job.id);
    const findSafetyProject = db.prepare(
      'SELECT id FROM safety_projects WHERE client_id=? AND trim(name)=? COLLATE NOCASE ORDER BY id LIMIT 1');
    let safetyId = folder?.safety_id;
    const target = findSafetyProject.get(client.id,name);
    if (safetyId && target && target.id !== safetyId) {
      throw Error('A pre-start project with this name already exists for this client / contractor.');
    }
    if (!safetyId) {
      const legacy = findSafetyProject.get(client.id,job.name);
      if (legacy && target && legacy.id !== target.id) {
        throw Error('Both names already exist in the pre-start register. Choose a unique project name.');
      }
      safetyId = (legacy ?? target)?.id;
      if (safetyId && db.prepare('SELECT 1 FROM project_folders WHERE safety_id=?').get(safetyId)) {
        throw Error('This pre-start project is already linked to another project.');
      }
    }
    if (safetyId) {
      db.prepare('UPDATE safety_projects SET client_id=?,name=? WHERE id=?').run(client.id,name,safetyId);
    } else {
      safetyId = db.prepare('INSERT INTO safety_projects(client_id,name) VALUES (?,?)').run(client.id,name).lastInsertRowid;
    }
    renameCatalogProject(job.id,name);
    db.prepare(`
      INSERT INTO project_folders(job_id,safety_id) VALUES (?,?)
      ON CONFLICT(job_id) DO UPDATE SET safety_id=excluded.safety_id
    `).run(job.id,safetyId);
    const {name: clientName} = db.prepare('SELECT name FROM safety_clients WHERE id=?').get(client.id);
    db.prepare('UPDATE costing_jobs SET client=? WHERE catalog_id=?').run(clientName,job.id);
  });

  app.put('/api/project-folders/:id/identity',auth,manager,(req,res)=>withJob(req,res,job=>{
    updateProjectIdentity.immediate(job,req.body);
    res.json({ok:true});
  }));

  app.put('/api/project-folders/:id',auth,manager,(req,res)=>withJob(req,res,job=>{
    const {notes,schedule} = req.body;
    if (typeof notes !== 'string' || typeof schedule !== 'string' || notes.length > 20000 || schedule.length > 20000) {
      throw Error('Notes and schedule can each contain up to 20,000 characters.');
    }
    const folder = findFolder.get(job.id);
    if (folder?.safety_id || notes.trim() || schedule.trim()) {
      db.prepare(`
        INSERT INTO project_folders(job_id,notes,schedule) VALUES (?,?,?)
        ON CONFLICT(job_id) DO UPDATE SET notes=excluded.notes,schedule=excluded.schedule
      `).run(job.id,notes,schedule);
    } else if (folder) {
      db.prepare('DELETE FROM project_folders WHERE job_id=?').run(job.id);
    }
    res.json({ok:true});
  }));

  app.post('/api/project-folders/:id/plans',auth,manager,(req,res)=>withJob(req,res,job=>{
    const {filename,pdf} = req.body;
    if (typeof filename !== 'string' || !/^[^/\\\x00-\x1f]{1,195}\.pdf$/i.test(filename)) {
      throw Error('Choose a PDF with a valid filename.');
    }
    if (typeof pdf !== 'string' || pdf.length > 7 * 1024 * 1024 * 4 / 3 + 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(pdf)) {
      throw Error('Choose a PDF up to 7 MB.');
    }
    const bytes = Buffer.from(pdf,'base64');
    if (bytes.length > 7 * 1024 * 1024 || bytes.subarray(0,5).toString() !== '%PDF-') {
      throw Error('Choose a valid PDF up to 7 MB.');
    }
    const result = db.prepare('INSERT INTO project_plans(job_id,filename,pdf) VALUES (?,?,?)').run(job.id,filename,bytes);
    res.json({id:result.lastInsertRowid});
  }));

  app.get('/api/project-folders/:id/plans/:planId',auth,(req,res)=>withJob(req,res,job=>{
    const plan = db.prepare('SELECT filename,pdf FROM project_plans WHERE job_id=? AND id=?').get(job.id,Number(req.params.planId));
    if (!plan) return res.status(404).json({error:'Plan not found'});
    if (req.query.preview === '1') return res.type('application/pdf').send(plan.pdf);
    res.attachment(plan.filename).send(plan.pdf);
  }));
  return createProject;
}
