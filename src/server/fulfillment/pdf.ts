import path from 'node:path';
import PDFDocument from 'pdfkit';

export interface LicenseText {
  number: string;
  title: string;
  buyer: string;
  product: string;
  kind: string;
  orderId: string;
  paidAt: Date;
  terms: string;
}

export async function renderLicense(data: LicenseText) {
  const doc = new PDFDocument({
    size: 'A4', margin: 56, font: path.resolve('resources/fonts/NotoSans-Regular.ttf'),
    info: { Title: data.title, Author: 'Beatstore', CreationDate: data.paidAt },
  });
  doc.fillColor('#aa3b20').fontSize(12).text('BEATSTORE');
  doc.moveDown().fillColor('#16171a').fontSize(24).text(data.title);
  doc.moveDown(.7).fontSize(11).text(`Номер лицензии ${data.number}`);
  doc.text(`Номер заказа ${data.orderId}`);
  doc.moveDown(1.5).text(`Покупатель: ${data.buyer}`);
  doc.text(`Товар: ${data.product}`);
  doc.text(`Вариант: ${data.kind}`);
  doc.text(`Дата покупки: ${new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', dateStyle: 'long' }).format(data.paidAt)}`);
  doc.moveDown(1.5).fontSize(14).text('Условия использования');
  doc.moveDown(.6).fontSize(11).text(data.terms, { lineGap: 4 });
  doc.moveDown(2).fillColor('#505058').fontSize(9).text('Документ учебного стенда Beatstore.');
  doc.end();
  const chunks: Uint8Array[] = [];
  for await (const chunk of doc) chunks.push(chunk);
  return Buffer.concat(chunks);
}
