const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { readPackage, sha256, findExisting, readCleanupPackage, cleanupData } = require('./public-document-import-utils.cjs');

const uid = 'api::public-document.public-document';

async function main() {
  const input = process.argv[2];
  if (!input) throw new Error('Usage (from cms/): node scripts/import-public-documents.cjs /path/to/manifest.json [--apply]');
  const manifest = await readPackage(path.resolve(input));
  const clean = await readCleanupPackage(path.resolve(__dirname, '../../imports/public-documents-clean/manifest.json'));
  const cleanById = new Map(clean.documents.map((item) => [item.sourceId, item]));
  manifest.documents = manifest.documents.map((item) => {
    const replacement = cleanById.get(item.sourceId);
    return replacement?.file ? { ...item, file: replacement.file, absoluteFile: replacement.absoluteFile, mime: replacement.mime, bytes: replacement.bytes, sha256: replacement.sha256 } : item;
  });
  console.log(`Verified ${manifest.documents.length} documents and all file checksums.`);
  if (!process.argv.includes('--apply')) { console.log('Dry run: no CMS data changed. Add --apply to import.'); return; }

  // Load production configuration only after validating the complete package.
  process.loadEnvFile(path.resolve('.env'));
  if ((process.env.DATABASE_CLIENT || 'sqlite') !== 'sqlite') throw new Error('This importer requires a SQLite backup; unsupported database client.');
  if (manifest.documents.some((item) => item.mime !== 'application/pdf')) execFileSync(process.env.LIBREOFFICE_PATH || 'soffice', ['--version'], { timeout: 15000, stdio: 'ignore', windowsHide: true });
  const databaseFile = path.resolve(process.env.DATABASE_FILENAME || '.tmp/data.db');
  await fs.access(databaseFile);
  const backupDirectory = path.resolve('.tmp', `public-documents-before-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  await fs.mkdir(backupDirectory, { recursive: true });
  const Database = require('better-sqlite3');
  const database = new Database(databaseFile, { readonly: true, fileMustExist: true });
  try { await database.backup(path.join(backupDirectory, 'data.db')); } finally { database.close(); }
  console.log(`Current database backed up: ${backupDirectory}`);

  const { compileStrapi, createStrapi } = require('@strapi/strapi');
  const app = createStrapi(await compileStrapi());
  const journal = { backupDirectory, created: [], skipped: [], failed: null };
  try {
    await app.load();
    const existing = await app.db.query(uid).findMany({ where: { locale: 'uk' }, populate: ['file'] });
    await fs.writeFile(path.join(backupDirectory, 'public-documents.json'), JSON.stringify(existing, null, 2));
    const hashes = new Map();
    for (const record of existing) {
      const file = record.file;
      if (file?.url?.startsWith('/uploads/') && !hashes.has(file.id)) {
        const filePath = path.join(process.cwd(), 'public', 'uploads', path.basename(decodeURIComponent(file.url)));
        hashes.set(file.id, await sha256(filePath));
      }
    }
    const uploadService = app.plugin('upload').service('upload');
    for (const item of manifest.documents) {
      const match = findExisting(existing, item, hashes);
      if (match) {
        // Only resume publishing records owned by this import; existing content
        // matched by file checksum keeps its title, category and publication state.
        if (match.slug === item.slug) await app.documents(uid).publish({ documentId: match.documentId, locale: 'uk' });
        journal.skipped.push({ sourceId: item.sourceId, documentId: match.documentId });
        console.log(`Already present: ${item.title}`);
      } else {
        journal.failed = { sourceId: item.sourceId, title: item.title };
        const [file] = await uploadService.upload({
          data: { fileInfo: { name: item.originalName, alternativeText: item.title } },
          files: { filepath: item.absoluteFile, originalFilename: item.originalName, mimetype: item.mime, size: item.bytes },
        });
        const data = { title: item.title, slug: item.slug, category: item.category, description: item.description, url: item.url, type: 'pdf', icon: 'description', file: file.id, order: item.order };
        Object.assign(data, cleanupData(data));
        const record = await app.documents(uid).create({ locale: 'uk', data });
        await app.documents(uid).publish({ documentId: record.documentId, locale: 'uk' });
        existing.push({ ...data, documentId: record.documentId, file });
        hashes.set(file.id, item.sha256);
        journal.created.push({ sourceId: item.sourceId, documentId: record.documentId });
        console.log(`Published: ${item.title}`);
      }
      journal.failed = null;
      await fs.writeFile(path.join(backupDirectory, 'import-result.json'), JSON.stringify(journal, null, 2));
    }
    const published = await app.db.query(uid).findMany({ where: { locale: 'uk', publishedAt: { $notNull: true } }, populate: ['file'] });
    const publishedHashes = new Map();
    for (const record of published) if (record.file && hashes.has(record.file.id)) publishedHashes.set(record.file.id, hashes.get(record.file.id));
    for (const item of manifest.documents) if (!findExisting(published, item, publishedHashes)) throw new Error(`Post-import verification failed: ${item.title}`);
    console.log(`Complete: ${journal.created.length} created, ${journal.skipped.length} already present. All ${manifest.documents.length} documents verified published.`);
  } catch (error) {
    journal.error = error.message;
    await fs.writeFile(path.join(backupDirectory, 'import-result.json'), JSON.stringify(journal, null, 2));
    throw error;
  } finally { await app.destroy(); }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
