# Traccar como motor de ingesta GPS

Este directorio contiene el stack de Traccar que reemplaza al protocolo propio
del APK como motor de ingesta. La arquitectura definitiva es:

```text
Rastreador GPS físico -> Traccar (protocolos + geocercas/eventos)
                              |
                              | forward JSON de posiciones y eventos
                              v
                   Supabase Edge Function traccar-ingest
                              |
                              v
             Supabase (gps_locations, alerts, devices, vehicles)
                              |
                              v
                        Panel React actual
```

- Traccar es la fuente de verdad para la ingesta y la generación de eventos.
- Supabase sigue siendo la base de datos del panel; el panel no necesita
  conectarse directamente a Traccar para mostrar el mapa y las alertas.
- El APK Android actual es **legado y queda congelado**: no se añaden protocolos
  ni funciones nuevas de rastreo propio. Se mantiene operativo por dispositivo
  hasta ejecutar su cutover.
- El mapeo de identidad es `Traccar.device.uniqueId = public.devices.id`.
- El cutover es **por dispositivo** mediante `public.devices.ingest_mode`:
  - `android` (valor por defecto): el APK puede seguir escribiendo directo.
  - `traccar`: la RLS, la RPC de telemetría y el trigger estructural bloquean
    al APK; solo `traccar-ingest` puede ingresar posiciones y eventos.

## Requisitos

- Docker Engine con Docker Compose v2.
- Un proyecto Supabase con las migraciones aplicadas y la Edge Function
  `traccar-ingest` desplegada.
- Acceso al servidor/VPS donde correrá Traccar y, para dispositivos reales, una
  IP o dominio público y los puertos de protocolo permitidos en firewall.

## 1. Preparar Supabase

Aplicar las migraciones (incluye `ingest_mode`, metadatos de Traccar y la
deduplicación de posiciones/alertas):

```bash
supabase db push
```

Configurar un secreto largo y aleatorio (por ejemplo `openssl rand -hex 32`) y
desplegar la función:

```bash
supabase secrets set TRACCAR_INGEST_SECRET=<secreto-largo-aleatorio>
supabase functions deploy traccar-ingest
```

La función se despliega con `verify_jwt = false` (definido en
`supabase/config.toml`) porque Traccar no tiene sesión de Supabase. La
autenticación es el header `X-Traccar-Token`, que debe coincidir exactamente
con `TRACCAR_INGEST_SECRET`.

## 2. Levantar Traccar localmente

Genera el `.env` con secretos aleatorios y permisos `600`:

```bash
cd deploy/traccar

# URL local de Supabase vista desde el contenedor:
./init-env.sh --local

# O URL pública de producción:
# ./init-env.sh --ingest-url https://<project-ref>.supabase.co/functions/v1/traccar-ingest

docker compose up -d
docker compose ps
curl http://localhost:8082/api/health
```

- Web/API: `http://localhost:8082`.
- **No asumas credenciales `admin/admin`**: en Traccar 6.18.1 una base nueva
  arranca sin usuarios. Antes de exponer el puerto, crea el primer
  administrador con `POST /api/users` (en una instalación sin usuarios ese
  primer alta se marca como administrador) o mediante un
  `WEB_SERVICE_ACCOUNT_TOKEN` temporal en un override de Compose. Cambia la
  contraseña y retira cualquier token de bootstrap.
- El stack incluye PostgreSQL 17 con volumen persistente `traccar-db` y logs en
  `traccar-logs`.
- Para Supabase local, `TRACCAR_INGEST_URL` es
  `http://host.docker.internal:54321/functions/v1/traccar-ingest`; el compose
  añade `host.docker.internal` para Linux. En este entorno local el puerto de
  Supabase publicado por Docker sí es alcanzable; puertos nativos del host
  pueden estar bloqueados por firewall.
- El stack publica los rangos `5000-5500` TCP y UDP, que cubren los protocolos
  de rastreadores de Traccar. Verifica en la documentación de Traccar el puerto
  exacto de tu modelo de rastreador y limita el firewall a lo necesario.

Para desarrollo local con Supabase, añade también el mismo secreto en
`supabase/functions/.env` antes de `supabase start`:

```text
TRACCAR_INGEST_SECRET=<mismo-secreto-que-deploy-traccar-.env>
```

