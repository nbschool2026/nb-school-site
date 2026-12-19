const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const packageDirectory = path.resolve(__dirname, '../imports/public-documents-2026-12-13');

async function fileHash(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function main() {
  const manifest = JSON.parse(await fsp.readFile(path.join(packageDirectory, 'archive.json'), 'utf8'));
  const target = path.resolve(process.argv[2] || manifest.archiveName);
  try {
    const stat = await fsp.stat(target);
    if (stat.size === manifest.bytes && await fileHash(target) === manifest.sha256) {
      console.log(`Archive already complete and verified: ${target}`); return;
    }
    throw new Error(`Destination already exists with different content: ${target}`);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.partial-${process.pid}`;
  const fullHash = crypto.createHash('sha256');
  let total = 0;
  async function* chunks() {
    for (const part of manifest.parts) {
      if (!/^archive\.part\d{3}$/.test(part.name)) throw new Error('Invalid part name');
      const hash = crypto.createHash('sha256');
      let bytes = 0;
      for await (const chunk of fs.createReadStream(path.join(packageDirectory, part.name))) {
        hash.update(chunk); fullHash.update(chunk); bytes += chunk.length; total += chunk.length;
        yield chunk;
      }
      if (bytes !== part.bytes || hash.digest('hex') !== part.sha256) throw new Error(`Corrupt or incomplete part: ${part.name}`);
      console.log(`Verified: ${part.name}`);
    }
  }
  try {
    await pipeline(Readable.from(chunks()), fs.createWriteStream(temporary, { flags: 'wx' }));
    if (total !== manifest.bytes || fullHash.digest('hex') !== manifest.sha256) throw new Error('Archive checksum mismatch');
    await fsp.rename(temporary, target);
  } catch (error) {
    await fsp.unlink(temporary).catch(() => {});
    throw error;
  }
  console.log(`Archive assembled and verified: ${target}`);
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
