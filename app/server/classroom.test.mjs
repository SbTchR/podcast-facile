import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClassroom } from './classroom.mjs';

test('Accès, reprise audio, concurrence, messages, révocation et suppression', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'podcast-test-'));
  let api = createClassroom(dir);
  const server = createServer((req,res) => api.handle(req,res));
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => { server.close(); api.close(); rmSync(dir,{recursive:true,force:true}); });
  const post = async (route, body, status=200, bytes=[]) => {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/classe/' + route, {
      method: 'POST', headers: { 'content-type':'application/octet-stream' },
      body: Buffer.concat([Buffer.from(JSON.stringify(body)+'\n'), Buffer.from(bytes)]),
    });
    assert.equal(res.status,status, route);
    return route === 'audio' && res.ok ? [...new Uint8Array(await res.arrayBuffer())] : res.json();
  };
  const teacher = await post('create-class',{name:'Histoire',room:'10h'});
  assert.equal(teacher.room,'10H');
  await post('create-class',{name:'Doublon',room:'10H'},409);
  await post('create-class',{name:'Invalide',room:'A'},400);
  assert.equal((await post('dashboard',{...teacher,room:'10h'})).name,'Histoire');
  const { room } = teacher;
  const document = {title: 'Récit', author:'A', sections:[{id:'1', title:'Intro'}], participants:['A','B','C','D','E'],
    assets:[{id:'son',name:'son.wav',duration:1.3,mimeType:'audio/wav'}], blocks:[{id:'v', type:'voice',duration:1.3, title:'Piste',assetId:'son',sectionId:'1'}]};
  const data = {room, document, sizes:[3], stages:[1.3], revision:0, saveId:'a'};
  const p = await post('create-project', data, 200, [0,10,254]);
  assert.match(p.code,/^[A-Z2-9]{4}$/);
  const student = {room, ...await post('join',{room,code:p.code})};
  const admin = {...teacher,id:p.id};
  await post('dashboard',student,403);
  await post('rotate',student,403);
  await post('delete-class',student,403);
  const other = await post('create-project',data,200,[1,2,3]);
  for (const action of ['open','audio','updates','send','save','delete-project']) await post(action,{...student,id:other.id,assetId:'son'},403);
  assert.deepEqual((await post('open',admin)).document,document);
  const change = {...data,...student,revision:1,saveId:'b',sizes:[0],document:{...document,title:'Suite'}};
  assert.equal((await post('save',change)).revision,2);
  assert.equal((await post('save',change)).revision,2);
  await post('save',{...change,...admin,saveId:'c'},409);
  await post('save',{...change,revision:2,saveId:'c',sizes:[3]},400);
  await post('save',{...change,revision:2,saveId:'d',document:{...document,assets:[]},sizes:[]},400);
  await post('send',{...admin,stage:'1',label:'Intro',body:'Plus lentement'});
  await post('send',{...student,role:'teacher',body:'D’accord'});
  api.close(); api = createClassroom(dir);
  await post('audio',{...student,assetId:'son',revision:1},409);
  assert.deepEqual(await post('audio',{...student,assetId:'son',revision:2}),[0,10,254]);
  const thread=await post('updates',student);
  assert.equal(thread.unread,1);
  assert.deepEqual(thread.messages.map(m=>m.role),['teacher','team']);
  assert.equal(thread.messages[0].stage,'1');
  assert.equal((await post('updates',{...student,after:thread.messages[1].id})).messages.length,0);
  assert.equal((await post('dashboard',teacher)).projects.find(x=>x.id===p.id).unread,1);
  await post('read',{...admin,through:thread.messages[1].id});
  assert.equal((await post('updates',admin)).unread,0);
  await post('rotate',admin);
  await post('join',{room,code:p.code},403);
  await post('open',student,403);
  assert.equal((await post('open',admin)).document.title,'Suite');
  await post('delete-project',admin);
  await post('open',admin,403);
  for (let i=0;i<29;i++) await post('join',{room, code:'0000'},403);
  await post('join',{room,code:'0000'},429);
  await post('delete-class',teacher);
  await post('dashboard',teacher,403);
});
