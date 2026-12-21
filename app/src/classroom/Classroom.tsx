import { useEffect, useRef, useState } from 'react';
import { formatTime } from '../audio/engine';
import type { PodcastProject } from '../types';
import { deserializeProject } from '../storage/projectFile';
import { listProjects, loadProject } from '../storage/db';
import { TeamFields } from '../components/Team';
import { createShared, errorText, invite, loadShared, normalizeRoom, validRoom, readLink, request, type Manager, type Shared, type Summary } from './client';

export type Panel = 'join' | 'teacher' | 'publish';
type Props = {
  panel: Panel; manager?: Manager; room: string; project?: PodcastProject;
  create: (title: string, author: string) => PodcastProject;
  onManage: (manager?: Manager) => void; onOpen: (session: Shared) => void; onClose: () => void;
};

const shelfKey = 'podcast-facile.private-classes.v1';

function savedClasses(): Manager[] {
  try {
    const value = JSON.parse(localStorage.getItem(shelfKey) ?? '[]');
    return Array.isArray(value) ? value.filter(m => typeof m?.room === 'string' && typeof m.token === 'string' && typeof m.name === 'string') : [];
  } catch { return []; }
}

function LinkField({ label, value, secret = false }: { label: string; value: string; secret?: boolean }) {
  const [reveal, setReveal] = useState(false);
  const [copied, setCopied] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  return <div className="class-link"><label className="field"><span>{label}</span>
    <input ref={field} readOnly value={secret && !reveal ? "••••••••••••••••••••••••" : value} onFocus={event => event.target.select()} />
  </label>{secret && <button className="ghost-button" type="button" onClick={() => setReveal(!reveal)}>{reveal ? 'Masquer' : 'Afficher'}</button>}
  <button className="secondary-button" type="button" onClick={async () => {
    try { await navigator.clipboard.writeText(value); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { setReveal(true); requestAnimationFrame(() => { field.current?.focus(); field.current?.select(); }); }
  }}>{copied ? 'Copié ✓' : 'Copier'}</button></div>;
}

function Progress({ project }: { project: Summary }) {
  const mixed = project.stages.filter(s => s.duration > 0);
  const duration = mixed.reduce((n, s) => n + s.duration, 0);
  return <details className="stage-summary">
    <summary>{mixed.length}/{project.stages.length} en audio · {formatTime(duration)}
      <span aria-hidden="true">{project.stages.map((s,i) => <i key={i} className={s.duration > 0 ? 'ready' : s.duration === 0 ? 'draft' : ''} />)}</span>
    </summary>
    {project.stages.map((s,i) => <div key={i}>{s.title} <b>{s.duration > 0 ? (s.duration < 10 ? s.duration.toFixed(1).replace('.', ',') + ' s' : formatTime(s.duration)) : s.duration === 0 ? 'Brouillon' : 'À faire'}</b></div>)}
  </details>;
}

export function Classroom({ panel, manager, room: initialRoom, project, create, onManage, onOpen, onClose }: Props) {
  const [shelf, setShelf] = useState(() => panel === 'teacher' ? savedClasses() : []);
  const remember = (entry: Manager, keep: boolean) => {
    const next = savedClasses().filter(m => m.room !== entry.room);
    if (keep) next.unshift(entry);
    try {
      localStorage.setItem(shelfKey, JSON.stringify(next));
      setShelf(next);
    } catch { setError('Ce navigateur ne peut pas mémoriser la classe. Conservez le lien de gestion.'); }
  };
  const [room, setRoom] = useState(initialRoom);
  const [newRoom, setNewRoom] = useState('');
  const [localProjects, setLocalProjects] = useState<PodcastProject[]>([]);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState('');
  const [localId, setLocalId] = useState('');
  const [short, setShort] = useState('');
  const [name, setName] = useState('');
  const [link, setLink] = useState('');
  const [title, setTitle] = useState('');
  const [group, setGroup] = useState('');
  const [names, setNames] = useState(['','']);
  const [creating, setCreating] = useState(false);
  const [items, setItems] = useState<Summary[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [reload, setReload] = useState(0);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const run = async (operation: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setError('');
    try { await operation(); } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  useEffect(() => {
    if (!manager) return;
    let active = true, timer = 0;
    async function poll() {
      try {
        if (document.visibilityState === 'hidden') return;
        const result = await request<{projects: Summary[]; name: string}>('dashboard', manager!);
        if (active) { setItems(result.projects); setName(result.name); setRefreshError(''); }
      } catch (err) { if (active) setRefreshError(errorText(err)); }
      finally { if (active) timer = window.setTimeout(poll, 15000); }
    }
    void poll();
    return () => { active = false; window.clearTimeout(timer); };
  }, [manager, reload]);

  const enter = (session: Shared) => { if (mounted.current) onOpen(session); };
  const newProject = async () => {
    const draft = project ?? { ...create(title, group), participants: names, recordingMode: names.length > 1 ? 'group' as const : 'solo' as const };
    const session = await createShared(draft, manager?.room ?? room, manager?.token);
    if (!manager) return enter(session);
    setTitle(''); setGroup(''); setCreating(false); setNames(['','']); setReload(n => n + 1);
  };
  const importProjects = async (sources: { label: string; load: () => Promise<PodcastProject | undefined> }[]) => {
    if (!manager) return;
    setImportResult('');
    const imported: string[] = [];
    const failures: string[] = [];
    for (const source of sources) {
      try {
        const draft = await source.load();
        if (!draft) throw new Error('Projet introuvable.');
        const session = await createShared(draft, manager.room, manager.token);
        imported.push(draft.title + ' · ' + session.code);
      } catch (error) {
        failures.push(source.label + ' — ' + errorText(error));
      }
    }
    if (imported.length) setImportResult('Projets importés — ' + imported.join(' / '));
    if (failures.length) setError(failures.join(' / '));
    setReload(n => n + 1);
  };
  const createForm = <form className="new-class-project" onSubmit={e => { e.preventDefault(); void run(newProject); }}>
    <label className="field"><span>Titre du podcast</span><input required maxLength={150} value={title} onChange={e => setTitle(e.target.value)} /></label>
    <label className="field"><span>Élève ou groupe</span><input maxLength={100} value={group} onChange={e => setGroup(e.target.value)} /></label>
    <TeamFields names={names} change={setNames} />
    <div className="class-actions"><button type="button" className="ghost-button" onClick={() => setCreating(false)}>Annuler</button>
      <button className="primary-button" disabled={!title.trim() || (!manager && !validRoom(room))}>Créer le projet et son code</button></div>
  </form>;
  const notification = (error || refreshError) && <p role="alert" className="error-box">{error || refreshError}</p>;
  return <fieldset disabled={busy} className="class-form">
    {manager ? <>
      <div className="class-actions"><h2>{name || manager.name || 'Ma classe'}</h2>
        <button className="ghost-button" onClick={() => { setItems(undefined); setName(''); setRefreshError(''); onManage(); }}>Quitter la classe</button>
      </div>
      <div className="class-access">
        <LinkField label="Lien des élèves" value={invite(manager.room)} />
        <p>Sans le lien, les élèves saisissent <b>{manager.room}</b> puis le code de leur équipe.</p>
        <LinkField secret label="Lien privé de gestion · à garder pour vous" value={invite(manager.room, manager.token)} />
        <p>Copiez et conservez ce lien. Sans lui, vous ne pourrez pas retrouver votre classe sur un autre appareil.</p>
        {items && <label className="check-row"><input type="checkbox" checked={shelf.some(m => m.room === manager.room)}
          onChange={e => remember({ ...manager, name }, e.target.checked)} />Mémoriser le lien privé sur cet ordinateur personnel</label>}
      </div>
      {notification}
      <div className="class-actions"><h3>Projets {items ? '· ' + items.length : ''}</h3>
        <div className="class-actions">
          {!importing && <button className="secondary-button compact" onClick={() => {
            setCreating(false); setImporting(true); setImportResult(''); setLocalId('');
            void listProjects().then(setLocalProjects).catch(() => setLocalProjects([]));
          }}>Importer des projets</button>}
          {!creating && <button className="primary-button compact" onClick={() => { setImporting(false); setCreating(true); }}>＋ Créer un projet</button>}
        </div>
      </div>
      {importResult && <p role="status" className="important-note">{importResult}</p>}
      {importing && <section className="class-access">
        <h3>Importer dans la classe</h3>
        <p>Les projets importés reçoivent chacun un code. Les fichiers et projets d’origine restent disponibles.</p>
        <label className="field"><span>Fichiers Podcast Facile (.podfacile)</span>
          <input type="file" accept=".podfacile" multiple onChange={event => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = '';
            if (files.length) void run(() => importProjects(files.map(file => ({ label: file.name, load: () => deserializeProject(file) }))));
          }} />
        </label>
        {localProjects.length > 0 && <form onSubmit={event => {
          event.preventDefault();
          void run(() => importProjects([{ label: localProjects.find(item => item.id === localId)?.title ?? 'Projet', load: () => loadProject(localId) }]));
        }}>
          <label className="field"><span>Projet déjà enregistré sur cet appareil</span>
            <select value={localId} onChange={event => setLocalId(event.target.value)}>
              <option value="">Choisir un projet</option>
              {localProjects.map(item => <option key={item.id} value={item.id}>{item.title}{item.author ? ' · ' + item.author : ''}</option>)}
            </select>
          </label>
          <button className="secondary-button" disabled={!localId}>Importer ce projet</button>
        </form>}
        <button className="ghost-button" onClick={() => setImporting(false)}>Fermer</button>
      </section>}
      {creating && createForm}
      {!items && !refreshError && <p role="status">Chargement des projets…</p>}
      {!items?.length && items && !creating && <p>Préparez un projet par groupe ou invitez les élèves à créer le leur avec le lien de la classe.</p>}
      {items?.map(item => <article key={item.id} className="class-project">
        <div><strong>{item.title}</strong><p>{[item.author, item.participants?.filter(Boolean).join(', ')].filter(Boolean).join(' · ') || 'Équipe à préciser'}</p>
          <small>Modifié le {new Date(item.modified).toLocaleString('fr-CH', {dateStyle: 'short', timeStyle: 'short'})}</small>
        </div>
        <Progress project={item} />
        <div className="code-column"><b>{item.code}</b><button className="ghost-button compact" onClick={() => {
          if (confirm('Changer ce code ? Les appareils connectés devront rouvrir le projet.')) void run(async () => {
            await request('rotate', { ...manager, id: item.id }); setReload(n => n + 1);
          });
        }}>Changer le code</button></div>
        <div className="class-open"><button className="secondary-button compact" onClick={() => void run(async () => enter(await loadShared({ ...manager, id: item.id, teacher: true })))}>
          Ouvrir{item.unread > 0 && <span className="unread"> · {item.unread} ✉</span>}</button>
          <button className="danger-text" onClick={() => {
            if (confirm('Supprimer définitivement « ' + item.title + ' », ses sons et ses messages de la classe ?')) void run(async () => {
              await request('delete-project', { ...manager, id: item.id }); setReload(n => n + 1);
            });
          }}>Supprimer</button>
        </div>
      </article>)}
      <details><summary>Gestion de la classe</summary>
        <button className="danger-text" onClick={() => {
          if (prompt('Pour supprimer tous les projets, sons et messages, recopie le code de classe ' + manager.room) === manager.room)
            void run(async () => { await request('delete-class', manager); remember(manager, false); onManage(); onClose(); });
        }}>Supprimer définitivement la classe</button>
      </details>
    </> : panel === 'teacher' ? <>
      {shelf.length > 0 && <section className="private-classes"><h3>Mes classes sur cet appareil</h3>
        {shelf.map(entry => <div className="class-actions" key={entry.room}>
          <button className="secondary-button compact" onClick={() => { setName(entry.name); onManage(entry); }}>{entry.name} →</button>
          <button className="ghost-button compact" onClick={() => remember(entry, false)}>Oublier le lien</button>
        </div>)}
      </section>}
      <form onSubmit={e => { e.preventDefault(); void run(async () => {
        const result = await request<Manager>('create-class', { name, room: newRoom });
        if (mounted.current) onManage(result);
      }); }}>
        <label className="field"><span>Nouvelle classe</span><input placeholder="Ex. 10H · Histoire" required maxLength={100} value={name} onChange={e => setName(e.target.value)} /></label>
        <label className="field"><span>Code de classe</span><input className="short-code" required autoComplete="off" value={newRoom} placeholder="Ex. 10H" onChange={event => setNewRoom(normalizeRoom(event.target.value))} /></label>
        <p>Choisissez un code facile à retenir, de 2 à 12 lettres ou chiffres.</p>
        <button className="primary-button" disabled={!name.trim() || !validRoom(newRoom)}>Créer la classe</button>
      </form>
      <form onSubmit={e => { e.preventDefault(); void run(async () => {
        const auth = readLink(link.trim());
        if (!auth.token || !auth.room) throw new Error('Collez le lien privé de gestion complet.');
        const result = await request<{name: string}>('dashboard', auth);
        if (mounted.current) { setLink(''); onManage({ ...auth, name: result.name }); }
      }); }}>
        <label className="field"><span>Classe existante</span><input type="password" autoComplete="off" value={link} onChange={e => setLink(e.target.value)} placeholder="Collez le lien privé de gestion" /></label>
        <button className="secondary-button" disabled={!link.trim()}>Retrouver ma classe</button>
      </form>
      {notification}
    </> : <>
      <label className="field"><span>Classe</span><input className="short-code" data-autofocus={!validRoom(room) || undefined} autoComplete="off" value={room} placeholder="Ex. 10H ou lien de classe" onChange={e => {
        const value = e.target.value;
        setRoom(normalizeRoom(value.includes('#') ? readLink(value).room : value));
      }} /></label>
      <p>Les textes et les sons enregistrés dans la classe sont accessibles au professeur et à toute personne qui dispose du lien de classe et du code du groupe.</p>
      {project ? <>
        <p>Une copie de « {project.title} » rejoindra la classe. Ton projet d’origine restera sur cet appareil.</p>
        <button className="primary-button" disabled={!validRoom(room)} onClick={() => void run(newProject)}>Enregistrer dans la classe</button>
      </> : creating ? createForm : <>
        <form onSubmit={e => { e.preventDefault(); void run(async () => {
          const result = await request<{id: string; token: string; name: string}>('join', { room, code: short });
          enter(await loadShared({ room, ...result, teacher: false }));
        }); }}>
          <label className="field"><span>Code du projet · 4 caractères</span>
            <input className="short-code" data-autofocus={validRoom(room) || undefined} autoComplete="off" placeholder="Ex. T4NZ" value={short}
              onChange={e => setShort(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0,4))} /></label>
          <button className="primary-button" disabled={!validRoom(room) || short.length !== 4}>Ouvrir mon projet</button>
        </form>
        <button className="secondary-button" onClick={() => { setError(''); setCreating(true); }}>Créer un projet dans cette classe</button>
      </>}
      {notification}
    </>}
    {busy && <p role="status">En cours…</p>}
  </fieldset>;
}
