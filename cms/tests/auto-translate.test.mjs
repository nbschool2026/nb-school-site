import assert from 'node:assert/strict';
import { createRequire, Module } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const sourcePath = resolve('src/auto-translate.ts');
const compiled = ts.transpileModule(readFileSync(sourcePath, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
function loadModule() {
  const moduleUnderTest = new Module(sourcePath);
  moduleUnderTest.filename = sourcePath;
  moduleUnderTest.paths = Module._nodeModulePaths(resolve('src'));
  moduleUnderTest._compile(compiled, sourcePath);
  return moduleUnderTest.exports;
}
const { translateText, registerAutoTranslation } = loadModule();

test('MyMemory requests stay within 500 UTF-8 bytes and keep paragraph breaks', async () => {
  const previousFetch = global.fetch;
  const requests = [];
  global.fetch = async (url) => {
    const parsed = new URL(url);
    const segment = parsed.searchParams.get('q');
    requests.push(segment);
    return { ok: true, json: async () => ({ responseStatus: 200, responseData: { translatedText: segment } }) };
  };
  try {
    const input = `${'Український текст '.repeat(45)}\n\nДругий абзац`;
    assert.equal(await translateText(input), input);
    assert.ok(requests.length > 2);
    assert.ok(requests.every((part) => Buffer.byteLength(part, 'utf8') <= 500));
    assert.ok(requests.every((part) => !part.includes('\n')));
  } finally {
    global.fetch = previousFetch;
  }
});

test('publishing Ukrainian content creates English locale and respects manual edits', async () => {
  const previousFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ responseStatus: 200, responseData: { translatedText: 'English' } }) });
  const settings = new Map();
  const calls = [];
  let english = null;
  let middleware;
  const source = { documentId: 'abc123456789', locale: 'uk', title: 'Українська подія', summary: 'Опис', content: 'Текст' };
  const strapi = {
    documents: Object.assign(() => ({
      findOne: async ({ locale }) => locale === 'uk' ? source : english,
      update: async (args) => { calls.push(args); english = { ...english, ...args.data }; return english; },
    }), { use: (handler) => { middleware = handler; } }),
    store: () => ({ get: async ({ key }) => settings.get(key), set: async ({ key, value }) => settings.set(key, value) }),
    log: { error: (message) => { throw new Error(message); } },
  };
  registerAutoTranslation(strapi);
  const publish = () => middleware({ uid: 'api::event.event', action: 'publish', params: { documentId: source.documentId, locale: 'uk' } }, async () => source);
  try {
    await publish();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].locale, 'en');
    assert.equal(calls[0].status, 'published');
    assert.match(calls[0].data.slug, /-abc12345$/);
    await publish();
    assert.equal(calls.length, 2);
    english.title = 'Editor correction';
    await publish();
    assert.equal(calls.length, 2);
    await middleware({ uid: 'api::event.event', action: 'publish', params: { documentId: source.documentId, locale: 'en' } }, async () => source);
    assert.equal(calls.length, 2);
  } finally {
    global.fetch = previousFetch;
  }
});

test('staff and schedule records translate only when published', async () => {
  const previousFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ responseStatus: 200, responseData: { translatedText: 'English' } }) });
  let middleware;
  let source;
  const updates = [];
  const strapi = {
    documents: Object.assign(() => ({
      findOne: async ({ locale }) => locale === 'uk' ? source : null,
      update: async (args) => { updates.push(args); return args.data; },
    }), { use: (handler) => { middleware = handler; } }),
    store: () => ({ get: async () => null, set: async () => {} }),
    log: { error: (message) => { throw new Error(message); } },
  };
  registerAutoTranslation(strapi);
  try {
    for (const [uid, data, expectedField] of [
      ['api::staff-member.staff-member', { name: 'Ім’я', position: 'Учитель', bio: 'Опис' }, 'name'],
      ['api::schedule-lesson.schedule-lesson', { className: '5 Клас', subject: 'Математика', teacher: 'Ім’я' }, 'subject'],
    ]) {
      source = { documentId: 'abc123456789', locale: 'uk', ...data };
      const countBeforeDraft = updates.length;
      await middleware({ uid, action: 'create', params: { locale: 'uk' } }, async () => source);
      assert.equal(updates.length, countBeforeDraft);
      await middleware({ uid, action: 'create', params: { locale: 'uk', status: 'published' } }, async () => source);
      assert.equal(updates.at(-1).data[expectedField], 'English');
      assert.equal(updates.at(-1).status, 'published');
    }
    assert.equal(updates.length, 2);
  } finally {
    global.fetch = previousFetch;
  }
});

