# ADR 0001: Traccar como motor de ingesta y congelamiento del protocolo propio

- Estado: Aceptada
- Fecha: 2026-12-22

## Contexto

El proyecto GPS Fleet Monitor nació con un APK Android que actuaba como
rastreador y un protocolo propio que escribía posiciones directamente en
Supabase. El informe de auditoría concluyó que ese camino no cubre rastreadores
GPS comerciales, no tiene motor real de geocercas/alertas y obliga a mantener un
protocolo propio con coste alto de evolución y soporte.

La alternativa evaluada es usar Traccar como motor de ingesta para decenas de
protocolos de rastreadores comerciales y conservar el panel React actual y
Supabase como base de datos del producto.

## Decisión

1. **Traccar es el motor de ingesta** de posiciones y eventos desde
   rastreadores GPS. Se despliega el stack de `deploy/traccar` con la versión
   fijada `traccar/traccar:6.18.1` y PostgreSQL.
2. Traccar reenvía posiciones y eventos por HTTP JSON a la Edge Function
   `supabase/functions/traccar-ingest`, autenticada con
   `X-Traccar-Token` / `TRACCAR_INGEST_SECRET`.
3. La Edge Function valida y adapta los payloads, y persiste en las tablas
   existentes (`gps_locations`, `alerts`, `devices`, `vehicles`) usando
   `service_role`. El panel React actual sigue consumiendo Supabase sin cambios
   de contrato.
4. La identidad entre ambos sistemas es
   `Traccar.device.uniqueId = public.devices.id`.
5. Se añaden metadatos de trazabilidad y deduplicación (`ingest_source`,
   `traccar_position_id`, `traccar_event_id`) sin eliminar ni reescribir datos
   existentes.
6. **Se congela la inversión en el protocolo propio**: el APK Android y su
   ingesta directa a Supabase se consideran legado. No se añaden protocolos,
   funciones de rastreo ni optimizaciones nuevas a ese camino. Se mantiene
   operativo por dispositivo mientras `devices.ingest_mode = 'android'`.
7. El cutover es explícito y reversible por dispositivo con
   `devices.ingest_mode`: al pasar a `'traccar'`, la RLS, la RPC de telemetría
   y el trigger estructural bloquean las escrituras directas del APK. La Edge
   Function devuelve `404` para dispositivos no registrados y `409` para
   dispositivos aún no cortados, de modo que Traccar reintente la posición en
   lugar de descartarla.

## Consecuencias

- Positivas: soporte de rastreadores comerciales sin desarrollar protocolos,
  eventos de geocercas/exceso/alarmas listos para el panel, menor coste de
  mantenimiento futuro y conservación de la inversión en el panel React.
- Negativas / deuda asumida:
  - Hay que operar un servidor Traccar (VPS, TLS, backups, actualizaciones y
    firewall de puertos de protocolo).
  - El APK legado sigue escribiendo en paralelo mientras existan dispositivos
    con `ingest_mode = 'android'`; las posiciones de Traccar se distinguen con
    `ingest_source = 'traccar'`.
  - Las geocercas actuales de Supabase no se sincronizan automáticamente con
    Traccar; los eventos que lleguen desde Traccar sí se muestran como alertas.
  - El reenvío de eventos de Traccar no tiene los mismos reintentos que el de
    posiciones (`404`/`409` en un evento puede perderlo), por lo que el cutover
    debe completarse antes de generar eventos desde Traccar.
  - En el forward JSON real de Traccar 6.18.1 el `position.id` puede faltar o
    ser 0; en ese caso se deduplica con el `event_id` determinista
    `traccar:<uniqueId>:<fixTime>:<lat>:<lon>` y `traccar_position_id` queda
    `NULL`.
  - El stack se validó localmente con Traccar 6.18.1 real y un payload OsmAnd
    simulado (posición y `geofenceEnter`); el cutover de producción requiere
    credenciales/VPS, rastreadores físicos y staging, que no forman parte de
    este repositorio.
