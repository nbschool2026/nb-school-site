const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { safeFile, readPackage, findExisting, cleanupData, readCleanupPackage, sourceSlug } = require('../cms/scripts/public-document-import-utils.cjs');

test('package validation rejects tampering before any CMS is loaded', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'document-import-test-'));
  try {
    const data = Buffer.from('%PDF-1.4 test fixture');
    await fs.writeFile(path.join(root, 'original.pdf'), data);
    const item = { sourceId: 'known-source', title: 'Document', category: 'Category', url: 'https://example.com/doc', file: 'original.pdf', bytes: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') };
    const file = path.join(root, 'manifest.json');
    await fs.writeFile(file, JSON.stringify({ version: 1, documents: [item] }));
    const result = await readPackage(file);
    assert.equal(result.documents[0].mime, 'application/pdf');
    await fs.appendFile(path.join(root, 'original.pdf'), 'tampered');
    await assert.rejects(readPackage(file), /checksum mismatch/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('package paths cannot escape the supplied package directory', () => {
  const root = path.resolve('package');
  for (const value of ['../secret.pdf', 'files/../../secret.pdf', 'C:\\secret.pdf', '/secret.pdf']) assert.throws(() => safeFile(root, value), /path|escapes/);
  assert.equal(safeFile(root, 'files/document.pdf'), path.join(root, 'files', 'document.pdf'));
});

test('existing documents match by content even when file names and titles differ', () => {
  const existing = [{ documentId: 'existing-license', title: 'Original title', file: { id: 40 } }];
  const item = { url: 'https://example.com/source', slug: 'import-slug', sha256: 'same-content' };
  assert.equal(findExisting(existing, item, new Map([[40, 'same-content']])).documentId, 'existing-license');
  assert.equal(findExisting(existing, { ...item, sha256: 'different-content' }, new Map([[40, 'same-content']])), undefined);
});

test('repeated imports identify already imported records by their stable source slug', () => {
  const item = { url: 'https://example.com/source', slug: 'bilousnew-stable', sha256: 'content' };
  const existing = [{ documentId: 'imported', slug: item.slug }];
  assert.equal(findExisting(existing, item, new Map()).documentId, 'imported');
});

test('cleanup removes legacy descriptions and links while preserving custom descriptions and useful links', () => {
  assert.deepEqual(cleanupData({ description: 'Архівна копія текстових відомостей старого сайту станом на 13.12.2026.', url: 'https://sites.google.com/view/bilousnew/публічна-інформація' }), { description: 'Документ Новобілоуського ліцею.', url: null });
  assert.deepEqual(cleanupData({ description: 'Документ зі старого сайту Новобілоуського ліцею.', url: 'https://drive.google.com/file/d/file/view' }), { description: 'Документ Новобілоуського ліцею.' });
  assert.deepEqual(cleanupData({ description: 'Правила прийому учнів.', url: 'https://nb-school.duckdns.org/public-info' }), {});
  assert.deepEqual(cleanupData({ url: 'https://sites.google.com/view/bilousnew-other' }), {});
});

test('cleared source URLs never make unrelated documents match each other', () => {
  assert.equal(findExisting([{ documentId: 'unrelated', url: null }], { url: null, slug: 'imported', sha256: 'hash' }, new Map()), undefined);
});

test('all replacement PDFs pass validation and retain the original stable identities', async () => {
  const manifest = await readCleanupPackage(path.resolve(__dirname, '../imports/public-documents-clean/manifest.json'));
  assert.equal(manifest.documents.length, 40);
  assert.equal(manifest.documents.filter((item) => item.file).length, 11);
  for (const item of manifest.documents) assert.equal(item.slug, sourceSlug(item.sourceId));
});
