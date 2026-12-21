begin;
create schema podcast_facile_private;
revoke all on schema podcast_facile_private from public, anon, authenticated;
grant usage on schema podcast_facile_private to service_role;

create table podcast_facile_private.rooms (
  room text primary key check (room ~ '^[A-Z0-9]{2,12}$'),
  name text not null,
  manager text unique not null
);
create table podcast_facile_private.projects (
  id uuid primary key default gen_random_uuid(),
  room text not null references podcast_facile_private.rooms on delete cascade,
  code text not null, access text not null, creation_id uuid unique not null,
  revision integer not null default 0, created_at timestamptz not null default now(),
  modified bigint, document jsonb, summary jsonb,
  teacher_read bigint not null default 0, team_read bigint not null default 0, last_save uuid,
  unique(room,code)
);
create table podcast_facile_private.sounds (
  project uuid references podcast_facile_private.projects on delete cascade,
  id text not null, path text not null unique, size bigint not null check (size>0),
  primary key(project,id)
);
create table podcast_facile_private.messages (
  id bigint generated always as identity primary key,
  project uuid not null references podcast_facile_private.projects on delete cascade,
  role text not null check (role in ('teacher','team')),
  body text not null, stage text, label text, sent bigint not null
);
create index podcast_thread on podcast_facile_private.messages(project,id);
create table podcast_facile_private.pending (
  save uuid primary key, project uuid not null references podcast_facile_private.projects on delete cascade,
  revision int not null, document jsonb not null, stages jsonb not null,
  sizes jsonb not null, files jsonb not null, reserved bigint not null,
  expires timestamptz not null default now()+interval '30 minutes'
);
create index podcast_pending_project on podcast_facile_private.pending(project);
create table podcast_facile_private.garbage (
  path text primary key, size bigint not null, ready timestamptz not null
);
create table podcast_facile_private.attempts (
  key text primary key, counter int not null, expires timestamptz not null
);
alter table podcast_facile_private.rooms enable row level security;
alter table podcast_facile_private.projects enable row level security;
alter table podcast_facile_private.sounds enable row level security;
alter table podcast_facile_private.messages enable row level security;
alter table podcast_facile_private.pending enable row level security;
alter table podcast_facile_private.garbage enable row level security;
alter table podcast_facile_private.attempts enable row level security;
revoke all on all tables in schema podcast_facile_private from public,anon,authenticated;
grant select,insert,update,delete on all tables in schema podcast_facile_private to service_role;
grant usage,select on all sequences in schema podcast_facile_private to service_role;
insert into storage.buckets(id,name,public,file_size_limit) values('podcast-facile-audio','podcast-facile-audio',false,52428800);

create function podcast_facile_private.err(status int, message text) returns jsonb
language sql immutable set search_path='' as $$ select jsonb_build_object('status',status,'error',message) $$;

create function podcast_facile_private.secret() returns text
language sql volatile set search_path='' as $$ select replace(gen_random_uuid()::text || gen_random_uuid()::text,'-','') $$;

create function podcast_facile_private.new_code(r text) returns text
language plpgsql set search_path='' as $$
declare result text; i int; bytes bytea;
begin
  loop
    bytes := decode(replace(gen_random_uuid()::text,'-',''),'hex'); result := '';
    for i in 0..3 loop
      result := result || substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789',get_byte(bytes,i)%32+1,1);
    end loop;
    exit when not exists(select 1 from podcast_facile_private.projects p where p.room=r and p.code=result);
  end loop;
  return result;
end $$;

-- Returns false, rather than raising, so failed guesses count even when access is denied.
create function podcast_facile_private.allowed(k text, maximum int) returns boolean
language plpgsql set search_path='' as $$
declare n int;
begin
  insert into podcast_facile_private.attempts as a values(k,1,now()+interval '10 minutes')
  on conflict(key) do update set counter=case when a.expires<=now() then 1 else least(a.counter+1,maximum+1) end,
    expires=case when a.expires<=now() then now()+interval '10 minutes' else a.expires end
  returning counter into n;
  return n<=maximum;
