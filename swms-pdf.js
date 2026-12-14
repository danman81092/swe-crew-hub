import { PDFDocument, PDFTextField, StandardFonts } from 'pdf-lib';

const fields = {
  Project: (_, job) => job,
  'Principal Contractor': details => details.contractor,
  Site: details => details.site,
  'Site Manager': details => details.supervisor,
  'Date and Version': (details, _, version) => `${details.date || ''} / v${version}`,
  'Emergency and Assembly Point': details => details.emergency,
  'New Hazard 1 - Hazard Change': details => details.hazards,
  'New Hazard 1 - Additional Controls': details => details.controls
};

function textField(form, name) {
  const field = form.getFieldMaybe(name);
  return field instanceof PDFTextField ? field : undefined;
}

export async function completedSwmsPdf(source, job, version, details, signatures, supervisor) {
  const pdf = await PDFDocument.load(source);
  const form = pdf.getForm();
  if (!Object.keys(fields).every(name => textField(form, name)) ||
      ![1,2,3,4,5,6,7,8].every(n => ['Name Role','Signature','Date'].every(label => textField(form, `Worker ${n} - ${label}`)))) {
    return appendSignOff(pdf, job, version, details, signatures, supervisor);
  }
  for (const [name, value] of Object.entries(fields)) {
    textField(form, name).setText(value(details, job, version) || '');
  }
  const signedAt = value => new Intl.DateTimeFormat('en-AU',{
    timeZone:'Australia/Melbourne',dateStyle:'short',timeStyle:'short'
  }).format(new Date(value.replace(' ','T')+'Z'));
  if (supervisor) {
    const signatureField = textField(form, 'Supervisor Name and Signature');
    const dateField = textField(form, 'Supervisor Date and Time');
    if (!signatureField || !dateField) return appendSignOff(pdf, job, version, details, signatures, supervisor);
    const png = await pdf.embedPng(Buffer.from(supervisor.signature.split(',')[1], 'base64'));
    signatureField.setImage(png);
    dateField.setText(signedAt(supervisor.signed_at));
  }
  for (const [index, worker] of signatures.entries()) {
    const png = await pdf.embedPng(Buffer.from(worker.signature.split(',')[1], 'base64'));
    if (index < 8) {
      const prefix = `Worker ${index+1} - `;
      textField(form, prefix+'Name Role').setText(worker.name+' / '+worker.role);
      textField(form, prefix+'Date').setText(signedAt(worker.signed_at));
      textField(form, prefix+'Signature').setImage(png);
    } else {
      const page = pdf.addPage();
      page.drawText('SWMS worker sign-off continuation', {x:40,y:790,size:18});
      page.drawText(`Version ${version} | ${worker.name} / ${worker.role}`,{x:40,y:755,size:12});
      page.drawText(signedAt(worker.signed_at),{x:40,y:730,size:12});
      const size=png.scaleToFit(240,90);
      page.drawImage(png,{x:40,y:620,...size});
    }
  }
  form.flatten();
  return pdf.save();
}

async function appendSignOff(pdf, job, version, details, signatures, supervisor) {
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const supported = new Set(font.getCharacterSet());
  const safeText = value => [...value].map(character =>
    character === '\n' || supported.has(character.codePointAt(0)) ? character : '?'
  ).join('');
  let page, y;
  function nextPage() {
    page = pdf.addPage([595, 842]);
    page.drawText(`SWMS sign-off | Version ${version}`, {x:40,y:800,size:18,font});
    y = 770;
  }
  function write(value) {
    for (const paragraph of safeText(value).split('\n')) {
      let line = '';
      for (const character of paragraph) {
        if (font.widthOfTextAtSize(line + character, 11) > 515) {
          drawLine(line);
          line = '';
        }
        line += character;
      }
      drawLine(line);
    }
    y -= 5;
  }
  function drawLine(line) {
    if (y < 42) nextPage();
    page.drawText(line.trim(), {x:40,y,size:11,font});
    y -= 15;
  }
  nextPage();
  for (const [label, value] of Object.entries(fields)) {
    const text = value(details, job, version);
    if (text) write(label + ': ' + text);
  }
  const signers = supervisor ? [...signatures,{...supervisor,role:'Site supervisor'}] : signatures;
  for (const signer of signers) {
    if (y < 175) nextPage();
    write(signer.name + ' / ' + signer.role);
    write(new Intl.DateTimeFormat('en-AU',{
      timeZone:'Australia/Melbourne',dateStyle:'short',timeStyle:'short'
    }).format(new Date(signer.signed_at.replace(' ','T')+'Z')));
    const png = await pdf.embedPng(Buffer.from(signer.signature.split(',')[1], 'base64'));
    const size = png.scaleToFit(240,75);
    page.drawImage(png,{x:40,y:y-size.height,...size});
    y -= size.height + 20;
  }
  return pdf.save();
}