test('an incomplete English write is retried on the next Ukrainian publication', async () => {
  const previousFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ responseStatus: 200, responseData: { translatedText: 'English' } }) });
  const settings = new Map();
  const errors = [];
  let middleware;
  let english = null;
  let attempts = 0;
  const source = { documentId: 'retry123', className: '5 Клас', subject: 'Математика', teacher: 'Ім’я' };
  const strapi = {
    documents: Object.assign(() => ({
      findOne: async ({ locale }) => locale === 'uk' ? source : english,
      update: async ({ data }) => {
        attempts += 1;
        english = data;
        if (attempts === 1) throw new Error('temporary write failure');
        return data;
      },
    }), { use: (handler) => { middleware = handler; } }),
    store: () => ({ get: async ({ key }) => settings.get(key), set: async ({ key, value }) => settings.set(key, value) }),
    log: { error: (message) => errors.push(message) },
  };
  registerAutoTranslation(strapi);
  const publish = () => middleware({ uid: 'api::schedule-lesson.schedule-lesson', action: 'publish', params: { documentId: source.documentId, locale: 'uk' } }, async () => source);
  try {
    await publish();
    await publish();
    assert.equal(attempts, 2);
    assert.equal(errors.length, 1);
  } finally {
    global.fetch = previousFetch;
  }
});

test('completed text segments survive a quota failure and a new process', async () => {
  const previousFetch = global.fetch;
  const calls = [];
  const source = {
    documentId: 'resume123', title: 'Назва для продовження',
    summary: 'Опис для продовження', content: null,
  };
  global.fetch = async (url) => {
    calls.push(new URL(url).searchParams.get('q'));
    if (calls.length === 2) return { ok: true, json: async () => ({ responseStatus: 429, responseDetails: 'quota exceeded' }) };
    return { ok: true, json: async () => ({ responseStatus: 200, responseData: { translatedText: 'English' } }) };
  };
  const settings = new Map();
  let english = null;
  const strapi = {
    documents: () => ({
      findOne: async ({ locale }) => locale === 'uk' ? source : english,
      update: async ({ data }) => { english = data; return data; },
    }),
    store: () => ({ get: async ({ key }) => settings.get(key), set: async ({ key, value }) => settings.set(key, value) }),
  };
  try {
    await assert.rejects(loadModule().syncEnglishTranslation(strapi, 'api::event.event', source.documentId), /quota exceeded/);
    assert.equal(calls.length, 2);
    assert.equal(Object.keys(settings.values().next().value.segments).length, 1);
    assert.equal(await loadModule().syncEnglishTranslation(strapi, 'api::event.event', source.documentId), 'translated');
    assert.deepEqual(calls, [source.title, source.summary, source.summary]);
    assert.equal(english.title, 'English');
  } finally {
    global.fetch = previousFetch;
  }
});

test('MyMemory quota warning inside HTTP 200 is not published as translation', async () => {
  const previousFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      responseStatus: 200,
      quotaFinished: true,
      responseData: { translatedText: 'MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY' },
    }),
  });
  try {
    await assert.rejects(loadModule().translateText('Новий текст про вичерпаний ліміт'), /quota is exhausted/);
  } finally {
    global.fetch = previousFetch;
  }
});