En CI/pruebas locales, `supabase start` necesita una base limpia y las
migraciones se aplican con `supabase db reset` (el seed está desactivado en
`supabase/config.toml` porque el repositorio no incluye `supabase/seed.sql`).

## 3. Registrar dispositivos existentes

Los dispositivos creados por el panel/APK ya tienen un `id` en
`public.devices`. El script crea en Traccar los que falten usando ese `id` como
`uniqueId`. Por defecto solo muestra el plan (dry-run):

```bash
cd gps-dashboard
TRACCAR_URL=http://localhost:8082 \
TRACCAR_ADMIN_USER=admin \
TRACCAR_ADMIN_PASSWORD=<password-admin> \
SUPABASE_URL=<url-supabase> \
SUPABASE_SERVICE_ROLE_KEY=<service-role> \
npm run traccar:sync-devices

# Aplicar los cambios:
# ... npm run traccar:sync-devices -- --apply
```

El script no modifica dispositivos inactivos/revocados ni borra nada. Los
dispositivos nuevos también pueden darse de alta desde la interfaz de Traccar
respetando `uniqueId = devices.id`. Este script **no** cambia `ingest_mode` ni
asigna vehículos automáticamente.

## 4. Cutover por dispositivo (Android -> Traccar)

Antes de marcar un dispositivo como `traccar`, debe existir en Traccar con el
mismo `uniqueId`. El script de cutover es dry-run por defecto, exige indicar
dispositivo(s) o `--all` explícito y permite rollback:

```bash
cd gps-dashboard
export TRACCAR_URL=http://localhost:8082
export TRACCAR_ADMIN_USER=admin
export TRACCAR_ADMIN_PASSWORD=<password-admin>
export SUPABASE_URL=<url-supabase>
export SUPABASE_SERVICE_ROLE_KEY=<service-role>

# Revisar el plan de un dispositivo:
npm run traccar:cutover -- <device-id>

# Aplicar:
npm run traccar:cutover -- <device-id> --apply

# Cortar todos los dispositivos activos (solo cuando estén registrados y verificados):
npm run traccar:cutover -- --all --apply

# Rollback de un dispositivo a la ingesta Android:
npm run traccar:cutover -- <device-id> --rollback --apply
```

Recomendación operativa: primero registra en Traccar, configura el rastreador
físico/APK y verifica que llegan posiciones; después ejecuta el cutover. Hazlo
dispositivo por dispositivo, no en bloque hasta validar staging/producción.

### Contrato de la Edge Function

- `200` con `kind: "position"` o `kind: "alert"`: aceptado y persistido.
- `200` con `ignored: true`: dispositivo inactivo/revocado, posición
  `valid: false` o evento no alertable; Traccar no reintenta.
- `401`: `X-Traccar-Token` ausente o incorrecto.
- `400`: payload malformado, coordenadas inválidas o evento alertable sin id.
- `404` con `error: "device_not_registered"`: el `uniqueId` no existe en
  `public.devices`.
- `409` con `error: "device_not_cutover"`: el dispositivo sigue en
  `ingest_mode='android'`. Se devuelve `409` a propósito para que Traccar
  reintente la posición en lugar de perderla en silencio mientras se completa
  el cutover.
- `500`: error de base de datos; Traccar reintenta posiciones según
  `FORWARD_RETRY_*`.

Los eventos de Traccar (geocercas, exceso de velocidad, alarma, combustible,
conexión/desconexión, mantenimiento) se insertan en `alerts` con
`traccar_event_id`; los reintentos no duplican alertas. **Importante:** el
reenvío de eventos de Traccar no tiene reintentos equivalentes a los de
posiciones; un `409`/`404` en un evento puede hacer que ese evento se pierda.
Por eso el cutover debe completarse antes de que el dispositivo empiece a
generar eventos en Traccar, y hay que revisar los logs de Traccar al migrar.

## 5. Verificar la ingesta real

Con el stack arriba:

1. Crea el dispositivo en Traccar con `uniqueId = devices.id` (o ejecuta
   `traccar:sync-devices --apply`).
