import { useState } from 'react';
import type { PodcastProject } from '../types';

export function projectNames(project: PodcastProject): string[] {
  if (project.participants?.length) return project.participants;
  if (project.recordingMode === 'solo') return [project.speakerNames?.['voice-1'] ?? ''];
  return [project.speakerNames?.['voice-1'] ?? '', project.speakerNames?.['voice-2'] ?? ''];
}
export const voiceNames = (participants?: string[]) => Array.from({ length: participants?.length || 2 }, (_, i) => participants?.[i]?.trim() || 'Voix ' + (i + 1));

export function TeamFields({ names, change }: { names: string[]; change: (names: string[]) => void }) {
  return <div className="team-fields">
    <label className="field"><span>Nombre de participants</span>
      <select value={names.length} onChange={e => change(Array.from({ length: Number(e.target.value) }, (_, i) => names[i] ?? ''))}>
        {[1,2,3,4,5].map(n => <option key={n} value={n}>{n} {n === 1 ? 'personne' : 'personnes'}</option>)}
      </select>
    </label>
    <div className="team-names">{names.map((name, index) =>
      <label key={index} className="field"><span>Voix {index + 1}</span>
        <input value={name} maxLength={50} placeholder="Prénom ou pseudo" onChange={e => change(names.map((n, i) => i === index ? e.target.value : n))} />
      </label>)}</div>
  </div>;
}

export function TeamEditor({ project, onSave }: { project: PodcastProject; onSave: (title: string, author: string, names: string[]) => void }) {
  const [names, setNames] = useState(projectNames(project));
  const [title, setTitle] = useState(project.title);
  const [author, setAuthor] = useState(project.author);
  return <form className="class-form" onSubmit={e => { e.preventDefault(); if (title.trim()) onSave(title.trim(), author.trim(), names); }}>
    <label className="field"><span>Titre du podcast</span><input required value={title} onChange={e => setTitle(e.target.value)} /></label>
    <label className="field"><span>Nom de l’élève ou du groupe</span><input value={author} onChange={e => setAuthor(e.target.value)} /></label>
    <TeamFields names={names} change={setNames} />
    <button className="primary-button" disabled={!title.trim()}>Enregistrer l’équipe</button>
  </form>;
}

export function SpeakerChoice({ names, value, change, disabled }: {
  names?: string[]; value?: string; change: (value: string) => void; disabled?: boolean;
}) {
  const choices = voiceNames(names);
  return <label className="speaker-choice">Qui parle ?
    <select disabled={disabled} value={value || ''} onChange={e => change(e.target.value)}>
      <option value="">Au choix</option>
      {choices.map((name, i) => <option key={i} value={'voice-' + (i + 1)}>{name}</option>)}
      {choices.length > 1 && <option value="together">Tout le groupe</option>}
      {value === 'both' && <option value="both">Voix 1 et 2</option>}
      {value === 'duo' && <option value="duo">Voix 1 + voix 2</option>}
    </select>
  </label>;
}
