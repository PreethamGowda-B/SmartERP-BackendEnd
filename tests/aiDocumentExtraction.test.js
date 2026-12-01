'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const JSZip = require('jszip');
const { extractDocumentText, prepareDocumentAsync } = require('../services/aiDocumentPipeline');

test('extractDocumentText extracts text from valid DOCX archive', async () => {
  const zip = new JSZip();
  zip.file('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>CNC Spindle SOP</w:t></w:r></w:p><w:p><w:r><w:t>Check oil &amp; coolant.</w:t></w:r></w:p></w:body></w:document>');
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });

  const prepared = await prepareDocumentAsync({
    buffer,
    fileName: 'sop.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    companyId: 'company-a',
    uploadedBy: 'user-a',
  });
  assert.match(prepared.text, /CNC Spindle SOP/);
  assert.match(prepared.text, /Check oil & coolant\./);
  assert.ok(prepared.chunks.length >= 1);
});

test('extractDocumentText extracts uncompressed and FlateDecode PDF text streams', async () => {
  const streamText = zlib.deflateSync(Buffer.from('BT (Maintenance Interval 500 Hours) Tj ET', 'latin1'));
  const pdfBuffer = Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode >>\nstream\n', 'latin1'),
    streamText,
    Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1'),
  ]);

  const text = await extractDocumentText({ buffer: pdfBuffer, fileName: 'manual.pdf', mimeType: 'application/pdf' });
  assert.match(text, /Maintenance Interval 500 Hours/);
});

test('extractDocumentText rejects malformed PDF, empty PDF, and oversized DOCX archives', async () => {
  await assert.rejects(
    extractDocumentText({ buffer: Buffer.from('not-a-pdf'), fileName: 'bad.pdf', mimeType: 'application/pdf' }),
    { code: 'AI_DOCUMENT_INVALID_FILE' }
  );

  await assert.rejects(
    extractDocumentText({ buffer: Buffer.from('%PDF-1.4\n%%EOF'), fileName: 'scanned.pdf', mimeType: 'application/pdf' }),
    { code: 'AI_DOCUMENT_EMPTY_TEXT' }
  );

  const zip = new JSZip();
  for (let i = 0; i < 505; i += 1) {
    zip.file(`extra/${i}.txt`, 'x');
  }
  zip.file('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>hi</w:t></w:r></w:p></w:body></w:document>');
  const bombBuffer = await zip.generateAsync({ type: 'nodebuffer' });
  await assert.rejects(
    extractDocumentText({ buffer: bombBuffer, fileName: 'bomb.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }),
    { code: 'AI_DOCUMENT_TOO_LARGE' }
  );
});