2. Configura el dispositivo/rastreador para enviar al dominio/IP y puerto de su
   protocolo. Para la prueba local se usó el protocolo OsmAnd en el puerto
   `5055` (TCP), enviando `id`, `lat`, `lon`, `speed` en nudos, `batt`,
   `accuracy`, `bearing`, `altitude` y `timestamp`.
3. Marca el dispositivo con `traccar:cutover -- <device-id> --apply`.
4. Envía una posición y espera/poll a `gps_locations` y `alerts`. El reenvío
   de Traccar es asíncrono; en la prueba local tardó más de 5 segundos, así que
   usa un poll de hasta ~15-30 s antes de declararlo fallido.

La prueba E2E local realizada con `traccar/traccar:6.18.1` + Supabase local
validó:

- Posición OsmAnd -> Traccar -> `traccar-ingest` -> `gps_locations`, con
  `speed` convertida de nudos a km/h (`10 kn -> 18.52 km/h`), batería
  actualizada en `devices` y `last_seen` actualizado.
- Geocerca circular asociada al dispositivo -> evento `geofenceEnter` ->
  `alerts` con severidad `warning` y nombre de geocerca.
- **Hallazgo real:** el payload JSON reenviado por Traccar 6.18.1 puede no
  traer un `position.id` positivo (id ausente/0). En ese caso
  `traccar-ingest` usa el `event_id` determinista
  `traccar:<uniqueId>:<fixTime>:<lat>:<lon>` y deja `traccar_position_id`
  en `NULL`; los reintentos de la misma posición siguen deduplicando.
- El evento `event.id` sí viene informado y se usa en `alerts.traccar_event_id`
  para deduplicar alertas.

En la prueba local se autenticó la API de Traccar con un
`WEB_SERVICE_ACCOUNT_TOKEN` temporal de Compose, porque `admin/admin` no
funcionó en una base nueva. No dejes ese token configurado en producción.

## 6. Producción en VPS

1. Provisiona el VPS con Docker y abre solo los puertos necesarios:
   - `8082` detrás de un reverse proxy con TLS (Caddy/Nginx); no lo expongas
     directamente a Internet sin autenticación/TLS.
   - `5000-5500/tcp` y `5000-5500/udp` (o solo los puertos de los protocolos
     que realmente usarás) para los rastreadores.
2. Copia `deploy/traccar` al servidor, ejecuta `./init-env.sh --ingest-url
   https://<project-ref>.supabase.co/functions/v1/traccar-ingest` (o crea
   `.env` con permisos `600`), revisa el `.env` y ejecuta
   `docker compose up -d`.
3. Crea el administrador inicial y restringe el acceso a la web/API.
4. Define el backup de los volúmenes `traccar-db` y `traccar-logs`.
5. Ejecuta el registro de dispositivos apuntando a la URL pública de Traccar,
   haz el cutover por dispositivo y verifica que las posiciones/eventos
   aparecen en Supabase y en el panel.

Este repositorio no aprovisiona el VPS ni conoce sus credenciales; el despliegue
real debe hacerse en el servidor con los secretos correspondientes.

## Limitaciones y pendientes conocidos

- No hay sincronización automática de geocercas Supabase -> Traccar ni de
  configuración/estado completo de dispositivos; las geocercas que deban generar
  eventos automáticos se configuran en Traccar (o se sincronizan en una fase
  posterior). Los eventos que lleguen por `traccar-ingest` ya se muestran como
  alertas.
- La asignación formal de vehículos en Traccar no se importa automáticamente;
  `traccar-ingest` usa el `vehicles` de Supabase por `device_id` (o cae a
  `device_id`/`label` si no existe vehículo).
- El stack se validó localmente con el protocolo OsmAnd simulado; falta probar
  con rastreadores físicos y en el VPS definitivo.
- No se ha ejecutado el cutover de producción: requiere credenciales y acceso
  al Supabase/VPS reales.

## Seguridad

- No subas `deploy/traccar/.env`, `supabase/functions/.env` ni claves
  `service_role` al repositorio.
- Rota `TRACCAR_INGEST_SECRET` si se filtra y actualiza a la vez Supabase y
  `deploy/traccar/.env`.
- Mantén PostgreSQL de Traccar sin puerto publicado al exterior.
- La comparación del token se hace por digest SHA-256 en tiempo constante.