end $$;

create function podcast_facile_private.retire(pid uuid) returns void
language plpgsql set search_path='' as $$
begin
  insert into podcast_facile_private.garbage select path,size,now() from podcast_facile_private.sounds where project=pid on conflict do nothing;
  insert into podcast_facile_private.garbage
    select f->>'path',(f->>'size')::bigint,now()+interval '3 minutes'
    from podcast_facile_private.pending p cross join lateral jsonb_array_elements(p.files) f
    where p.project=pid and (f->>'upload')::boolean on conflict do nothing;
end $$;

-- The only Data API entry point. Only the trusted Edge Function's service role may invoke it.
create function public.podcast_facile_rpc(op text, a jsonb, caller text) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare
  r text:=upper(trim(a->>'room')); token text:=a->>'token';
  c podcast_facile_private.rooms%rowtype; p podcast_facile_private.projects%rowtype;
  q podcast_facile_private.pending%rowtype; old podcast_facile_private.sounds%rowtype;
  teacher boolean; who text; denied text:='Accès refusé. Vérifie le code de classe et celui du projet.';
  stale text:='Une version plus récente existe dans la classe. Ton montage reste ouvert.';
  doc jsonb; files jsonb:='[]'; f jsonb; asset jsonb; entry jsonb; result jsonb;
  sid uuid; pid uuid; ix int; sz bigint; total bigint:=0; reserved bigint:=0; path text;
  revision int; changed_at bigint:=(extract(epoch from clock_timestamp())*1000)::bigint;
  attempts_ok boolean; room_ok boolean;
