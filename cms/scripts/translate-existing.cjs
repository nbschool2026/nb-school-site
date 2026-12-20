const fs = require('node:fs');
const path = require('node:path');

const types = [
  ['api::event.event', 'Події', 'events'],
  ['api::staff-member.staff-member', 'Вчителі', 'staff_members'],
  ['api::schedule-lesson.schedule-lesson', 'Уроки', 'schedule_lessons'],
];

function options(args) {
  if (args.includes('--help')) return { help: true };
  const apply = args.includes('--apply');
  const all = args.includes('--all');
  const limitArg = args.find((arg) => arg.startsWith('--limit='));
  const unknown = args.find((arg) => !['--apply', '--all'].includes(arg) && !arg.startsWith('--limit='));
  if (unknown || (all && limitArg)) throw new Error(`Invalid option: ${unknown || '--all with --limit'}`);
  const limit = limitArg ? Number(limitArg.slice('--limit='.length)) : 10;
  if (!all && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error('--limit must be a positive integer');
  return { apply, limit: all ? Infinity : limit };
}

async function backupDatabase() {
  if ((process.env.DATABASE_CLIENT || 'sqlite') !== 'sqlite') {
    throw new Error('This script currently supports SQLite only');
  }
  const source = path.resolve(process.env.DATABASE_FILENAME || '.tmp/data.db');
  if (!fs.existsSync(source)) throw new Error(`Database not found: ${source}`);
  const directory = path.resolve('.tmp/backups');
  fs.mkdirSync(directory, { recursive: true });
  const destination = path.join(directory, `before-translation-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
  const Database = require('better-sqlite3');
  const database = new Database(source, { readonly: true, fileMustExist: true });
  try { await database.backup(destination); } finally { database.close(); }
  console.log(`Резервна копія бази: ${destination}`);
}

function previewDatabase() {
  const Database = require('better-sqlite3');
  const filename = path.resolve(process.env.DATABASE_FILENAME || '.tmp/data.db');
  const database = new Database(filename, { readonly: true, fileMustExist: true });
  let missing = 0;
  let existing = 0;
  try {
    for (const [, label, table] of types) {
      const counts = database.prepare(`
        SELECT COUNT(*) AS total,
          SUM(CASE WHEN EXISTS (
            SELECT 1 FROM ${table} AS en WHERE en.document_id = uk.document_id AND en.locale = 'en'
          ) THEN 1 ELSE 0 END) AS existing
        FROM ${table} AS uk WHERE uk.locale = 'uk' AND uk.published_at IS NOT NULL
      `).get();
      const translated = counts.existing || 0;
      console.log(`${label}: ${counts.total} українських; ${translated} мають англійську версію; ${counts.total - translated} без перекладу`);
      existing += translated;
      missing += counts.total - translated;
    }
  } finally {
    database.close();
  }
  console.log(`Режим перегляду: ${missing} без англійської версії, ${existing} уже мають її. Дані не змінено.`);
}

async function main() {
  const { help, apply, limit } = options(process.argv.slice(2));
  if (help) {
    console.log('Запуск із папки cms: node scripts/translate-existing.cjs [--apply] [--limit=N | --all]');
    console.log('Без --apply показує кількість записів і нічого не перекладає. Типово обробляє до 10 нових перекладів за запуск.');
    return;
  }
  if (fs.existsSync('.env')) process.loadEnvFile(path.resolve('.env'));
  if (!apply) return previewDatabase();
  await backupDatabase();

  const { compileStrapi, createStrapi } = require('@strapi/strapi');
  const app = createStrapi(await compileStrapi());
  let attempted = 0;
  let translated = 0;
  let existing = 0;
  try {
    await app.load();
    const { syncEnglishTranslation } = require('../dist/src/auto-translate.js');
    for (const [uid, label] of types) {
      const records = await app.db.query(uid).findMany({
        select: ['documentId'],
        where: { locale: 'uk', publishedAt: { $notNull: true } },
        orderBy: { id: 'asc' },
      });
      console.log(`${label}: ${records.length} опублікованих українських записів`);
      for (const record of records) {
        const documentId = record.documentId;
        const english = await app.documents(uid).findOne({ documentId, locale: 'en' });
        const saved = await app.store({ type: 'core', name: 'school_site' }).get({
          key: `auto_translation_${uid}_${documentId}`,
        });
        if (english && !saved?.pending && !saved?.sourceHash) {
          existing += 1;
          continue;
        }
        if (attempted >= limit) break;
        attempted += 1;
        try {
          const outcome = await syncEnglishTranslation(app, uid, documentId);
          if (outcome === 'translated') translated += 1;
          console.log(`${label} ${documentId}: ${outcome}`);
        } catch (error) {
          console.error(`Зупинено на ${label} ${documentId}: ${error}`);
          process.exitCode = 1;
          break;
        }
      }
      if (process.exitCode || attempted >= limit) break;
    }
    console.log(`Готово: перекладено ${translated}; уже мали англійську версію ${existing}; спроб ${attempted}.`);
    if (attempted >= limit) console.log('Досягнуто ліміту запуску. Повторіть команду для наступної порції.');
  } finally {
    await app.destroy();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
