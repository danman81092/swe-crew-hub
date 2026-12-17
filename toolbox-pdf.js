import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const PAGE = [595.28, 841.89], M = 42, W = PAGE[0] - M * 2;
const NAVY = rgb(.025,.13,.24), BLUE = rgb(.055,.42,.72), INK = rgb(.08,.15,.23);
const MUTED = rgb(.32,.39,.46), BORDER = rgb(.84,.88,.92), GREEN = rgb(.06,.42,.24), RED = rgb(.66,.12,.12);
const dateLabel = value => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  return match ? match[3]+'/'+match[2]+'/'+match[1] : String(value || 'Not recorded');
};
const stamp = value => {
  if(!value) return 'Not recorded';
  const date = new Date(value);
  return Number.isFinite(+date) ? date.toLocaleString('en-AU',{timeZone:'Australia/Melbourne'}) : String(value);
};
export function toolboxFilename(talk,project){
  const label = String(project || 'Project').replace(/[^a-zA-Z0-9-]+/g,'_').replace(/^_+|_+$/g,'').slice(0,80) || 'Project';
  const day = /^\d{4}-\d{2}-\d{2}$/.test(talk.data?.date || '') ? talk.data.date : 'Undated';
  return 'SWE_Toolbox_Talk_'+day+'_'+label+'_'+talk.id+'.pdf';
}

