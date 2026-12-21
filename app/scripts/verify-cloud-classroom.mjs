import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const base = process.env.PODCAST_CLOUD_TEST_API?.replace(/\/$/, '');
assert.ok(base && base.includes('/functions/v1/podcast-classe'), 'Set PODCAST_CLOUD_TEST_API to the dedicated Edge Function URL.');
const origin = 'https://sbtchr.github.io';
const room = 'QA' + randomUUID().replaceAll('-', '').slice(0,8).toUpperCase();
let manager;
async function call(route, input, status = 200, bytes) {
  const body = bytes ? new Blob([JSON.stringify(input), '\n', bytes]) : JSON.stringify(input);
  const res = await fetch(base + '/' + route, { method:'POST', headers: { Origin: origin,
    'Content-Type': bytes ? 'application/octet-stream' : 'application/json' }, body, signal:AbortSignal.timeout(180000) });
  const result = await res.json();
  assert.equal(res.status, status, route + ': ' + (result.error || 'unexpected status'));
  return result;
}
const wav = Buffer.alloc(44 + 16000);
wav.write('RIFF',0); wav.writeUInt32LE(wav.length-8,4); wav.write('WAVEfmt ',8);
wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22); wav.writeUInt32LE(8000,24);
wav.writeUInt32LE(16000,28); wav.writeUInt16LE(2,32); wav.writeUInt16LE(16,34);
wav.write('data',36); wav.writeUInt32LE(wav.length-44,40);
for (let i=44;i<wav.length;i+=2) wav.writeInt16LE(Math.round(2000*Math.sin(i/8)),i);
const asset={id:'voice',name:'QA.wav',duration:1,mimeType:'audio/wav',source:'recording'};
const document={id:randomUUID(),title:'Podcast de vérification',author:'Équipe fictive',participants:['A','B','C','D','E'],
  sections:[{id:'intro',title:'Introduction'}],
  blocks:[{id:'v',type:'voice',duration:1,title:'Essai',assetId:asset.id,sectionId:'intro',trimStart:0,trimEnd:1,script:'Un essai.'}],assets:[asset]};
const manifest={room,operation:'create-project',document,sizes:[wav.length],stages:[1],revision:0,saveId:randomUUID()};
try {
  manager=await call('create-class',{room:room.toLowerCase(),name:'Vérification temporaire'});
  assert.equal(manager.room,room);
  await call('create-class',{room,name:'Doublon'},409);
  const prepared=await call('prepare',{...manifest,token:manager.token});
  const auth={room,id:prepared.id,token:manager.token,saveId:manifest.saveId};
  assert.deepEqual(prepared.uploads,[{index:0}]);
  await call('commit',auth,409);
  await call('upload',{...auth,token:'incorrect',index:0},403,wav);
  await call('upload',{...auth,index:0},400,wav.subarray(0,20));
  await call('upload',{...auth,index:0},200,wav);
  await call('upload',{...auth,index:0},200,wav);
  assert.deepEqual((await call('prepare',{...manifest,token:manager.token})).uploads,[]);
  const receipt=await call('commit',auth);
  assert.equal(receipt.revision,1);
  assert.equal((await call('commit',auth)).revision,1);
  const joined=await call('join',{room:room.toLowerCase(),code:receipt.code.toLowerCase()});
  const student={room,id:joined.id,token:joined.token};
  assert.equal(joined.id,prepared.id);
  const opened=await call('open',student);
  assert.deepEqual(opened.document,document);
  const audio=await call('audio',{...student,assetId:asset.id,revision:1});
  const res=await fetch(audio.url);
  assert.equal(res.status,200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()),wav);
  const unsigned=audio.url.split('?')[0].replace('/object/sign/','/object/public/');
  assert.notEqual((await fetch(unsigned)).status,200);
  await call('dashboard',student,403);
  await call('delete-class',student,403);
  await call('rotate',student,403);
  await call('open',{...student,id:randomUUID()},403);
  await call('send',{...auth,body:'Garde une pause.',stage:'intro',label:'Introduction'});
  await call('send',{...student,body:'D’accord.'});
  const updates=await call('updates',student);
  assert.deepEqual(updates.messages.map(m=>m.role),['teacher','team']);
  assert.equal(updates.unread,1);
  await call('read',{...student,through:updates.messages.at(-1).id});
  assert.equal((await call('updates',student)).unread,0);
  const dashboard=await call('dashboard',manager);
  assert.equal(dashboard.projects[0].unread,1);
  assert.equal(dashboard.projects[0].stages[0].duration,1);
  const save={...student,operation:'save',saveId:randomUUID(),revision:1,document:{...document,title:'Suite'},sizes:[0],stages:[1]};
  assert.deepEqual((await call('prepare',save)).uploads,[]);
  assert.equal((await call('commit',save)).revision,2);
  assert.equal((await call('prepare',save)).complete,true);
  await call('prepare',{...save,saveId:randomUUID()},409);
  await call('audio',{...student,assetId:asset.id,revision:1},409);
  assert.equal((await call('open',student)).document.title,'Suite');
  await call('rotate',auth);
  await call('join',{room,code:receipt.code},403);
  await call('open',student,403);
  assert.equal((await call('open',auth)).revision,2);
  console.log('Supabase: création, reprise audio exacte, stockage privé, rôles, messages, révisions, réessai et révocation vérifiés.');
} finally {
  if (manager) {
    await call('delete-class',manager);
    await call('dashboard',manager,403);
    console.log('Classe fictive supprimée.');
  }
}
