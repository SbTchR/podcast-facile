import { useEffect, useRef, useState } from 'react';
import { JINGLE_PART_LABELS, RADIO_JINGLE_PARTS } from '../audio/jingleParts';
import type { JingleVoicePart, PodcastProject } from '../types';
import { credentials, errorText, request, type Shared, type Updates } from './client';

export function useMessages(session?: Shared, open = false) {
  const [feed, setFeed] = useState<Updates>();
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const last = useRef<Shared | undefined>(undefined);
  const after = useRef(0);
  useEffect(() => {
    if (last.current !== session) {
      setFeed(undefined); setError(''); last.current = session; after.current = 0;
    }
    if (!session) return;
    const auth = credentials(session);
    let active = true, timer = 0;
    async function poll() {
      try {
        if (document.visibilityState === 'hidden') return;
        const update = await request<Updates>('updates', { ...auth, after: after.current });
        if (!active) return;
        const through = update.messages.at(-1)?.id ?? after.current;
        if (open && update.unread && through) {
          await request('read', { ...auth, through });
          update.unread = 0;
        }
        if (active) {
          after.current = through;
          setFeed(old => ({ ...update, messages: old ? old.messages.concat(update.messages) : update.messages }));
          setError('');
        }
      } catch (err) { if (active) setError(errorText(err)); }
      finally { if (active) timer = window.setTimeout(poll, open ? 5000 : 15000); }
    }
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [session, open, refresh]);
  return { feed, error, refresh: () => setRefresh(i => i+1) };
}

export function Messages({ project, session, thread, initial, visit }: {
  project: PodcastProject; session: Shared; thread: ReturnType<typeof useMessages>; initial: string;
  visit: (section: string, part?: JingleVoicePart) => void;
}) {
  const [stage, setStage] = useState(initial);
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const editor = useRef<HTMLTextAreaElement>(null);
  const stages: { id: string; label: string; section: string; part?: JingleVoicePart }[] = project.sections.flatMap(section => [
    { id: section.id, label: section.title || 'Partie sans titre', section: section.id },
    ...(section.kind === 'jingle' ? RADIO_JINGLE_PARTS.map(part => ({
      part, id: section.id + '/' + part, label: section.title + ' · ' + JINGLE_PART_LABELS[part], section: section.id,
    })) : []),
  ]);
  const send = async () => {
    setError(''); setBusy(true);
    try {
      await request('send', { ...credentials(session), body, stage, label: stages.find(s => s.id === stage)?.label });
      setBody(''); thread.refresh();
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  return <div className="class-form messages">
    <form onSubmit={e => { e.preventDefault(); if (body.trim() && !busy) void send(); }}>
      <label className="field"><span>À propos de</span>
        <select value={stage} onChange={e => setStage(e.target.value)} disabled={busy}>
          <option value="">Tout le podcast</option>
          {stages.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
        </select></label>
      <label className="field"><span>{session.teacher ? 'Message à l’équipe' : 'Message au professeur'}</span>
        <textarea ref={editor} rows={3} disabled={busy} maxLength={2000} value={body} onChange={e => setBody(e.target.value)} /></label>
      <button className="primary-button" disabled={!body.trim() || busy}>Envoyer {stage ? 'le commentaire' : 'le message'}</button>
    </form>
    {(error || thread.error) && <p className="error-box" role="alert">{error || thread.error}</p>}
    {!thread.feed?.messages.length && <p>Les échanges sont visibles par toute l’équipe et le professeur.</p>}
    {thread.feed?.messages.slice().reverse().map(message => {
      const target = stages.find(s => s.id === message.stage);
      return <article key={message.id} className={message.role}>
        <div className="class-actions"><b>{message.role === 'teacher' ? 'Professeur' : 'Équipe'}</b><small>{new Date(message.sent).toLocaleString('fr-CH', {dateStyle:'short', timeStyle:'short'})}</small></div>
        {message.stage && (target ? <button className="stage-link" onClick={() => visit(target.section, target.part)}>{target.label} →</button> : <small>{message.label} · étape retirée</small>)}
        <p>{message.body}</p>
        <button className="stage-link" onClick={() => { setStage(target?.id ?? ''); editor.current?.focus(); }}>Répondre</button>
      </article>;
    })}
  </div>;
}
