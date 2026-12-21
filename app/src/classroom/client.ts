import { getTimeline } from '../audio/engine';
import { referencedSounds, validateProjectAudio } from '../storage/projectFile';
import type { AudioAsset, PodcastProject } from '../types';

export type Manager = { room: string; token: string; name: string };
export type Access = Manager & { id: string; teacher: boolean };
export type Shared = Access & {
  code: string; revision: number; saved: PodcastProject;
  saving?: Promise<void>; pending?: { project: PodcastProject; key: string };
};
export type Summary = Pick<PodcastProject, 'title' | 'author' | 'participants'> & {
  id: string; modified: number; code: string; unread: number;
  stages: {title: string; duration: number}[];
};
export type Message = { id: number; role: 'team' | 'teacher'; body: string; stage?: string; label?: string; sent: number };
export type Updates = { unread: number; messages: Message[]; revision: number };
type Manifest = Omit<PodcastProject, 'assets'> & { assets: Omit<AudioAsset, 'blob'>[] };

export const errorText = (err: unknown) => err instanceof Error ? err.message : 'Le service de classe est indisponible.';
export const credentials = ({ room, token, id }: Access) => ({ room, token, id });
export const normalizeRoom = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
export const validRoom = (value: string) => /^[A-Z0-9]{2,12}$/.test(value);
export const invite = (room: string, manager?: string) => location.href.split('#')[0] + '#classe=' + room + (manager ? '&gestion=' + manager : '');
export function readLink(value: string) {
  const parts = new URLSearchParams(value.split('#').at(-1));
  return { room: normalizeRoom(parts.get('classe') ?? ''), token: parts.get('gestion') ?? '' };
}

const classroomApi = (import.meta.env.VITE_CLASSROOM_API || '').replace(/\/$/, '');
const supabaseApi = classroomApi.includes('/functions/v1/podcast-classe') ? classroomApi : '';

async function cloudCall<T>(operation: string, input: object, audio?: Blob): Promise<T> {
  const body = audio ? new Blob([JSON.stringify(input), '\n', audio], { type: 'application/octet-stream' }) : JSON.stringify(input);
  const response = await fetch(supabaseApi + '/' + operation, {
    method: 'POST', credentials: 'omit',
    headers: { 'Content-Type': audio ? 'application/octet-stream' : 'application/json' },
    body, signal: AbortSignal.timeout(audio ? 180000 : 30000),
  }).catch(() => { throw new Error('Classe inaccessible. Vérifie ta connexion.'); });
  const result = await response.json().catch(() => { throw new Error('Le service de classe est temporairement indisponible.'); });
  if (!response.ok) throw new Error(result.error || 'Impossible de terminer cette opération.');
  return result;
}

type CloudSave = { saveId: string; sizes: number[]; room: string; revision: number; token?: string; id?: string };
type CloudReceipt = { id: string; token: string; code: string; name: string; revision?: number; complete?: boolean; uploads?: { index: number }[] };
async function cloudWrite(operation: string, input: CloudSave, audio: Blob[]): Promise<CloudReceipt> {
  const prepared = await cloudCall<CloudReceipt>('prepare', { ...input, operation });
  if (prepared.complete) return prepared;
  const auth = { room: input.room, id: prepared.id, token: prepared.token, saveId: input.saveId };
  const sounds = new Map<number, Blob>();
  let next = 0;
  input.sizes.forEach((size, index) => { if (size > 0) sounds.set(index, audio[next++]); });
  // Transfer only the new audio, one file at a time. A retry reuses uploaded files.
  for (const { index } of prepared.uploads ?? []) {
    const file = sounds.get(index);
    if (!file) throw new Error('Un fichier audio de cette sauvegarde est manquant.');
    await cloudCall('upload', { ...auth, index }, file);
  }
  return await cloudCall<CloudReceipt>('commit', auth);
}

async function cloudRequest<T>(operation: string, input: object, audio: Blob[]): Promise<T> {
  if (operation === 'save' || operation === 'create-project') return await cloudWrite(operation, input as CloudSave, audio) as T;
  if (operation === 'audio') {
    const { url } = await cloudCall<{url: string}>('audio', input);
    const response = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(180000) });
    if (!response.ok) throw new Error('Ce son est momentanément inaccessible. Rouvre le projet.');
    return await response.blob() as T;
  }
  return cloudCall<T>(operation, input);
}

