import type { AudioAsset, JingleVoicePart, PodcastBlock } from '../types';
import { getGuidedJinglePlan } from '../audio/jinglePlan';
import { RADIO_JINGLE_PARTS, JINGLE_PART_LABELS, isJingleEcho, isJinglePartEnabled, jinglePartScript, jinglePartSpeaker } from '../audio/jingleParts';
import { previewRadioJingleTakes } from '../audio/radioJingleVoice';
import type { PreviewSession } from '../audio/libraryPreview';
import type { WizardUI } from './SectionSoundWizard';
import { SectionElementCard } from './SectionElementCard';
import { JingleTiming } from './JingleTiming';

export function JingleSectionOverview({ block, assets, podcastTitle, participants, onRemove, onEdit, onToggle, onPreview, Preview }: {
  participants?: string[]; onRemove: (part: JingleVoicePart) => void;
  block: PodcastBlock; assets: AudioAsset[]; podcastTitle: string; onEdit: (part?: JingleVoicePart) => void; onToggle: (part: JingleVoicePart, included: boolean) => void;
  onPreview: () => Promise<PreviewSession>; Preview: WizardUI['Preview'];
}) {
  const jingle = block.jingle!;
  const plan = getGuidedJinglePlan(block, assets);
  return <div className="jingle-section-content">
    <JingleTiming plan={plan} compact onTake={onEdit} jingle={jingle} />
    <div className="jingle-part-list">{RADIO_JINGLE_PARTS.filter(part => jingle.mode !== 'simple' || isJinglePartEnabled(jingle, part)).map(part => {
      const take = jingle.takes?.[part], asset = assets.find(item => item.id === take?.assetId);
      return <SectionElementCard key={part} className={`jingle-part-card ${isJingleEcho(part) ? 'reply' : ''}`} icon="🎙" title={JINGLE_PART_LABELS[part]}
        onDelete={take ? () => onRemove(part) : undefined}
        detail={jinglePartSpeaker(jingle, part, participants) + ' · ' + (take && asset ? `${(take.sourceEnd - take.sourceStart).toFixed(1).replace('.', ',')} s · ${jinglePartScript(jingle, podcastTitle, part)}` : 'À enregistrer')}
        included={isJinglePartEnabled(jingle, part)} onInclude={included => onToggle(part, included)} onEdit={() => onEdit(part)} editLabel={take && asset ? 'Modifier' : 'Enregistrer'}>
        {take && asset && <Preview previewId={`jingle-part-${block.id}-${part}`} label={`Écouter ${JINGLE_PART_LABELS[part].toLocaleLowerCase('fr')}`} onStart={signal => previewRadioJingleTakes([{ part, take, asset, at: 0 }], jingle.style, signal, jingle.effects)} />}
      </SectionElementCard>;
    })}</div>
    <div className="narrative-actions"><Preview previewId={`jingle-section-${block.id}`} label="Écouter le jingle" disabled={!plan.ready} onStart={onPreview} /></div>
  </div>;
}
