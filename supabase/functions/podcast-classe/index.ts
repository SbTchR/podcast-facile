import { createClient } from 'npm:@supabase/supabase-js@2.119.2';
import { check, validate } from './validation.mjs';

const url = Deno.env.get('SUPABASE_URL')!;
const secret = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}').default;
const admin = createClient(url, secret, { auth: { persistSession: false, autoRefreshToken: false } });
const bucket = admin.storage.from('podcast-facile-audio');
const MB = 1024 * 1024;
const operations = new Set(['create-class', 'join', 'dashboard', 'prepare', 'commit', 'open', 'audio',
  'upload', 'updates', 'read', 'send', 'rotate', 'delete-project', 'delete-class']);
const allowedOrigin = (origin: string | null) => !origin || origin === 'https://sbtchr.github.io' || /^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?$/.test(origin);
const uuid = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

async function rpc(op: string, a: Record<string, unknown>, caller: string) {
  const { data, error } = await admin.rpc('podcast_facile_rpc', { op, a, caller });
  if (error) {
    // Do not disclose project documents, database internals or credentials in logs.
    console.error('podcast-facile RPC error', op, error.code);
    throw Object.assign(new Error('Le service de classe est temporairement indisponible.'), { status: 503 });
  }
  if (data?.error) throw Object.assign(new Error(data.error), { status: data.status });
  return data;
}

// Reads a strictly bounded binary request. Audio is sent separately from the manifest.
async function readBody(req: Request, max: number) {
  check(Number(req.headers.get('content-length') || 0) <= max, 413, 'Fichier trop volumineux.');
  const reader = req.body?.getReader();
  check(reader, 400);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader!.read();
      if (done) break;
      length += value.byteLength;
      check(length <= max, 413, 'Fichier trop volumineux.');
      chunks.push(value);
    }
  } finally {
    if (length > max) await reader!.cancel().catch(() => {});
    reader!.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

function validateRequest(op: string, input: Record<string, any>) {
  check(input && typeof input === 'object' && !Array.isArray(input));
  check(typeof input.room === 'string' && /^[A-Za-z0-9]{2,12}$/.test(input.room.trim()));
  if (input.token !== undefined && input.token !== null) check(typeof input.token === 'string' && input.token.length <= 100);
  if (!['create-class', 'join', 'dashboard', 'delete-class'].includes(op)
    && !(op === 'prepare' && input.operation === 'create-project')) check(uuid(input.id));
  if (['prepare','commit','upload'].includes(op)) check(uuid(input.saveId));
  if (op === 'prepare') {
    check(['save','create-project'].includes(input.operation));
    check(Number.isSafeInteger(input.revision) && input.revision >= 0);
    validate(input.document, input.stages);
    check(Array.isArray(input.sizes) && input.sizes.length === input.document.assets.length &&
      input.sizes.every((n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 50 * MB));
  }
  if (op === 'audio') check(Number.isSafeInteger(input.revision) && typeof input.assetId === 'string' && input.assetId.length <= 200);
  if (op === 'updates' || op === 'read') check(Number.isSafeInteger(input[op === 'read' ? 'through' : 'after'] ?? 0));
  if (op === 'upload') check(Number.isSafeInteger(input.index) && input.index >= 0 && input.index < 2000);
}

async function cleanup(caller: string) {
  try {
    const { paths } = await rpc('gc', {}, caller);
    if (!paths.length) return;
    const { error } = await bucket.remove(paths);
    if (!error) await rpc('gc-ack', { paths }, caller);
  } catch {
    console.warn('podcast-facile storage cleanup will retry on the next operation');
  }
}

Deno.serve(async req => {
  const origin = req.headers.get('origin');
  const headers = new Headers({
    'Cache-Control': 'no-store', 'Content-Type': 'application/json',
    'X-Content-Type-Options': 'nosniff', 'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type',
  });
  if (origin && allowedOrigin(origin)) headers.set('Access-Control-Allow-Origin', origin);
  const respond = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers });
  try {
    check(allowedOrigin(origin), 403, 'Origine non autorisée.');
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    check(req.method === 'POST', 405);
    const op = new URL(req.url).pathname.split('/').filter(Boolean).at(-1) ?? '';
    check(operations.has(op), 404);
    // A class-level guess limit in the database also applies regardless of the caller address.
    const caller = (req.headers.get('cf-connecting-ip') || req.headers.get('x-forwarded-for')?.split(',')[0] || 'unknown').trim().slice(0, 80);
    const decoder = new TextDecoder();
    const bytes = await readBody(req, op === 'upload' ? 50 * MB + 4096 : op === 'prepare' ? 4 * MB : 16384);
    const split = op === 'upload' ? bytes.indexOf(10) : -1;
    if (op === 'upload') check(split > 0 && split < 4096);
    const input = JSON.parse(decoder.decode(op === 'upload' ? bytes.subarray(0, split) : bytes));
    validateRequest(op, input);

    if (op === 'upload') {
      const audio = bytes.subarray(split + 1);
      check(audio.length > 0 && audio.length <= 50 * MB);
      const authorized = await rpc('authorize-upload', { ...input, size: audio.length }, caller);
      if (!authorized.present) {
        // No upsert: a committed recording cannot be overwritten, including by a retry.
        const file = new Blob([audio], { type: 'application/octet-stream' });
        const { error } = await bucket.upload(authorized.path, file, { contentType: file.type, upsert: false, cacheControl: '0' });
        if (error) {
          const retry = await rpc('authorize-upload', { ...input, size: audio.length }, caller);
          check(retry.present, 503, 'Le son n’a pas pu être enregistré. Réessaie.');
        }
      }
      return respond({});
    }

    if (op === 'prepare' || op === 'delete-class' || op === 'delete-project') await cleanup(caller);
    const data = await rpc(op, input, caller);
    if (op === 'audio') {
      const { data: signed, error } = await bucket.createSignedUrl(data.path, 120);
      check(!error && signed?.signedUrl, 503, 'Ce son est momentanément inaccessible.');
      return respond({ url: signed!.signedUrl });
    }
    if (op === 'commit' || op === 'delete-project' || op === 'delete-class' || op === 'dashboard') {
      // Cleanup is scoped to our bucket and database's own garbage queue.
      EdgeRuntime.waitUntil(cleanup(caller));
    }
    return respond(data);
  } catch (reason) {
    const error = reason as Error & { status?: number };
    return respond({ error: error.status ? error.message : 'Données incomplètes ou incorrectes.' }, error.status ?? 400);
  }
});
