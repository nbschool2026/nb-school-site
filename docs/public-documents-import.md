# Перенесення документів зі старого Google Sites

## Прибирання службових приміток після імпорту

Після отримання оновленого коду виконайте з `cms/`:

```bash
node scripts/clean-public-documents.cjs
sudo systemctl stop nb-school-cms
node scripts/clean-public-documents.cjs --apply
sudo systemctl start nb-school-cms
```

Скрипт перевіряє 11 PDF із `imports/public-documents-clean/`, створює резервну копію бази й оновлює наявні документи. Прибираються службові згадки про походження в описах CMS і PDF, дати перенесення й посилання на Google Sites. Великий архів не потрібно завантажувати повторно. Свіжі імпорти автоматично використовують оновлені PDF. Докладні умови перевірки та дії при помилці: `imports/public-documents-clean/README.md`.

## Отримання пакета з Git

Пакет також збережено в `imports/public-documents-2026-12-13/` чотирма частинами по 64 МіБ або менше разом із `import-code.patch`. Після push комітів достатньо виконати на сервері:

```bash
cd /opt/nb-school-site
git pull --ff-only origin main
node scripts/assemble-public-documents.cjs /tmp/public-documents-import-2026-12-13.tar.gz
```

Збирач перевіряє контрольні суми всіх частин і готового архіву. Після цього перейдіть до розділу «На сервері», починаючи з розпакування `tar`. Завантаження архіву через `scp` і застосування патча в такому разі не потрібні. Нижче також наведено альтернативний спосіб передачі окремим архівом.

Пакет `public-documents-import-2026-12-13` містить 40 документів: 29 оригіналів PDF/Word/PowerPoint/Excel, 10 PDF-копій текстових відомостей та PDF-пам’ятку з оригінального зображення. Два Word-документи «Положення», один річний звіт і зображення дошки оголошень залишилися недоступними; точні посилання та причини є в `manifest.json` у полі `unavailable`.

Пакет додає документи до української колекції «Публічна інформація». Існуючі записи не видаляються й не перезаписуються. Дублікати визначаються за SHA-256 вмісту файла, а повторно імпортовані записи — за сталим ідентифікатором джерела. Перед початком імпортер перевіряє весь пакет та створює узгоджену резервну копію SQLite у `cms/.tmp/public-documents-before-*/data.db`. Звіт і список попередніх документів зберігаються поруч із копією.

## Підготовка

Потрібні Node.js 22, встановлені залежності CMS та LibreOffice (`soffice --version`). PDF-копії Office-документів створюються штатним механізмом CMS; ця версія підтримує також PPT/PPTX і XLS/XLSX. Два звіти займають приблизно по 90 МіБ, тому перетворення може тривати кілька хвилин.

Для альтернативного способу спочатку відправте коміт із кодом у GitHub і передайте окремий архів на сервер:

```powershell
cd "C:\Users\nbschool\Documents\Codex\2026-11-06\new-chat-2\work\nb-school-site"
& "C:\Program Files\Git\cmd\git.exe" push origin main

scp "C:\Users\nbschool\Documents\Codex\2026-11-06\new-chat-2\outputs\public-documents-import-2026-12-13.tar.gz" ubuntu@nb-school.duckdns.org:/tmp/
```

За потреби додайте до `scp` свій звичний параметр `-i` із шляхом до SSH-ключа.

## На сервері

Виконуйте по черзі; у разі помилки зупиніться й перегляньте її текст.

```bash
cd /opt/nb-school-site
git pull --ff-only origin main
tar -xzf /tmp/public-documents-import-2026-12-13.tar.gz -C /tmp

cd cms
npm run build
soffice --version

# Тільки перевірка файлів; базу не змінює.
node scripts/import-public-documents.cjs /tmp/public-documents-import-2026-12-13/manifest.json
```

Після успішної перевірки запустіть імпорт. На цей час CMS буде недоступна:

```bash
sudo systemctl stop nb-school-cms
node scripts/import-public-documents.cjs /tmp/public-documents-import-2026-12-13/manifest.json --apply
sudo systemctl start nb-school-cms
```

Якщо імпорт завершився помилкою, також запустіть `sudo systemctl start nb-school-cms`. Скопіюйте текст помилки та шлях до `import-result.json`. Уже створені документи залишаться збереженими; повторний запуск продовжить імпорт без дублікатів.

Після успішного імпорту перебудуйте frontend:

```bash
cd /opt/nb-school-site/frontend
npm run build
sudo systemctl reload caddy
```

Перевірте `/public-info`: пошук, фільтри категорій, завантаження оригіналу та PDF-перегляд. Перезавантажте сторінку через Ctrl+F5. На момент підготовки пакета три файли точно збігалися з наявними за SHA-256; за незмінної бази очікується 37 нових записів. Реальні підсумки та перевірка публікації всіх 40 матеріалів виводяться імпортером.

## Межі перевірки

Локально перевірено контрольні суми всіх файлів, повторне виявлення дублікатів, захист шляхів, тестовий запуск без запису до CMS, production-збірку frontend та вигляд PDF-копій текстових сторінок. Виконання імпорту і LibreOffice-конвертацію на робочому сервері потрібно перевірити під час наведених команд.
