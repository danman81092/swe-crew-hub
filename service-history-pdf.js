import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const PAGE=[595.28,841.89];
const MARGIN=42;
const INK=rgb(.08,.15,.23);
const NAVY=rgb(.025,.13,.24);
const BLUE=rgb(.055,.42,.72);
const MUTED=rgb(.32,.39,.46);
const BORDER=rgb(.84,.88,.92);
const number=v=>Number(v).toLocaleString('en-AU',{maximumFractionDigits:1});
const date=v=>{
  if(!v)return '';
  const m=/^(\d{4})-(\d{2})-(\d{2})/.exec(String(v));
  return m?m[3]+'/'+m[2]+'/'+m[1]:String(v);
};
function clean(text,font){
  const normalized=String(text??'').normalize('NFC').replace(/\r\n?/g,'\n').replace(/\t/g,' ').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'');
  return [...normalized].map(c=>{
    if(c==='\n')return c;
    try{font.encodeText(c);return c}catch{return '?'}
  }).join('');
}
function wrap(text,font,size,width){
  const output=[];
  for(const paragraph of clean(text,font).split('\n')){
    if(!paragraph.trim()){output.push('');continue}
    let line='';
    for(const word of paragraph.trim().split(/\s+/)){
      const trial=line?line+' '+word:word;
      if(font.widthOfTextAtSize(trial,size)<=width){line=trial;continue}
      if(line){output.push(line);line=''}
      let part='';
      for(const c of word){
        if(part&&font.widthOfTextAtSize(part+c,size)>width){output.push(part);part=''}
        part+=c;
      }
      line=part;
    }
    output.push(line);
  }
  return output;
}
function meterText(hours,kms){
  const fields=[];
  if(hours!=null)fields.push(number(hours)+' hrs');
  if(kms!=null)fields.push(number(kms)+' km');
  return fields.join(' | ');
}
export function serviceHistoryFilename(machine){
  const safe=String(machine.name||'equipment').replace(/[^a-zA-Z0-9-]+/g,'_').replace(/^_+|_+$/g,'').slice(0,100)||'Equipment';
  return 'SWE_Service_History_'+safe+'.pdf';
}
export async function createServiceHistoryPdf(machine,services,logoBytes=null,generatedDate=null){
  const doc=await PDFDocument.create();
  const regular=await doc.embedFont(StandardFonts.Helvetica);
  const bold=await doc.embedFont(StandardFonts.HelveticaBold);
  const generated=generatedDate||new Date().toLocaleDateString('en-CA',{timeZone:'Australia/Melbourne'});
  doc.setTitle('Equipment Service History - '+String(machine.name||'Equipment'));
  doc.setAuthor('South West Earthworks Pty Ltd');
  let logo;
  if(logoBytes){try{logo=await doc.embedJpg(logoBytes)}catch{try{logo=await doc.embedPng(logoBytes)}catch{}}}
  let page,y;
  const width=PAGE[0]-2*MARGIN;
  function newPage(){
    page=doc.addPage(PAGE);
    page.drawRectangle({x:0,y:PAGE[1]-91,width:PAGE[0],height:91,color:NAVY});
    page.drawRectangle({x:0,y:PAGE[1]-94,width:PAGE[0],height:3,color:BLUE});
    let x=MARGIN;
    if(logo){
      const ratio=Math.min(68/logo.width,54/logo.height);
      const w=logo.width*ratio,h=logo.height*ratio;
      page.drawRectangle({x:MARGIN,y:PAGE[1]-78,width:76,height:65,color:rgb(1,1,1)});
      page.drawImage(logo,{x:MARGIN+(76-w)/2,y:PAGE[1]-78+(65-h)/2,width:w,height:h});x+=88;
    }
    page.drawText('SOUTH WEST EARTHWORKS PTY LTD',{x,y:PAGE[1]-35,size:11,font:bold,color:rgb(.78,.89,1)});
    page.drawText('Equipment service history',{x,y:PAGE[1]-61,size:21,font:bold,color:rgb(1,1,1)});
    y=PAGE[1]-121;
  }
  function ensure(height){if(y-height<56)newPage()}
  function paragraph(value,{size=10.5,font=regular,color=INK,indent=0,spacing=4}={}){
    const lines=wrap(value,font,size,width-indent);
    for(const line of lines){
      ensure(size+5);
      if(line)page.drawText(line,{x:MARGIN+indent,y,size,font,color});
      y-=size+4;
    }
    y-=spacing;
  }
  function rule(){
    ensure(15);page.drawLine({start:{x:MARGIN,y},end:{x:PAGE[0]-MARGIN,y},thickness:.7,color:BORDER});y-=15;
  }
  newPage();
  paragraph(machine.name||'Equipment',{size:22,font:bold,spacing:5});
  paragraph([machine.category,'Equipment ID '+machine.id,'Generated '+date(generated)].filter(Boolean).join('  |  '),{size:10,color:MUTED,spacing:12});
  paragraph('NEXT SERVICE DUE',{size:10,font:bold,color:BLUE,spacing:4});
  const next=[meterText(machine.next_hours,machine.next_kms),machine.next_date?date(machine.next_date):''].filter(Boolean).join('  |  ');
  paragraph(next||'Not recorded',{font:bold,size:12,spacing:12});
  paragraph('SERVICE RECORDS ('+services.length+')',{size:11,font:bold,color:BLUE,spacing:8});
  if(!services.length)paragraph('No service records have been entered for this equipment.');
  for(const service of services){
    ensure(85);
    rule();
    paragraph(service.service_type||'Service',{size:14,font:bold,spacing:3});
    const when=service.service_date||service.created_at;
    paragraph((when?'Serviced on '+date(when):'Service date not recorded')+(service.historical?'  |  Retrospective entry':''),{size:10,color:MUTED,spacing:4});
    const actual=meterText(service.hours_entered===0?null:service.hours,service.kms);
    paragraph('Serviced at: '+(actual||'Meter reading not recorded'),{size:11,font:bold,spacing:3});
    if(service.performed_by)paragraph('Serviced by / workshop: '+service.performed_by);
    if(service.recorder)paragraph('Recorded by: '+service.recorder,{size:10,color:MUTED});
    if(service.historical&&service.created_at)paragraph('Entered into register: '+date(service.created_at),{size:10,color:MUTED});
    if(service.service_checklist?.length){
      paragraph('Work recorded as completed:',{font:bold,spacing:2});
      for(const item of service.service_checklist)paragraph('- '+item,{indent:11,spacing:1});
    }
    if(service.notes)paragraph('Service notes: '+service.notes,{spacing:3});
    if(service.has_document)paragraph('Supporting service document held on file.',{size:10,color:MUTED});
    const scheduled=[meterText(service.next_hours,service.next_kms),service.next_date?date(service.next_date):''].filter(Boolean).join(' | ');
    if(scheduled)paragraph('Next service set after entry: '+scheduled,{size:10,color:MUTED});
    y-=6;
  }
  rule();
  paragraph('This report lists recorded servicing entries. Supporting documents, if held, are separate. It is not a certification of the equipment’s current condition.',{size:9,color:MUTED,spacing:4});
  const pages=doc.getPages();
  pages.forEach((p,i)=>{
    const left='South West Earthworks Pty Ltd';
    const right='Page '+(i+1)+' of '+pages.length;
    p.drawLine({start:{x:MARGIN,y:43},end:{x:PAGE[0]-MARGIN,y:43},thickness:.7,color:BORDER});
    p.drawText(left,{x:MARGIN,y:28,size:9,font:regular,color:MUTED});
    p.drawText(right,{x:PAGE[0]-MARGIN-regular.widthOfTextAtSize(right,9),y:28,size:9,font:regular,color:MUTED});
  });
  return doc.save();
}
