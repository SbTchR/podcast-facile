export function check(ok, status = 400, message = 'Données incomplètes ou incorrectes.') {
  if (!ok) throw Object.assign(new Error(message), { status });
}
export const string = (s, max = 200) => typeof s === 'string' && s.trim().length && s.length <= max;
export function validate(doc, stages) {
  check(string(doc?.title, 1000) && typeof doc.author === 'string' && doc.author.length <= 1000);
  check(!doc.participants || (Array.isArray(doc.participants) && doc.participants.length <= 5 && doc.participants.every(name => typeof name === 'string' && name.length <= 100)));
  for (const list of [doc.blocks, doc.sections, doc.assets]) {
    check(Array.isArray(list) && list.length <= 2000 && list.every(item => string(item?.id) && !item.id.includes('\0')));
    check(new Set(list.map(item => item.id)).size === list.length);
  }
  check(Array.isArray(stages) && stages.length === doc.sections.length && stages.every(v => Number.isFinite(v) && v >= -1));
  const ids = new Set(doc.assets.map(asset => asset.id));
  const sound = id => check(!id || ids.has(id), 400, 'Un son du montage est manquant.');
  for (const asset of doc.assets) {
    check(typeof asset.name === 'string' && typeof asset.mimeType === 'string' && Number.isFinite(asset.duration) && asset.duration > 0);
  }
  for (const section of doc.sections) {
    check(typeof section.title === 'string' && Array.isArray(section.audioLayers ?? []));
    for (const layer of section.audioLayers ?? []) {
      check(layer?.start && layer.assetId);
      sound(layer.assetId);
    }
  }
  for (const block of doc.blocks) {
    check(['voice','music','sfx','jingle','transition','silence'].includes(block.type) && typeof block.title === 'string');
    const j = block.jingle;
    check(typeof block.sectionId === 'string' && Number.isFinite(block.duration) && block.duration >= 0);
    if (j) {
      check(typeof j === 'object' && (!j.production || typeof j.production === 'string'));
      check(Object.values(j.scripts ?? {}).every(text => typeof text === 'string'));
      check(Object.values(j.speakers ?? {}).every(v => typeof v === 'string'));
    }
    check(!block.speaker || typeof block.speaker === 'string');
    check(Array.isArray(block.voiceCues ?? []) && (!block.script || typeof block.script === 'string'));
    [block.assetId, block.background?.assetId, j?.musicAssetId, j?.voiceAssetId, j?.openingAssetId, j?.closingAssetId, j?.ending?.assetId,
      ...(block.voiceCues ?? []).map(cue => cue.assetId), ...(block.voiceTakes ?? []).map(take => take.assetId), ...Object.values(j?.takeHistory ?? {}).flatMap(takes => (takes ?? []).map(take => take.assetId)), ...Object.values(j?.takes ?? {}).map(take => take?.assetId)].forEach(sound);
  }
}
