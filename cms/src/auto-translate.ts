import { createHash } from 'node:crypto';

const fieldsByType: Record<string, string[]> = {
  'api::event.event': ['title', 'summary', 'content'],
  'api::staff-member.staff-member': ['name', 'position', 'bio'],
  'api::schedule-lesson.schedule-lesson': ['className', 'subject', 'teacher'],
};

const maxSegmentBytes = 450;
const translationCache = new Map<string, Promise<string>>();

function splitText(text: string): string[] {
  const pieces = text.split(/(\r?\n+)/);
  const segments: string[] = [];
  for (const piece of pieces) {
    if (!piece || /^\r?\n+$/.test(piece)) {
      segments.push(piece);
      continue;
    }
    let rest = piece;
    while (Buffer.byteLength(rest, 'utf8') > maxSegmentBytes) {
      let bytes = 0;
      let index = 0;
      let lastSpace = 0;
      for (const character of rest) {
        const size = Buffer.byteLength(character, 'utf8');
        if (bytes + size > maxSegmentBytes) break;
        bytes += size;
        index += character.length;
        if (/\s/.test(character)) lastSpace = index;
      }
      const boundary = lastSpace || index;
      segments.push(rest.slice(0, boundary));
      rest = rest.slice(boundary);
    }
    if (rest) segments.push(rest);
  }
  return segments;
}

function decodeEntities(text: string): string {
  return text.replace(/&(#(?:x[0-9a-f]+|\d+)|amp|lt|gt|quot|apos|#39);/gi, (entity, code) => {
    const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" };
    if (named[code.toLowerCase()]) return named[code.toLowerCase()];
    if (code.startsWith('#')) {
      const number = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return number > 0 && number <= 0x10ffff ? String.fromCodePoint(number) : entity;
    }
    return entity;
  });
}

