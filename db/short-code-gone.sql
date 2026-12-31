-- QuR Tag: a short code of a switched-off or replaced tag answers 'gone', not "never existed".
-- Rollout step 19, after step 10 (db/shortcodes.sql). Run as `postgres`, in one transaction. Safe to run
-- twice (it only replaces one function). The undo is db/undo-short-code-gone.sql.
--
-- Before: qurtag.server_short_code_lookup(code, key) answered the tag's public id for an active tag and
-- null for everything else, so the page for the code of a tag its owner had switched off or replaced said
-- "This code isn't registered. Check the letters and numbers", which sends the finder to retype a code
-- that is right. Now it answers the word 'gone' for a code that exists but belongs to a tag that is
-- switched off, replaced or has no item, and server/routes/shortcode.ts says so. The finder page
-- (/find/<id>) has said "This is an old QuR Tag" for such tags since step 13; this makes the short
-- address agree with it.
--
-- Guessing is not made easier: a 'gone' answer counts as a wrong guess for the visitor and for everyone,
-- exactly like an unknown code, so the 20 a visitor and 600 a minute limits apply to it too. 'gone' is not a
-- public id (a public id has 12 characters), so no caller can mistake one for the other.
--
-- Grants are kept by `create or replace`; nothing else is touched. Needs rollout step 10.

do $$
begin
  if to_regprocedure('qurtag.server_short_code_lookup(text, text)') is null then
    raise exception 'apply db/shortcodes.sql (rollout step 10) first';
  end if;
end
$$;

create or replace function qurtag.server_short_code_lookup(p_code text, p_key text)
returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_key text := coalesce(p_key, 'unknown');
  v_code text := lower(btrim(coalesce(p_code, '')));
  v_public text;
  v_found boolean := false;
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
    select t.public_id, true into v_public, v_found from qurtag.tags t
    where t.short_code = v_code and t.status = 'active' and t.current_item_id is not null;
    if v_public is null then
      select true into v_found from qurtag.tags t where t.short_code = v_code;
    end if;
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
  return case when v_public is not null then v_public when coalesce(v_found, false) then 'gone' else null end;
end
$$;

do $$
begin
  if has_function_privilege('qurtag_user', 'qurtag.server_short_code_lookup(text, text)', 'EXECUTE')
     or has_function_privilege('qurtag_anon', 'qurtag.server_short_code_lookup(text, text)', 'EXECUTE')
     or not has_function_privilege('qurtag_server', 'qurtag.server_short_code_lookup(text, text)', 'EXECUTE') then
    raise exception 'the lookup lost its grants: only qurtag_server may run it';
  end if;
end
$$;
