# Документи старого сайту в Git

Архів розділено на чотири звичайні Git-файли, кожен менше 100 МіБ. Git LFS не потрібен. `archive.json` містить розміри та SHA-256 частин і цілого архіву. `import-code.patch` — копія початкового коміту з імпортером для перенесення в інший клон; після `git pull` у цьому репозиторії застосовувати патч не потрібно.

Усі наступні команди виконуються **на сервері** після того, як нові коміти відправлено в GitHub:

```bash
cd /opt/nb-school-site
git pull --ff-only origin main

node scripts/assemble-public-documents.cjs /tmp/public-documents-import-2026-12-13.tar.gz
tar -xzf /tmp/public-documents-import-2026-12-13.tar.gz -C /tmp

cd cms
npm run build
soffice --version
node scripts/import-public-documents.cjs /tmp/public-documents-import-2026-12-13/manifest.json
```

Після повідомлення `Verified 40 documents` виконайте імпорт:

```bash
sudo systemctl stop nb-school-cms
node scripts/import-public-documents.cjs /tmp/public-documents-import-2026-12-13/manifest.json --apply
sudo systemctl start nb-school-cms

cd ../frontend
npm run build
sudo systemctl reload caddy
```

У разі помилки імпорту також виконайте `sudo systemctl start nb-school-cms`, збережіть текст помилки та не продовжуйте решту команд. Імпортер створює резервну копію бази та не видаляє наявні записи. Подробиці й перелік недоступних джерел: `docs/public-documents-import.md` та `manifest.json` усередині архіву.
