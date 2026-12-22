-- Puente de ingesta Traccar -> Supabase.
--
-- Traccar es el motor de ingesta; las posiciones y eventos reenviados por la
-- Edge Function traccar-ingest se persisten en las tablas existentes para que
-- el panel React actual siga funcionando sin cambios.
--
-- No se modifica ni elimina información existente:
--   - ingest_source permite distinguir el APK legado ('android') de Traccar.
--   - traccar_position_id / traccar_event_id son metadatos de trazabilidad y
--     deduplicación ante reintentos del forwarder de Traccar.
--   - El índice único de alerts.traccar_event_id NO es parcial: PostgREST debe
--     poder resolver ON CONFLICT (traccar_event_id). NULL no colisiona en SQL,
--     así que las alertas existentes y las creadas por el panel conviven.

alter table public.gps_locations
  add column if not exists ingest_source text not null default 'android';

alter table public.gps_locations
  add column if not exists traccar_position_id bigint;

alter table public.alerts
  add column if not exists traccar_event_id bigint;

create unique index if not exists alerts_traccar_event_id_idx
  on public.alerts (traccar_event_id);

comment on column public.gps_locations.ingest_source is
  'Origen de la posición: android (APK legado) o traccar (Edge Function traccar-ingest).';
comment on column public.gps_locations.traccar_position_id is
  'ID de Position de Traccar, usado para trazabilidad de posiciones reenviadas.';
comment on column public.alerts.traccar_event_id is
  'ID de Event de Traccar, usado para deduplicar alertas ante reintentos del forwarder.';