begin
  if op in ('prepare','commit','rotate','delete-project','delete-class','gc','gc-ack') then
    perform pg_advisory_xact_lock(193081423,22);
  end if;

  if op='gc' then
    insert into podcast_facile_private.garbage
      select f0->>'path',(f0->>'size')::bigint,now()+interval '3 minutes'
      from podcast_facile_private.pending p0 cross join lateral jsonb_array_elements(p0.files) f0
      where p0.expires<=now() and (f0->>'upload')::boolean on conflict do nothing;
    delete from podcast_facile_private.pending where expires<=now();
    delete from podcast_facile_private.projects p0 where p0.revision=0 and p0.created_at<now()-interval '30 minutes'
      and not exists(select 1 from podcast_facile_private.pending q0 where q0.project=p0.id);
    delete from podcast_facile_private.attempts where expires<=now();
    return jsonb_build_object('paths',coalesce((select jsonb_agg(g.path) from (select g0.path from podcast_facile_private.garbage g0 where ready<=now() limit 100) g),'[]'));
  elsif op='gc-ack' then
    delete from podcast_facile_private.garbage g where g.path in (select jsonb_array_elements_text(a->'paths')) and g.ready<=now();
    return '{}';
  end if;

  if op='create-class' then
    if not podcast_facile_private.allowed('class:'||caller,20) then return podcast_facile_private.err(429,'Trop de tentatives. Réessaie plus tard.'); end if;
    if r is null or r !~ '^[A-Z0-9]{2,12}$' or length(trim(a->>'name')) not between 1 and 100 or a->>'name' is null then
      return podcast_facile_private.err(400,'Choisissez un code de classe de 2 à 12 lettres ou chiffres.');
    end if;
    token:=podcast_facile_private.secret();
    insert into podcast_facile_private.rooms values(r,trim(a->>'name'),token) on conflict(room) do nothing;
    if not found then return podcast_facile_private.err(409,'Ce code de classe est déjà utilisé. Choisissez-en un autre.'); end if;
    return jsonb_build_object('room',r,'name',trim(a->>'name'),'token',token);
  end if;

  select * into c from podcast_facile_private.rooms where room=r;
  teacher:=coalesce(c.manager=token,false);
  if op='join' then
    select * into p from podcast_facile_private.projects where room=r and code=upper(a->>'code') and projects.revision>0;
    if p.id is null then
      attempts_ok:=podcast_facile_private.allowed('join:'||caller,45);
      room_ok:=podcast_facile_private.allowed('join-room:'||left(coalesce(r,''),12),150);
      if not (attempts_ok and room_ok) then return podcast_facile_private.err(429,'Trop de tentatives. Réessaie plus tard.'); end if;
      return podcast_facile_private.err(403,denied);
    end if;
    -- Check existing attempt windows even when the code is guessed correctly.
    if exists(select 1 from podcast_facile_private.attempts t where t.expires>now() and
      ((t.key='join:'||caller and t.counter>=45) or (t.key='join-room:'||r and t.counter>=150))) then
      return podcast_facile_private.err(429,'Trop de tentatives. Réessaie plus tard.');
    end if;
    return jsonb_build_object('id',p.id,'token',p.access,'name',c.name);
  end if;
  if c.room is null then return podcast_facile_private.err(403,denied); end if;

  if op='dashboard' then
    if not teacher then return podcast_facile_private.err(403,denied); end if;
    select coalesce(jsonb_agg(z.summary||jsonb_build_object('id',z.id,'code',z.code,'modified',z.modified,'unread',z.unread) order by z.created_at desc),'[]') into result
    from (select p0.*, (select count(*) from podcast_facile_private.messages m where m.project=p0.id and m.role='team' and m.id>p0.teacher_read) unread
      from podcast_facile_private.projects p0 where p0.room=r and p0.revision>0) z;
    return jsonb_build_object('name',c.name,'projects',result);
  elsif op='delete-class' then
    if not teacher then return podcast_facile_private.err(403,denied); end if;
    for pid in select p0.id from podcast_facile_private.projects p0 where p0.room=r loop perform podcast_facile_private.retire(pid); end loop;
    delete from podcast_facile_private.rooms where room=r;
    return '{}';
  end if;

  if op='prepare' and a->>'operation'='create-project' then
    if token is not null and not teacher then return podcast_facile_private.err(403,denied); end if;
    sid:=(a->>'saveId')::uuid;
    select * into p from podcast_facile_private.projects where creation_id=sid and room=r;
    if p.id is null then
      if not podcast_facile_private.allowed('create:'||caller,120) then return podcast_facile_private.err(429,'Trop de tentatives. Réessaie plus tard.'); end if;
      if (select count(*) from podcast_facile_private.projects where room=r)>=100 then return podcast_facile_private.err(409,'Cette classe contient déjà 100 projets.'); end if;
      p.id:=gen_random_uuid(); p.room:=r; p.code:=podcast_facile_private.new_code(r); p.access:=podcast_facile_private.secret(); p.creation_id:=sid; p.revision:=0;
    end if;
    token:=case when teacher then token else p.access end;
  else
    select * into p from podcast_facile_private.projects p0 where p0.id=(a->>'id')::uuid and p0.room=r;
    if p.id is null or not (teacher or coalesce(p.access=token,false)) then return podcast_facile_private.err(403,denied); end if;
  end if;
  who:=case when teacher then 'teacher' else 'team' end;
  if op='prepare' then
    sid:=(a->>'saveId')::uuid; revision:=(a->>'revision')::int;
    if p.last_save=sid then return jsonb_build_object('complete',true,'revision',p.revision,'id',p.id,'code',p.code,'token',token,'name',c.name); end if;
    if p.revision<>revision then return podcast_facile_private.err(409,stale); end if;
    select * into q from podcast_facile_private.pending where save=sid;
    if q.save is not null then
      if q.project<>p.id or q.revision<>revision or q.document<>a->'document' or q.stages<>a->'stages' or q.sizes<>a->'sizes' or q.expires<=now() then
        return podcast_facile_private.err(409,'La sauvegarde a changé. Réessaie la sauvegarde.');
      end if;
      files:=q.files;
    else
      doc:=a->'document';
      for asset, ix in select value,(ordinality-1)::int from jsonb_array_elements(doc->'assets') with ordinality loop
        sz:=(a->'sizes'->>ix)::bigint;
        if sz is null or sz<0 or sz>52428800 then return podcast_facile_private.err(413,'Un fichier audio dépasse la limite de 50 Mo.'); end if;
        if sz=0 then
          select * into old from podcast_facile_private.sounds s where s.project=p.id and s.id=asset->>'id';
          if old.path is null then return podcast_facile_private.err(400,'Un fichier audio doit être renvoyé.'); end if;
          entry:=jsonb_build_object('id',asset->>'id','path',old.path,'size',old.size,'upload',false,'index',ix);
        else
          path:=p.id::text||'/'||sid::text||'/'||gen_random_uuid()::text;
          entry:=jsonb_build_object('id',asset->>'id','path',path,'size',sz,'upload',true,'index',ix);
          reserved:=reserved+sz;
        end if;
        total:=total+(entry->>'size')::bigint; files:=files||jsonb_build_array(entry);
      end loop;
      if total>262144000 then return podcast_facile_private.err(413,'La limite de 250 Mo par projet est atteinte.'); end if;
      if reserved>0 and reserved
        +(select coalesce(sum(s.size),0) from podcast_facile_private.sounds s)
        +(select coalesce(sum(q0.reserved),0) from podcast_facile_private.pending q0)
        +(select coalesce(sum(g.size),0) from podcast_facile_private.garbage g)>734003200 then
        return podcast_facile_private.err(413,'L’espace de stockage des classes est plein. Préviens ton professeur.');
      end if;
      if not exists(select 1 from podcast_facile_private.projects p0 where p0.id=p.id) then
        insert into podcast_facile_private.projects(id,room,code,access,creation_id) values(p.id,r,p.code,p.access,sid);
      end if;
      insert into podcast_facile_private.pending(save,project,revision,document,stages,sizes,files,reserved)
        values(sid,p.id,revision,doc,a->'stages',a->'sizes',files,reserved);
    end if;
    select coalesce(jsonb_agg(jsonb_build_object('index',(e->>'index')::int)),'[]') into result
      from jsonb_array_elements(files) e where (e->>'upload')::boolean and not exists(
        select 1 from storage.objects o where o.bucket_id='podcast-facile-audio' and o.name=e->>'path' and (o.metadata->>'size')::bigint=(e->>'size')::bigint);
    return jsonb_build_object('id',p.id,'code',p.code,'token',token,'name',c.name,'uploads',result);
  elsif op in ('authorize-upload','commit') then
    sid:=(a->>'saveId')::uuid;
    if op='commit' and p.last_save=sid then return jsonb_build_object('revision',p.revision,'id',p.id,'code',p.code,'token',token,'name',c.name); end if;
    select * into q from podcast_facile_private.pending where save=sid and project=p.id and expires>now();
    if q.save is null then return podcast_facile_private.err(409,'La sauvegarde a expiré. Réessaie.'); end if;
    if p.revision<>q.revision then return podcast_facile_private.err(409,stale); end if;
    if op='authorize-upload' then
      select e into f from jsonb_array_elements(q.files) e where (e->>'index')::int=(a->>'index')::int and (e->>'upload')::boolean;
      if f is null or (f->>'size')::bigint<>(a->>'size')::bigint then return podcast_facile_private.err(400,'Fichier non prévu dans cette sauvegarde.'); end if;
      return jsonb_build_object('path',f->>'path','present',exists(select 1 from storage.objects o where o.bucket_id='podcast-facile-audio' and o.name=f->>'path' and (o.metadata->>'size')::bigint=(f->>'size')::bigint));
    end if;
    if exists(select 1 from jsonb_array_elements(q.files) e where not exists(select 1 from storage.objects o
      where o.bucket_id='podcast-facile-audio' and o.name=e->>'path' and (o.metadata->>'size')::bigint=(e->>'size')::bigint)) then
      return podcast_facile_private.err(409,'Des sons manquent encore. Réessaie la sauvegarde.');
    end if;
    insert into podcast_facile_private.garbage select s.path,s.size,now() from podcast_facile_private.sounds s
      where s.project=p.id and not exists(select 1 from jsonb_array_elements(q.files) e where e->>'path'=s.path) on conflict do nothing;
    delete from podcast_facile_private.sounds where project=p.id;
    insert into podcast_facile_private.sounds select p.id,e->>'id',e->>'path',(e->>'size')::bigint from jsonb_array_elements(q.files) e;
    doc:=q.document;
    select coalesce(jsonb_agg(jsonb_build_object('title',e->>'title','duration',q.stages->(n-1)::int) order by n),'[]') into result
      from jsonb_array_elements(doc->'sections') with ordinality s(e,n);
    update podcast_facile_private.projects p0 set revision=p.revision+1, modified=changed_at, document=doc,
      summary=jsonb_build_object('title',doc->>'title','author',doc->>'author','participants',doc->'participants','stages',result),last_save=sid where p0.id=p.id;
    delete from podcast_facile_private.pending where save=sid;
    return jsonb_build_object('revision',p.revision+1,'id',p.id,'code',p.code,'token',token,'name',c.name);
  end if;

  if p.revision=0 then return podcast_facile_private.err(403,denied); end if;
  if op='delete-project' or op='rotate' then
    if not teacher then return podcast_facile_private.err(403,denied); end if;
    if op='delete-project' then
      perform podcast_facile_private.retire(p.id); delete from podcast_facile_private.projects where id=p.id;
    else
      update podcast_facile_private.projects set code=podcast_facile_private.new_code(r),access=podcast_facile_private.secret() where id=p.id;
    end if;
    return '{}';
  elsif op='open' then
    return jsonb_build_object('revision',p.revision,'code',p.code,'name',c.name,'document',p.document);
  elsif op='audio' then
    if p.revision<>(a->>'revision')::int then return podcast_facile_private.err(409,stale); end if;
    select * into old from podcast_facile_private.sounds s where s.project=p.id and s.id=a->>'assetId';
    if old.path is null then return podcast_facile_private.err(404,'Ce son a changé. Rouvre le projet.'); end if;
    return jsonb_build_object('path',old.path);
  elsif op='send' then
    if not podcast_facile_private.allowed('message:'||p.id,200) then return podcast_facile_private.err(429,'Trop de messages. Réessaie plus tard.'); end if;
    if length(trim(a->>'body')) not between 1 and 2000 or a->>'body' is null or
      (coalesce(a->>'stage','')<>'' and (length(a->>'stage')>500 or coalesce(length(a->>'label'),0) not between 1 and 1200)) then
      return podcast_facile_private.err(400,'Message incomplet.');
    end if;
    insert into podcast_facile_private.messages(project,role,body,stage,label,sent) values(p.id,who,trim(a->>'body'),nullif(a->>'stage',''),nullif(a->>'label',''),changed_at);
    return '{}';
  elsif op='read' then
    if not exists(select 1 from podcast_facile_private.messages m where m.project=p.id and m.id=(a->>'through')::bigint) then return podcast_facile_private.err(400,'Message introuvable.'); end if;
    if teacher then update podcast_facile_private.projects set teacher_read=greatest(teacher_read,(a->>'through')::bigint) where id=p.id;
    else update podcast_facile_private.projects set team_read=greatest(team_read,(a->>'through')::bigint) where id=p.id; end if;
    return '{}';
  elsif op='updates' then
    select coalesce(jsonb_agg(to_jsonb(m)-'project' order by m.id),'[]') into result from podcast_facile_private.messages m
      where m.project=p.id and m.id>coalesce((a->>'after')::bigint,0);
    return jsonb_build_object('messages',result,'revision',p.revision,'unread',(select count(*) from podcast_facile_private.messages m
      where m.project=p.id and m.role<>who and m.id>case when teacher then p.teacher_read else p.team_read end));
  end if;
  return podcast_facile_private.err(404,'Demande inconnue.');
end $$;
revoke all on all functions in schema podcast_facile_private from public,anon,authenticated;
grant execute on all functions in schema podcast_facile_private to service_role;
revoke all on function public.podcast_facile_rpc(text,jsonb,text) from public,anon,authenticated;
grant execute on function public.podcast_facile_rpc(text,jsonb,text) to service_role;
commit;
