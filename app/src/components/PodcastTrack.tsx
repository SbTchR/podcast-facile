import { useState } from 'react';
import { formatTime, type TimelineEntry } from '../audio/engine';
import type { PodcastSection } from '../types';

type Props = {
  timeline: TimelineEntry[]; sections: PodcastSection[];
  duration: number; elapsed: number; seekable: boolean;
  onSeek: (time: number, sectionId?: string) => void;
};

export function PodcastTrack({ timeline, sections, duration, elapsed, seekable, onSeek }: Props) {
  const [drag, setDrag] = useState<number>();
  const position = Math.min(drag ?? elapsed, duration);
  const chapters: { id: string; title: string; start: number; end: number; jingle: boolean }[] = [];
  for (const { block, start, end } of timeline) {
    if (end <= start) continue;
    const last = chapters.at(-1);
    if (last?.id === block.sectionId) last.end = end;
    else {
      const section = sections.find(s => s.id === block.sectionId);
      chapters.push({ id: block.sectionId, title: section?.title || block.title, start, end, jingle: section?.kind === 'jingle' });
    }
  }
  const current = chapters.findIndex(c => position >= c.start && position < c.end);
  const active = current < 0 ? chapters.length - 1 : current;
  const label = (c: typeof chapters[number]) => c.title + ' · ' + (c.end - c.start).toLocaleString('fr-CH', { maximumFractionDigits: 1 }) + ' s';
  return <div className="player-track">
    <div className="player-title">
      {chapters.length ? <select aria-label="Aller au début d’une partie" value={active} onChange={e => {
        const chapter = chapters[Number(e.target.value)]; onSeek(chapter.start, chapter.id);
      }}>{chapters.map((chapter, i) => <option value={i} key={i}>{label(chapter)}</option>)}</select>
      : <strong>Ajoute un premier élément</strong>}
      <span>{formatTime(position)} / {formatTime(duration)}</span>
    </div>
    {duration > 0 && <div className="chapters" role="group" aria-label="Parties du podcast">
      {chapters.map((c,i) => <button key={i} title={label(c)} aria-label={'Aller à ' + label(c)}
        aria-current={active === i ? 'true' : undefined} className={c.jingle ? 'music' : ''}
        style={{width: (c.end-c.start) / duration * 100 + '%'}} onClick={() => onSeek(c.start, c.id)}>
        <span>{c.title}</span>
        <span className="short-chapter">{c.jingle ? 'Jingle' : c.title.replace(/^Partie (\d+)$/, 'P. $1').replace(/^Introduction$/, 'Intro').replace(/^Conclusion$/, 'Fin')}</span>
      </button>)}
    </div>}
    <input aria-label="Position de lecture" type="range" min="0" max={Math.max(0.01,duration)} step="0.05" value={position}
      disabled={duration <= 0 || !seekable} aria-valuetext={formatTime(position) + ' ' + (chapters[active]?.title ?? '')}
      onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); setDrag(position); }}
      onChange={event => drag === undefined ? onSeek(Number(event.target.value)) : setDrag(Number(event.target.value))}
      onPointerUp={e => { setDrag(undefined); onSeek(Number(e.currentTarget.value)); }}
      onPointerCancel={() => setDrag(undefined)} />
  </div>;
}
