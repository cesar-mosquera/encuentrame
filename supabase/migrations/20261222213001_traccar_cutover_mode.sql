-- Cutover controlado por dispositivo de la ingesta Android -> Traccar.
--
-- Mientras un dispositivo tenga ingest_mode = 'android', su APK puede seguir
-- escribiendo directo en Supabase como antes. Al cambiarlo a 'traccar' se
-- bloquean las escrituras directas del APK (posiciones, telemetria y cambios
-- estructurales) y la Edge Function traccar-ingest pasa a ser la unica via de
-- ingesta para ese dispositivo.
--
-- No se ejecuta ningun cutover masivo aqui: el valor por defecto preserva el
-- comportamiento existente ('android').

alter table public.devices
  add column if not exists ingest_mode text not null default 'android';

alter table public.devices
  drop constraint if exists devices_ingest_mode_check;
alter table public.devices
  add constraint devices_ingest_mode_check
  check (ingest_mode in ('android', 'traccar'));

comment on column public.devices.ingest_mode is
  'Fuente activa de ingesta: android (APK legado con JWT) o traccar (Edge Function traccar-ingest).';

-- La RLS de gps_locations usa esta funcion: al pasar a traccar deja de aceptar
-- inserts directos del APK, pero mantiene activos/online/offline para android.
create or replace function public.device_is_gps_enabled(p_device_id text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(exists (
    select 1
    from public.devices d
    where d.id = p_device_id
      and d.status in ('active', 'online', 'offline')
      and d.ingest_mode = 'android'
  ), false);
$$;

-- Misma actualizacion de telemetria que 20261005231939_telemetry_sets_label.sql,
-- pero bloqueada cuando el dispositivo ya fue cortado a Traccar.
create or replace function public.update_device_telemetry(
  p_device_id text,
  p_battery smallint default null,
  p_model text default null,
  p_platform text default null,
  p_app_version text default null,
  p_location_status text default null
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  updated_count int;
begin
  if p_device_id is null or p_device_id <> public.current_device_id() then
    raise exception 'Dispositivo no autorizado';
  end if;

  update public.devices
  set battery = coalesce(p_battery, battery),
      model = coalesce(p_model, model),
      platform = coalesce(p_platform, platform),
      app_version = coalesce(p_app_version, app_version),
      location_status = coalesce(p_location_status, location_status),
      label = coalesce(label, p_model),
      status = 'online',
      last_seen = now(),
      updated_at = now()
  where id = p_device_id
    and auth_user_id = auth.uid()
    and status not in ('inactive', 'revoked')
    and ingest_mode = 'android';

  get diagnostics updated_count = row_count;
  if updated_count = 0 then
    raise exception 'El dispositivo esta inactivo, revocado, migrado a Traccar o no autorizado';
  end if;
  return true;
end;
$$;

revoke execute on function public.update_device_telemetry(text, smallint, text, text, text, text) from public, anon;
grant execute on function public.update_device_telemetry(text, smallint, text, text, text, text) to authenticated, service_role;

-- Un no-admin tampoco puede cambiar ingest_mode directamente. Admin y
-- service_role siguen permitidos (is_admin ya contempla current_role).
--
-- Excepcion de sistema: al borrar un usuario en Auth, la FK
-- devices.auth_user_id (ON DELETE SET NULL) ejecuta la cascada como
-- supabase_auth_admin, sin JWT ni service_role; is_admin() es false. Solo se
-- permite auth_user_id -> NULL (desvinculacion), nunca asignar/reaasignar a
-- otro usuario, para no romper delete-device-user ni abrir escalamiento.
create or replace function public.protect_device_structural_fields()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    if NEW.organization_id is distinct from OLD.organization_id
       or NEW.id is distinct from OLD.id
       or NEW.ingest_mode is distinct from OLD.ingest_mode
       or (
         NEW.auth_user_id is distinct from OLD.auth_user_id
         and not (NEW.auth_user_id is null and OLD.auth_user_id is not null)
       ) then
      raise exception 'No esta permitido modificar la estructura u organizacion de un dispositivo existente';
    end if;
  end if;
  return NEW;
end;
$$;
