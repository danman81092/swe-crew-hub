import { PDFDocument, StandardFonts } from 'pdf-lib';

export async function prestartPdf(project, check) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  let page, y;
  function reserve(height) {
    if (page && y - height >= 45) return;
    page = pdf.addPage([595, 842]);
    y = 790;
  }
  function line(text, size = 11, face = font) {
    const safe = Array.from(String(text), char =>
      /[\x20-\x7e\xa0-\xff]/.test(char) ? char : '?').join('');
    const parts = safe.split(/\s+/).flatMap(word => word.match(/.{1,35}/g) || ['']);
    let row = '';
    for (const part of parts) {
      const next = row ? row + ' ' + part : part;
      if (row && face.widthOfTextAtSize(next, size) > 500) {
        reserve(size + 6);
        page.drawText(row, {x: 46, y, size, font: face});
        y -= size + 6;
        row = part;
      } else row = next;
    }
    reserve(size + 6);
    page.drawText(row, {x: 46, y, size, font: face});
    y -= size + 6;
  }
  const date = new Date(check.created_at.replace(' ', 'T') + 'Z');
  line('South West Earthworks', 17, bold);
  line('Daily plant pre-start', 14, bold);
  line('Project: ' + project);
  line('Equipment: ' + (check.equipment || 'Archived equipment'));
  line('Employee: ' + check.employee);
  line('Recorded: ' + date.toLocaleString('en-AU', {timeZone:'Australia/Melbourne'}));
  line('Hour meter: ' + check.hours + ' hrs');
  if (check.kms != null) line('Odometer: ' + check.kms + ' km');
  line('Checklist', 13, bold);
  for (const {item,result} of JSON.parse(check.checks)) line(item + ': ' + result);
  if (check.notes) {
    line('Notes', 13, bold);
    for (const note of check.notes.split(/\r?\n/)) line(note);
  }
  for (const [label, data, type, height] of [
    ['Equipment photo', check.photo, 'jpeg', 280],
    ['Employee signature', check.signature, 'png', 110]
  ]) {
    if (!data) continue;
    let image;
    try {
      const bytes = Buffer.from(data.split(',')[1], 'base64');
      image = await (type === 'png' ? pdf.embedPng(bytes) : pdf.embedJpg(bytes));
    } catch {
      line(label + ' unavailable');
      continue;
    }
    const scale = Math.min(1, 500 / image.width, height / image.height);
    reserve(image.height * scale + 30);
    line(label, 13, bold);
    page.drawImage(image, {x: 46, y: y - image.height * scale, width: image.width * scale, height: image.height * scale});
    y -= image.height * scale + 18;
  }
  return pdf.save();
}
