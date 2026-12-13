const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const mimeTypes = {
  '.pdf': 'application/pdf', '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

function safeFile(root, relative) {
  if (typeof relative !== 'string' || !relative || relative.includes('\\') || path.isAbsolute(relative)) throw new Error('Invalid package file path');
  const absolute = path.resolve(root, relative);
  if (!absolute.startsWith(path.resolve(root) + path.sep)) throw new Error('Package file escapes its directory');
  return absolute;
}

async function sha256(file) {
  return crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
}

async function readPackage(manifestPath) {
  const root = path.dirname(path.resolve(manifestPath));
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  if (manifest.version !== 1 || !Array.isArray(manifest.documents) || !manifest.documents.length) throw new Error('Invalid or empty manifest');
  const ids = new Set();
  for (const item of manifest.documents) {
    if (!item.sourceId || ids.has(item.sourceId) || !item.title?.trim() || !item.category?.trim() || !/^https:\/\//.test(item.url || '') || !/^[a-f0-9]{64}$/.test(item.sha256 || '')) throw new Error(`Invalid manifest item: ${item.sourceId}`);
    ids.add(item.sourceId);
    item.absoluteFile = safeFile(root, item.file);
    item.mime = mimeTypes[path.extname(item.file).toLowerCase()];
    if (!item.mime) throw new Error(`Unsupported file: ${item.file}`);
    const realRoot = await fs.realpath(root); const realFile = await fs.realpath(item.absoluteFile);
    if (!realFile.startsWith(realRoot + path.sep)) throw new Error('Package symlink escapes its directory');
    const stat = await fs.stat(item.absoluteFile);
    if (stat.size !== item.bytes || await sha256(item.absoluteFile) !== item.sha256) throw new Error(`File size/checksum mismatch: ${item.file}`);
    item.slug = `bilousnew-${crypto.createHash('sha256').update(item.sourceId).digest('hex').slice(0, 24)}`;
  }
  return manifest;
}

function findExisting(items, item, hashes) {
  return items.find((existing) => existing.url === item.url || existing.slug === item.slug || hashes.get(existing.file?.id) === item.sha256);
}

module.exports = { safeFile, sha256, readPackage, findExisting };
