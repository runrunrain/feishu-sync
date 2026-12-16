// Real two-page PDF with distinct page sizes and a valid cross-reference table.
export function presentationPreviewPdf() {
  const pages = ['First page', 'Second page'].map((text) => {
    const stream = `BT /F1 20 Tf 20 80 Td (${text}) Tj ET`;
    return `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    ...[320, 240].map((width, i) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} 180] /Resources << /Font << /F1 5 0 R >> >> /Contents ${6 + i} 0 R >>`),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ...pages,
  ];
  let pdf = '%PDF-1.4\n';
  const xref = objects.map((object, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  return Buffer.from(pdf + `xref\n0 8\n0000000000 65535 f \n${xref.join('')}trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`);
}
