const fs = require('node:fs/promises');
const path = require('node:path');
const { readCleanupPackage, cleanupData, sha256 } = require('./public-document-import-utils.cjs');
const uid = 'api::public-document.public-document';

function localMedia(file) {
  if (!file?.url?.startsWith('/uploads/')) throw new Error('A document uses non-local media; cannot verify it safely.');
  return path.join(process.cwd(), 'public/uploads', path.basename(decodeURIComponent(file.url)));
}

async function main() {
  const manifest = await readCleanupPackage(path.resolve(__dirname, '../../imports/public-documents-clean/manifest.json'));
  console.log(`Verified ${manifest.documents.filter((item) => item.file).length} replacement PDFs and ${manifest.documents.length} document identities.`);
  if (!process.argv.includes('--apply')) { console.log('Dry run: no CMS data changed. Add --apply to update existing documents.'); return; }
  process.loadEnvFile(path.resolve('.env'));
  if ((process.env.DATABASE_CLIENT || 'sqlite') !== 'sqlite') throw new Error('SQLite is required for the safety backup.');
  const backupDirectory = path.resolve('.tmp', `public-documents-clean-before-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  await fs.mkdir(backupDirectory, { recursive: true });
  const Database = require('better-sqlite3');
  const db = new Database(path.resolve(process.env.DATABASE_FILENAME || '.tmp/data.db'), { readonly: true, fileMustExist: true });
  try { await db.backup(path.join(backupDirectory, 'data.db')); } finally { db.close(); }
  console.log(`Current database backed up: ${backupDirectory}`);
  const { compileStrapi, createStrapi } = require('@strapi/strapi');
  const app = createStrapi(await compileStrapi());
  const journal = { updated: [], unchanged: [], missing: [], failed: null };
  try {
    await app.load();
    const records = await app.db.query(uid).findMany({ where: { locale: 'uk' }, populate: ['file', 'previewPdf'] });
    await fs.writeFile(path.join(backupDirectory, 'public-documents.json'), JSON.stringify(records, null, 2));
    const hashes = new Map();
    for (const record of records) if (record.file && !hashes.has(record.file.id)) hashes.set(record.file.id, await sha256(localMedia(record.file)));
    const plan = [];
    for (const item of manifest.documents) {
      const matches = records.filter((record) => record.slug === item.slug || record.url === item.url || hashes.get(record.file?.id) === item.originalSha256 || (item.sha256 && hashes.get(record.file?.id) === item.sha256));
      const ids = [...new Set(matches.map((record) => record.documentId))];
      if (!ids.length) { journal.missing.push(item.sourceId); continue; }
      if (ids.length > 1) throw new Error(`Multiple documents match ${item.title}; review before updating.`);
      const versions = records.filter((record) => record.documentId === ids[0]);
      const record = versions.find((version) => version.publishedAt) || versions[0];
      const draft = versions.find((version) => !version.publishedAt);
      if (record.publishedAt && draft) {
        for (const key of ['title', 'slug', 'category', 'description', 'url', 'order', 'type', 'icon', 'file', 'previewPdf']) {
          const value = (entry) => ['file', 'previewPdf'].includes(key) ? entry[key]?.id ?? null : entry[key] ?? null;
          if (value(record) !== value(draft)) throw new Error(`Unpublished edits exist in ${record.title}; publish or discard them before cleanup.`);
        }
      }
      const currentHash = hashes.get(record.file?.id);
      if (item.file && currentHash !== item.originalSha256 && currentHash !== item.sha256) throw new Error(`The PDF for ${record.title} was changed manually; review before replacing it.`);
      plan.push({ item, record, replace: item.file && currentHash !== item.sha256 });
    }
    for (const { item, record, replace } of plan) {
      journal.failed = item.sourceId;
      const data = cleanupData(record);
      if (replace) {
        const [file] = await app.plugin('upload').service('upload').upload({ data: { fileInfo: { name: item.originalName, alternativeText: record.title } }, files: { filepath: item.absoluteFile, originalFilename: item.originalName, mimetype: 'application/pdf', size: item.bytes } });
        data.file = file.id;
      }
      if (Object.keys(data).length) {
        await app.documents(uid).update({ documentId: record.documentId, locale: 'uk', data });
        if (record.publishedAt) await app.documents(uid).publish({ documentId: record.documentId, locale: 'uk' });
        const after = await app.db.query(uid).findOne({ where: { documentId: record.documentId, locale: 'uk', publishedAt: record.publishedAt ? { $notNull: true } : { $null: true } }, populate: ['file'] });
        if (!after || Object.keys(cleanupData(after)).length || (item.file && await sha256(localMedia(after.file)) !== item.sha256)) throw new Error(`Verification failed for ${record.title}`);
        journal.updated.push(record.documentId);
        console.log(`Updated: ${record.title}`);
      } else journal.unchanged.push(record.documentId);
      journal.failed = null;
      await fs.writeFile(path.join(backupDirectory, 'cleanup-result.json'), JSON.stringify(journal, null, 2));
    }
    console.log(`Complete: ${journal.updated.length} updated, ${journal.unchanged.length} already clean, ${journal.missing.length} not imported. No new document records created.`);
  } catch (error) {
    journal.error = error.message;
    await fs.writeFile(path.join(backupDirectory, 'cleanup-result.json'), JSON.stringify(journal, null, 2));
    throw error;
  } finally { await app.destroy(); }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