export async function createToolboxPdf(talk, project, logoBytes = null){
  const data = talk.data, doc = await PDFDocument.create();
  const normal = await doc.embedFont(StandardFonts.Helvetica), bold = await doc.embedFont(StandardFonts.HelveticaBold);
  doc.setTitle('Completed Toolbox Talk - '+String(project||'Unallocated')+' - '+dateLabel(data.date));
  doc.setAuthor('South West Earthworks Pty Ltd');
  let logo;
  if(logoBytes)try{logo=await doc.embedJpg(logoBytes)}catch{}
  let page,y;
  function clean(value,font){
    return [...String(value??'').normalize('NFC').replace(/\r\n?/g,'\n').replace(/\t/g,' ')]
      .map(c=>{if(c==='\n')return c;try{font.encodeText(c);return c}catch{return '?'}}).join('');
  }
  function wrap(value,font,size,width){
    const lines=[];
    for(const para of clean(value,font).split('\n')){
      if(!para.trim()){lines.push('');continue}
      let line='';
      for(const word of para.trim().split(/\s+/)){
        const trial=line?line+' '+word:word;
        if(font.widthOfTextAtSize(trial,size)<=width){line=trial;continue}
        if(line){lines.push(line);line=''}
        for(const c of word){
          if(line&&font.widthOfTextAtSize(line+c,size)>width){lines.push(line);line=''}
          line+=c;
        }
      }
      lines.push(line);
    }
    return lines;
  }
  function newPage(){
    page=doc.addPage(PAGE);
    page.drawRectangle({x:0,y:PAGE[1]-86,width:PAGE[0],height:86,color:NAVY});
    page.drawRectangle({x:0,y:PAGE[1]-89,width:PAGE[0],height:3,color:BLUE});
    let x=M;
    if(logo){
      const scale=Math.min(64/logo.width,49/logo.height),w=logo.width*scale,h=logo.height*scale;
      page.drawRectangle({x:M,y:PAGE[1]-72,width:72,height:56,color:rgb(1,1,1)});
      page.drawImage(logo,{x:M+(72-w)/2,y:PAGE[1]-72+(56-h)/2,width:w,height:h});
      x+=84;
    }
    page.drawText('SOUTH WEST EARTHWORKS PTY LTD',{x,y:PAGE[1]-32,size:10.5,font:bold,color:rgb(.78,.89,1)});
    page.drawText('Daily Toolbox Talk',{x,y:PAGE[1]-57,size:23,font:bold,color:rgb(1,1,1)});
    y=PAGE[1]-114;
  }
  function ensure(h){if(!page||y-h<58)newPage()}
  function paragraph(value,{size=10.5,font=normal,color=INK,space=4,indent=0}={}){
    for(const line of wrap(value,font,size,W-indent)){
      ensure(size+5);
      if(line)page.drawText(line,{x:M+indent,y,size,font,color});
      y-=size+4;
    }
    y-=space;
  }
  function heading(label){
    ensure(45);y-=8;paragraph(label,{size:14,font:bold,color:BLUE,space:7});
  }
  async function signature(label,value,when){
    let image;
    if(typeof value==='string'&&/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(value)){
      try{
        const bytes=Buffer.from(value.split(',')[1],'base64');
        image=await (value.startsWith('data:image/png')?doc.embedPng(bytes):doc.embedJpg(bytes));
      }catch{}
    }
    const scale=image?Math.min(1,250/image.width,62/image.height):0, h=image?image.height*scale:0;
    ensure(h+53);
    paragraph(label,{font:bold,space:2});
    if(image){
      page.drawRectangle({x:M,y:y-h-4,width:Math.max(image.width*scale+12,120),height:h+8,borderColor:BORDER,borderWidth:.7});
      page.drawImage(image,{x:M+6,y:y-h,width:image.width*scale,height:h});
      y-=h+12;
    }else paragraph('Signature unavailable in stored record',{color:RED,space:3});
    paragraph('Signed: '+stamp(when),{size:9,color:MUTED,space:6});
  }
  function checks(key){
    const questions=Array.isArray(data[key+'Questions'])?data[key+'Questions']:[];
    const answers=Array.isArray(data[key])?data[key]:[];
    if(!questions.length)paragraph('Checklist questions not recorded.',{color:MUTED});
    questions.forEach((question,index)=>{
      const answer=String(answers[index]||'Not recorded');
      const lines=wrap(question,normal,10.5,W-100);
      ensure(Math.min(lines.length*14.5+10,100));
      for(let i=0;i<lines.length;i++){
        ensure(17);
        if(lines[i])page.drawText(lines[i],{x:M,y,size:10.5,font:normal,color:INK});
        if(i===0)page.drawText(clean(answer,bold),{x:M+W-94,y,size:10,font:bold,color:answer==='Yes'?GREEN:answer==='No'?RED:MUTED});
        y-=14.5;
      }
      page.drawLine({start:{x:M,y:y+3},end:{x:M+W,y:y+3},thickness:.5,color:BORDER});
      y-=7;
    });
  }
  newPage();
  paragraph('COMPLETED - MORNING AND END-OF-DAY',{size:11,font:bold,color:GREEN,space:8});
  paragraph('Date: '+dateLabel(data.date)+'  |  Record #'+talk.id,{font:bold,size:12});
  paragraph('Client / project: '+(project||'Unallocated'));
  paragraph('Site / road: '+(data.site||'Not recorded'));
  paragraph('Presenter / supervisor: '+(data.presenter||'Not recorded'));
  paragraph('Recorded by: '+(talk.employee||'Not recorded'));
  paragraph('Work: '+(data.work||'Not recorded'),{space:8});
  heading('Morning health & safety discussion');
  checks('morning');
  paragraph('Additional hazards / discussion: '+(data.discussion||'None recorded'),{space:6});
  await signature('Morning supervisor signature',data.morningSignature,data.morningAt);
  const attendance=Array.isArray(data.attendance)?data.attendance:[];
  if(attendance.length)ensure(190);
  heading('Attendance - '+attendance.length+' personnel');
  for(const attendee of attendance){
    ensure(145);
    paragraph(String(attendee.name||'Not recorded')+' | '+String(attendee.company||'Not recorded'),{font:bold,space:3});
    await signature('Attendee signature',attendee.signature,attendee.at);
  }
  heading('End-of-day checks');
  checks('end');
  paragraph('Handover notes: '+(data.handover||'None recorded'),{space:6});
  await signature('End-of-day supervisor signature',data.endSignature,data.endAt);
  const pages=doc.getPages();
  pages.forEach((p,i)=>{
    const right='Page '+(i+1)+' of '+pages.length;
    p.drawLine({start:{x:M,y:43},end:{x:PAGE[0]-M,y:43},thickness:.7,color:BORDER});
    p.drawText('SWE | Toolbox talk #'+talk.id,{x:M,y:28,size:9,font:normal,color:MUTED});
    p.drawText(right,{x:PAGE[0]-M-normal.widthOfTextAtSize(right,9),y:28,size:9,font:normal,color:MUTED});
  });
  return doc.save();
}