async function translateSegment(segment: string): Promise<string> {
  const provider = (process.env.TRANSLATION_PROVIDER || 'mymemory').toLowerCase();
  if (provider === 'libretranslate') {
    const base = process.env.LIBRETRANSLATE_URL;
    if (!base) throw new Error('LIBRETRANSLATE_URL is required');
    const response = await fetch(`${base.replace(/\/$/, '')}/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: segment, source: 'uk', target: 'en', format: 'text', api_key: process.env.LIBRETRANSLATE_API_KEY || undefined }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`LibreTranslate returned HTTP ${response.status}`);
    const result = await response.json() as { translatedText?: string };
    if (!result.translatedText) throw new Error('LibreTranslate returned an empty translation');
    return result.translatedText;
  }
  if (provider !== 'mymemory') throw new Error(`Unknown translation provider: ${provider}`);
  const url = new URL('https://api.mymemory.translated.net/get');
  url.searchParams.set('q', segment);
  url.searchParams.set('langpair', 'uk|en');
  if (process.env.MYMEMORY_EMAIL) url.searchParams.set('de', process.env.MYMEMORY_EMAIL);
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`MyMemory returned HTTP ${response.status}`);
  const result = await response.json() as {
    responseStatus?: number | string;
    responseDetails?: string;
    quotaFinished?: boolean;
    responseData?: { translatedText?: string };
  };
  const translatedText = result.responseData?.translatedText || '';
  if (result.quotaFinished || /^MYMEMORY WARNING:/i.test(translatedText.trim())) {
    throw new Error('MyMemory daily translation quota is exhausted');
  }
  if (Number(result.responseStatus) !== 200 || !translatedText) {
    throw new Error(`MyMemory translation failed: ${result.responseDetails || result.responseStatus || 'empty response'}`);
  }
  return decodeEntities(translatedText);
}

function cachedTranslation(segment: string): Promise<string> {
  const key = `${process.env.TRANSLATION_PROVIDER || 'mymemory'}\0${segment}`;
  const cached = translationCache.get(key);
  if (cached) return cached;
  const pending = translateSegment(segment).catch((error) => {
    translationCache.delete(key);
    throw error;
  });
  if (translationCache.size >= 1000) translationCache.delete(translationCache.keys().next().value);
  translationCache.set(key, pending);
  return pending;
}

export async function translateText(text: string, translate: (segment: string) => Promise<string> = cachedTranslation): Promise<string> {
  if (!text.trim()) return text;
  const translated: string[] = [];
  for (const segment of splitText(text)) {
    if (!segment.trim()) {
      translated.push(segment);
      continue;
    }
    const leading = segment.match(/^\s*/)?.[0] || '';
    const trailing = segment.match(/\s*$/)?.[0] || '';
    const content = segment.slice(leading.length, segment.length - trailing.length);
    translated.push(`${leading}${await translate(content)}${trailing}`);
  }
  return translated.join('');
}

function englishSlug(title: string, documentId: string): string {
  const base = title.normalize('NFKD').toLowerCase().replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 70).replace(/-$/g, '');
  return `${base || 'event'}-${documentId.slice(0, 8)}`;
}

function fieldHash(data: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

export async function syncEnglishTranslation(strapi: any, uid: string, documentId: string): Promise<'translated' | 'manual' | 'missing'> {
  const fields = fieldsByType[uid];
  if (!fields) throw new Error(`Unsupported content type: ${uid}`);
  const documents = strapi.documents(uid);
  const source = await documents.findOne({ documentId, locale: 'uk', status: 'published' });
  if (!source) return 'missing';
  const existing = await documents.findOne({ documentId, locale: 'en' });
  const key = `auto_translation_${uid}_${documentId}`;
  const state = strapi.store({ type: 'core', name: 'school_site' });
  const saved = await state.get({ key }) as string | {
    hash?: string;
    pending?: boolean;
    pendingHash?: string;
    sourceHash?: string;
    segments?: Record<string, string>;
  } | null;
  const previousHash = typeof saved === 'string' ? saved : saved?.hash;
  const savedData = typeof saved === 'object' ? saved : null;
  const pending = savedData?.pending;
  const currentFields = Object.fromEntries(fields.map((field) => [field, existing?.[field] ?? null]));
  if (uid === 'api::event.event') currentFields.slug = existing?.slug ?? null;
  // Preserve pre-existing translations and later manual edits.
  if (existing) {
    const currentHash = fieldHash(currentFields);
    if (!pending && (!previousHash || previousHash !== currentHash)) return 'manual';
    if (pending && savedData?.pendingHash && currentHash !== previousHash && currentHash !== savedData.pendingHash) return 'manual';
  }

  const sourceFields = Object.fromEntries(fields.map((field) => [field, source[field] ?? null]));
  const sourceHash = fieldHash({
    provider: process.env.TRANSLATION_PROVIDER || 'mymemory',
    url: process.env.LIBRETRANSLATE_URL || null,
    fields: sourceFields,
  });
  const segments: Record<string, string> = savedData?.sourceHash === sourceHash ? { ...savedData.segments } : {};
  // Record the unfinished job even if the first API call reaches the daily limit.
  await state.set({ key, value: { hash: previousHash, sourceHash, segments } });
  const translateAndSave = async (segment: string) => {
    const segmentHash = fieldHash({ segment });
    if (Object.prototype.hasOwnProperty.call(segments, segmentHash)) return segments[segmentHash];
    const translated = await cachedTranslation(segment);
    segments[segmentHash] = translated;
    await state.set({ key, value: { hash: previousHash, sourceHash, segments } });
    return translated;
  };

  const data: Record<string, string | null> = {};
  for (const field of fields) {
    const value = source[field];
    data[field] = typeof value === 'string' ? await translateText(value, translateAndSave) : null;
  }
  if (uid === 'api::event.event') data.slug = englishSlug(data.title || source.title, documentId);
  // A failed write may leave an English draft. Keep it marked for a later retry.
  await state.set({ key, value: { hash: previousHash, pending: true, pendingHash: fieldHash(data), sourceHash, segments } });
  await documents.update({ documentId, locale: 'en', data, status: 'published' });
  await state.set({ key, value: { hash: fieldHash(data) } });
  return 'translated';
}

export function registerAutoTranslation(strapi: any) {
  strapi.documents.use(async (context: any, next: () => Promise<any>) => {
    const result = await next();
    if (!fieldsByType[context.uid] || !['publish', 'create', 'update'].includes(context.action)) return result;
    if (context.action !== 'publish' && context.params?.status !== 'published') return result;
    const locale = context.params?.locale || 'uk';
    if (locale !== 'uk' && !(Array.isArray(locale) && locale.includes('uk'))) return result;
    const documentId = context.params?.documentId || result?.documentId;
    if (!documentId) return result;

    try {
      await syncEnglishTranslation(strapi, context.uid, documentId);
    } catch (error) {
      // The Ukrainian publication has already succeeded; keep it available and retry on the next publish.
      strapi.log.error(`Automatic English translation failed for ${context.uid}/${documentId}: ${error}`);
    }
    return result;
  });
}
