import type { PodcastProject } from '../types';

export function voiceSpeakerClass(speaker?: string): string {
  return speaker ? 'speaker-' + (speaker === 'together' ? 'both' : speaker) : '';
}
export function voiceSpeakerLabel(speaker: string, names?: PodcastProject['speakerNames'], participants?: string[]): string {
  if (speaker === 'both' || speaker === 'together') return speaker === 'together' ? 'Tout le groupe' : [participants?.[0] || names?.['voice-1'] || 'Voix 1', participants?.[1] || names?.['voice-2'] || 'Voix 2'].join(' et ');
  const number = Number(speaker.split('-')[1]);
  return participants?.[number - 1] || (speaker === 'voice-1' || speaker === 'voice-2' ? names?.[speaker] : undefined) || 'Voix ' + number;
}