export async function request<T = void>(route: string, input: object, audio: Blob[] = []): Promise<T> {
  if (supabaseApi) return cloudRequest<T>(route, input, audio);
  const unavailable = !classroomApi && location.hostname.endsWith('.github.io')
    ? 'Le service de classe n’est pas encore relié à cette version en ligne.'
    : 'Classe inaccessible. Vérifie ta connexion et le serveur de classe.';
  const body = new Blob([JSON.stringify(input), '\n', ...audio], { type: 'application/octet-stream' });
  const response = await fetch(classroomApi + '/api/classe/' + route, {
    method: 'POST', credentials: 'omit', body, signal: AbortSignal.timeout(audio.length ? 180000 : 30000),
  }).catch(() => { throw new Error(unavailable); });
  if (route === 'audio' && response.ok && response.headers.get('Content-Type') === 'application/octet-stream') return await response.blob() as T;
  const data = await response.json().catch(() => { throw new Error(unavailable); });
  if (!response.ok) throw new Error(data.error || unavailable);
  return data;
}

function pack(project: PodcastProject, saved?: PodcastProject) {
  const ids = referencedSounds(project);
  // Never send rejected recordings or orphaned imports to the class.
  const assets = project.assets.filter(a => ids.has(a.id));
  validateProjectAudio({ ...project, assets });
  const retained = saved && referencedSounds(saved);
  const previous = new Map(saved?.assets.filter(a => retained?.has(a.id)).map(a => [a.id, a.blob]));
  const audio: Blob[] = [];
  const sizes = assets.map(a => {
    if (previous.get(a.id) === a.blob) return 0;
    audio.push(a.blob);
    return a.blob.size;
  });
  const document = { ...project, assets: assets.map(({ blob: _blob, ...metadata }) => metadata) };
  const timeline = getTimeline(project);
  const stages = project.sections.map(section => {
    const entries = timeline.filter(e => e.block.sectionId === section.id);
    const duration = entries.reduce((total, e) => total + e.duration, 0);
    if (duration > 0) return duration;
    return entries.some(({block: b}) => b.script?.trim() || b.jingle?.musicAssetId || b.jingle?.scripts || b.jingle?.takes) ? 0 : -1;
  });
  return { input: { document, sizes, stages }, audio };
}

export async function createShared(project: PodcastProject, room: string, manager?: string): Promise<Shared> {
  const { input, audio } = pack(project);
  const result = await request<Manager & { id: string; code: string; revision: number }>('create-project',
    { ...input, room, token: manager, revision: 0, saveId: crypto.randomUUID() }, audio);
  return { ...result, room, teacher: Boolean(manager), saved: project };
}

export async function loadShared(access: Access): Promise<Shared> {
  const auth = credentials(access);
  const { revision, document, code, name } = await request<{revision: number; document: Manifest; code: string; name: string}>('open', auth);
  const assets: AudioAsset[] = [];
  for (let i = 0; i < document.assets.length; i += 4) {
    assets.push(...await Promise.all(document.assets.slice(i, i + 4).map(async asset => {
      const file = await request<Blob>('audio', { ...auth, assetId: asset.id, revision });
      return { ...asset, blob: file.slice(0, file.size, asset.mimeType) };
    })));
  }
  const saved = { ...document, assets };
  validateProjectAudio(saved);
  return { ...auth, teacher: access.teacher, name, revision, code, saved };
}

// Each open session has one writer. An older response never acknowledges a newer edit.
export async function saveShared(session: Shared, project: PodcastProject): Promise<void> {
  while (session.saving) await session.saving;
  if (session.saved === project) return;
  if (session.pending?.project !== project) session.pending = { project, key: crypto.randomUUID() };
  const { input, audio } = pack(project, session.saved);
  const write = request<{revision: number}>('save', {
    ...credentials(session), ...input, revision: session.revision, saveId: session.pending.key,
  }, audio).then(result => {
    session.revision = result.revision;
    session.saved = project;
    session.pending = undefined;
  });
  session.saving = write;
  try { await write; } finally { session.saving = undefined; }
}
