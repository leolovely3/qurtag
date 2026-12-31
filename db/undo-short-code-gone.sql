-- Undo step 19: puts the short code lookup back as db/shortcodes.sql made it, so the code of a
-- switched-off or replaced tag answers "This code isn't registered" again. Touches nothing else. The route
-- (server/routes/shortcode.ts) copes with either version of the function.

create or replace function qurtag.server_short_code_lookup(p_code text, p_key text)
returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_key text := coalesce(p_key, 'unknown');
  v_code text := lower(btrim(coalesce(p_code, '')));
  v_public text;
  v_minute timestamptz := date_trunc('minute', now());
begin
  if v_key <> 'unknown' and v_key !~ '^[0-9a-f]{64}$' then raise exception 'bad_key'; end if;
  if (select coalesce(sum(misses), 0) from qurtag.short_code_tries
      where key = v_key and minute > now() - interval '10 minutes') >= 20
     or (select coalesce(sum(misses), 0) from qurtag.short_code_tries
         where key = '*' and minute > now() - interval '1 minute') >= 600 then
    raise exception 'too_many';
  end if;
  if v_code ~ '^[a-hj-km-np-z2-9]{5,6}$' and v_code ~ '[2-9]' then
    select t.public_id into v_public from qurtag.tags t
    where t.short_code = v_code and t.status = 'active' and t.current_item_id is not null;
  end if;
  if v_public is null then
    insert into qurtag.short_code_tries (key, minute, misses) values (v_key, v_minute, 1)
      on conflict (key, minute) do update set misses = qurtag.short_code_tries.misses + 1;
    insert into qurtag.short_code_tries (key, minute, misses) values ('*', v_minute, 1)
      on conflict (key, minute) do update set misses = qurtag.short_code_tries.misses + 1;
    if random() < 0.02 then
      delete from qurtag.short_code_tries where minute < now() - interval '2 hours';
    end if;
  end if;
  return v_public;
end
$$;
