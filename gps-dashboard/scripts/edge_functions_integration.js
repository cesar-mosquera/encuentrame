/**
 * Pruebas de integración de Edge Functions contra Supabase LOCAL/EFÍMERO.
 *
 * Cubre provision-device, delete-device-user y traccar-ingest con HTTP real y
 * JWT reales:
 *   - código válido / inválido / AUTO_PROVISION
 *   - rate limiting (429 tras 5 fallos)
 *   - re-aprovisionamiento y protección anti-hijack entre organizaciones
 *   - usuario sin autorización, viewer y admin de otra organización
 *   - borrado idempotente, cascada y revocación en Auth
 *   - ingesta Traccar autenticada por X-Traccar-Token, deduplicada y con alertas
 *   - CORS, métodos y errores que no filtran secretos
 *
 * Requiere Supabase local con las funciones sirviéndose:
 *   SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY,
 *   PROVISION_SECRET, TRACCAR_INGEST_SECRET, ALLOWED_ORIGIN
 *
 * La prueba de rate limit descubre la clave de IP que la propia función
 * persistió; no impone una IP por cabecera. La lógica de confianza en
 * X-Forwarded-For está cubierta por scripts/client_ip.test.js.
 *
 * Uso:
 *   node scripts/edge_functions_integration.js
 */

import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';

const SUPABASE_URL = process.env.SUPABASE_URL;
const ANON_KEY = process.env.SUPABASE_ANON_KEY;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const PROVISION_SECRET = process.env.PROVISION_SECRET;
const TRACCAR_INGEST_SECRET = process.env.TRACCAR_INGEST_SECRET;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN;

if (
  !SUPABASE_URL ||
  !ANON_KEY ||
  !SERVICE_KEY ||
  !PROVISION_SECRET ||
  !TRACCAR_INGEST_SECRET ||
  !ALLOWED_ORIGIN
) {
  console.error(
    '❌ Faltan variables: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, PROVISION_SECRET, TRACCAR_INGEST_SECRET y ALLOWED_ORIGIN son obligatorias.'
  );
  process.exit(1);
}

if (/supabase\.co/i.test(SUPABASE_URL) && !/127\.0\.0\.1|localhost/i.test(SUPABASE_URL)) {
  console.error(
    `❌ DENEGADO: estas pruebas crean y borran datos. Solo pueden apuntar a Supabase local/efímero, no a "${SUPABASE_URL}".`
  );
  process.exit(1);
}

const FUNCTIONS_URL = `${SUPABASE_URL.replace(/\/$/, '')}/functions/v1`;
const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient(SUPABASE_URL, SERVICE_KEY, opts);

const results = [];
let passed = 0;
let failed = 0;

function record(name, ok, detail = '') {
  if (ok) {
    passed += 1;
    results.push(`PASS  ${name}`);
  } else {
    failed += 1;
    results.push(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// Los errores de Supabase nombran tablas, columnas y constraints. En endpoints
// públicos (provision-device) eso es información gratuita del esquema y los
// secretos de service_role nunca deben aparecer en una respuesta HTTP.
function leaksSensitiveData(text) {
  return (
    text.includes(PROVISION_SECRET) ||
    text.includes(TRACCAR_INGEST_SECRET) ||
    text.includes(SERVICE_KEY) ||
    /service_role/i.test(text) ||
    /(organizations|device_registry|provision_rate_limits|auth\.users)/i.test(text)
  );
}

const runId = randomUUID().slice(0, 8);
const password = `Edge-${randomUUID()}`;
const codeA = `code-a-${runId}`;
const codeB = `code-b-${runId}`;

async function invoke(fn, { method = 'POST', body, origin, token, headers: extraHeaders } = {}) {
  const headers = { apikey: ANON_KEY };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (origin) headers.Origin = origin;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (extraHeaders) Object.assign(headers, extraHeaders);

  const response = await fetch(`${FUNCTIONS_URL}/${fn}`, {
    method,
    headers,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });

  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Respuesta no JSON (p. ej. OPTIONS).
  }
  return { status: response.status, headers: response.headers, text, json };
}

async function traccarIngest(body, { token = TRACCAR_INGEST_SECRET, headers = {} } = {}) {
  return invoke('traccar-ingest', {
    body,
    headers: {
      ...(token ? { 'X-Traccar-Token': token } : {}),
      ...headers,
    },
  });
}

async function resetRateLimits() {
  await admin.from('provision_rate_limits').delete().neq('key', '__none__');
}

// La IP la decide la función (peer real o cabecera de proxy de confianza), no
// la prueba. En vez de imponer una IP desde el cliente, se descubre la clave
// que la propia función persistió y se manipula esa misma clave.
async function findIpRateLimitKey() {
  const { data } = await admin
    .from('provision_rate_limits')
    .select('key')
    .like('key', 'ip:%')
    .limit(1);
  return data?.[0]?.key ?? null;
}

async function createUser(label, role, orgId) {
  const email = `edge-${label}-${runId}@example.test`;
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  if (error) throw new Error(`createUser(${label}): ${error.message}`);

  if (orgId) {
    const { error: profileError } = await admin.from('profiles').insert({
      user_id: data.user.id,
      organization_id: orgId,
      full_name: `Edge ${role}`,
      role,
    });
    if (profileError) throw new Error(`profile(${label}): ${profileError.message}`);
  }
  return { id: data.user.id, email };
}

async function signInToken(email) {
  const client = createClient(SUPABASE_URL, ANON_KEY, opts);
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error) throw new Error(`signIn(${email}): ${error.message}`);
  return data.session.access_token;
}

async function createOrg(label, code) {
  const { data, error } = await admin
    .from('organizations')
    .insert({ name: `Edge ${label} ${runId}`, activation_code: code })
    .select()
    .single();
  if (error) throw new Error(`createOrg(${label}): ${error.message}`);
  return data.id;
}

async function provision(deviceId, code = codeA) {
  return invoke('provision-device', {
    body: {
      deviceId,
      activationCode: code,
      platform: 'android',
      model: 'Test Model',
      appVersion: '9.9.9',
      battery: 77,
      label: 'Test Device',
    },
  });
}

async function getDevice(deviceId) {
  const { data } = await admin
    .from('devices')
    .select('id, auth_user_id, organization_id, status, deletion_pending')
    .eq('id', deviceId)
    .maybeSingle();
  return data;
}

async function authUserExists(userId) {
  if (!userId) return false;
  const { data, error } = await admin.auth.admin.getUserById(userId);
  return !error && Boolean(data?.user);
}

async function deleteDevice(deviceId, token) {
  return invoke('delete-device-user', { body: { device_id: deviceId }, token });
}

async function run() {
  console.log(`\nEdge Functions integration (run ${runId}) contra ${SUPABASE_URL}\n`);
  await resetRateLimits();

  const orgA = await createOrg('A', codeA);
  const orgB = await createOrg('B', codeB);

  const ownerA = await createUser('owner-a', 'owner', orgA);
  const viewerA = await createUser('viewer-a', 'viewer', orgA);
  const ownerB = await createUser('owner-b', 'owner', orgB);

  const tokenA = await signInToken(ownerA.email);
  const tokenViewer = await signInToken(viewerA.email);
  const tokenB = await signInToken(ownerB.email);

  // ---- provision-device: contrato HTTP -------------------------------------
  {
    const r = await invoke('provision-device', { method: 'GET' });
    record('provision: GET rechazado con 405', r.status === 405, `status ${r.status}`);
  }

  {
    const r = await invoke('provision-device', {
      body: 'no-es-json',
    });
    record('provision: JSON inválido devuelve 400', r.status === 400, `status ${r.status}`);
  }

  {
    const r = await invoke('provision-device', { body: [1, 2, 3] });
    record('provision: cuerpo JSON no-objeto devuelve 400', r.status === 400, `status ${r.status}`);
  }

  {
    const r = await invoke('provision-device', { body: { activationCode: codeA } });
    record('provision: deviceId ausente devuelve 400', r.status === 400, `status ${r.status}`);
  }

  {
    const r = await invoke('provision-device', {
      body: { deviceId: 'bad id!', activationCode: codeA },
    });
    record('provision: deviceId inválido devuelve 400', r.status === 400, `status ${r.status}`);
  }

  // El Kong local del CLI normaliza/sobrescribe Access-Control-Allow-Origin a
  // "*", así que a través del gateway no se puede observar el valor que pone la
  // función. Lo que sí se puede comprobar es que un origen ajeno no se refleja.
  // El comportamiento exacto de corsHeaders se cubre en pruebas unitarias.
  {
    const r = await invoke('provision-device', { origin: ALLOWED_ORIGIN, method: 'OPTIONS' });
    const acao = r.headers.get('access-control-allow-origin');
    record(
      'provision: OPTIONS responde 200 con cabecera CORS',
      r.status === 200 && Boolean(acao),
      `status ${r.status}, ACAO ${acao}`
    );
  }

  {
    const r = await invoke('provision-device', {
      origin: 'https://evil.example',
      method: 'OPTIONS',
    });
    const acao = r.headers.get('access-control-allow-origin');
    record(
      'provision: un origen no permitido no se refleja en ACAO',
      acao !== 'https://evil.example',
      `ACAO ${acao}`
    );
  }

  // ---- provision-device: autorización del código ---------------------------
  await resetRateLimits();
  {
    const r = await invoke('provision-device', {
      body: { deviceId: `edge-bad-${runId}`, activationCode: 'codigo-invalido' },
    });
    record('provision: código inválido devuelve 403', r.status === 403, `status ${r.status}`);
    record(
      'provision: código inválido no filtra secretos, service_role ni esquema',
      !leaksSensitiveData(r.text),
      r.text
    );
  }

  await resetRateLimits();
  {
    const r = await invoke('provision-device', {
      body: { deviceId: `edge-auto-${runId}`, activationCode: 'AUTO_PROVISION' },
    });
    record('provision: AUTO_PROVISION rechazado por defecto (403)', r.status === 403, `status ${r.status}`);
  }

  // ---- provision-device: alta válida --------------------------------------
  await resetRateLimits();
  const deviceA = `edge-dev-a-${runId}`;
  let provisioned;
  {
    const r = await provision(deviceA, codeA);
    provisioned = r.json;
    record(
      'provision: código de organización válido devuelve 200 con credenciales',
      r.status === 200 && r.json?.ok === true && Boolean(r.json?.email) && Boolean(r.json?.password),
      `status ${r.status} ${r.text}`
    );
    record(
      'provision: la respuesta de éxito tampoco filtra secretos ni esquema',
      !leaksSensitiveData(r.text),
      r.text
    );
  }

  {
    const device = await getDevice(deviceA);
    const { data: vehicle } = await admin
      .from('vehicles')
      .select('id, organization_id')
      .eq('id', deviceA)
      .maybeSingle();
    const { data: registry } = await admin
      .from('device_registry')
      .select('device_id, organization_id')
      .eq('device_id', deviceA)
      .maybeSingle();
    record(
      'provision: crea device activo, vehicle y device_registry en la organización',
      device?.organization_id === orgA &&
        device?.status === 'active' &&
        vehicle?.organization_id === orgA &&
        registry?.organization_id === orgA,
      JSON.stringify({ device, vehicle, registry })
    );
  }

  {
    const deviceClient = createClient(SUPABASE_URL, ANON_KEY, opts);
    const { error: loginError } = await deviceClient.auth.signInWithPassword({
      email: provisioned.email,
      password: provisioned.password,
    });
    const { error: insertError } = await deviceClient.from('gps_locations').insert({
      device_id: deviceA,
      latitude: -0.18,
      longitude: -78.48,
      event_id: `edge-evt-${runId}`,
    });
    record(
      'provision: las credenciales devueltas permiten escribir posiciones (RLS)',
      !loginError && !insertError,
      loginError?.message || insertError?.message
    );
  }

  // ---- traccar-ingest -------------------------------------------------------
  const traccarDeviceId = `edge-traccar-${runId}`;
  {
    const r = await traccarIngest(
      { device: { uniqueId: traccarDeviceId }, position: { id: 990001, latitude: 0, longitude: 0 } },
      { token: null }
    );
    record(
      'traccar: sin X-Traccar-Token devuelve 401',
      r.status === 401 && !leaksSensitiveData(r.text),
      `status ${r.status} ${r.text}`
    );
  }

  {
    const r = await traccarIngest(
      { device: { uniqueId: traccarDeviceId }, position: { id: 990001, latitude: 0, longitude: 0 } },
      { token: 'token-incorrecto' }
    );
    record(
      'traccar: token incorrecto devuelve 401 sin filtrar secretos',
      r.status === 401 && !leaksSensitiveData(r.text),
      `status ${r.status} ${r.text}`
    );
  }

  {
    const r = await invoke('traccar-ingest', {
      method: 'GET',
      headers: { 'X-Traccar-Token': TRACCAR_INGEST_SECRET },
    });
    record('traccar: GET rechazado con 405', r.status === 405, `status ${r.status}`);
  }

  {
    const r = await traccarIngest('no-es-json');
    record('traccar: JSON inválido devuelve 400', r.status === 400, `status ${r.status} ${r.text}`);
  }

  let traccarProvisioned;
  {
    const r = await provision(traccarDeviceId, codeA);
    traccarProvisioned = r.json;
    record(
      'traccar: dispositivo de prueba provisionado',
      r.status === 200 && Boolean(r.json?.email) && Boolean(r.json?.password),
      `status ${r.status}`
    );
  }

  const positionPayload = {
    device: { uniqueId: traccarDeviceId, name: 'Traccar Device' },
    position: {
      id: 991001,
      fixTime: '2026-12-22T12:00:00.000Z',
      latitude: -0.1807,
      longitude: -78.4678,
      altitude: 2850,
      speed: 10,
      course: 45,
      accuracy: 5,
      valid: true,
      attributes: { batteryLevel: 88 },
    },
  };

  {
    const r = await traccarIngest(positionPayload);
    record(
      'traccar: dispositivo aún en ingest_mode=android devuelve 409 device_not_cutover',
      r.status === 409 && r.json?.error === 'device_not_cutover',
      `status ${r.status} ${r.text}`
    );
  }

  {
    const { data, error } = await admin
      .from('devices')
      .update({ ingest_mode: 'traccar' })
      .eq('id', traccarDeviceId)
      .select('ingest_mode')
      .maybeSingle();
    record(
      'traccar: service_role puede marcar ingest_mode=traccar',
      !error && data?.ingest_mode === 'traccar',
      error?.message ?? JSON.stringify(data)
    );
  }

  {
    const deviceClient = createClient(SUPABASE_URL, ANON_KEY, opts);
    const { error: loginError } = await deviceClient.auth.signInWithPassword({
      email: traccarProvisioned.email,
      password: traccarProvisioned.password,
    });
    const { error: insertError } = await deviceClient.from('gps_locations').insert({
      device_id: traccarDeviceId,
      latitude: -0.19,
      longitude: -78.49,
      event_id: `edge-traccar-android-after-cutover-${runId}`,
    });
    const { error: telemetryError } = await deviceClient.rpc('update_device_telemetry', {
      p_device_id: traccarDeviceId,
      p_battery: 42,
    });
    record(
      'traccar: tras el cutover el APK no puede insertar posiciones ni actualizar telemetría',
      !loginError && Boolean(insertError) && Boolean(telemetryError),
      JSON.stringify({
        loginError: loginError?.message,
        insertError: insertError?.message,
        telemetryError: telemetryError?.message,
      })
    );
  }

  {
    const r = await traccarIngest(positionPayload);
    const { data: row } = await admin
      .from('gps_locations')
      .select('device_id, organization_id, event_id, ingest_source, traccar_position_id, latitude, longitude, speed, accuracy, altitude, bearing, timestamp')
      .eq('device_id', traccarDeviceId)
      .eq('event_id', 'traccar:991001')
      .maybeSingle();
    const { data: device } = await admin
      .from('devices')
      .select('last_seen, battery')
      .eq('id', traccarDeviceId)
      .maybeSingle();
    const { data: vehicle } = await admin
      .from('vehicles')
      .select('speed, battery, last_update')
      .eq('id', traccarDeviceId)
      .maybeSingle();
    record(
      'traccar: posición válida se persiste en gps_locations con mapeo y origen',
      r.status === 200 &&
        r.json?.kind === 'position' &&
        row?.organization_id === orgA &&
        row?.ingest_source === 'traccar' &&
        row?.traccar_position_id === 991001 &&
        row?.speed === 18.52 &&
        row?.accuracy === 5 &&
        row?.altitude === 2850 &&
        row?.bearing === 45 &&
        Date.parse(row?.timestamp) === Date.parse('2026-12-22T12:00:00.000Z') &&
        !leaksSensitiveData(r.text),
      JSON.stringify({ status: r.status, json: r.json, row })
    );
    record(
      'traccar: posición actualiza last_seen, battery, velocidad y last_update',
      Boolean(device?.last_seen) &&
        device?.battery === 88 &&
        vehicle?.speed === 18.52 &&
        vehicle?.battery === 88 &&
        Boolean(vehicle?.last_update),
      JSON.stringify({ device, vehicle })
    );
  }

  {
    const r = await traccarIngest(positionPayload);
    const { data: rows } = await admin
      .from('gps_locations')
      .select('id')
      .eq('device_id', traccarDeviceId)
      .eq('event_id', 'traccar:991001');
    record(
      'traccar: reintento de la misma posición no duplica gps_locations',
      r.status === 200 && rows?.length === 1,
      `status ${r.status}, filas=${rows?.length}`
    );
  }

  {
    const r = await traccarIngest({
      ...positionPayload,
      position: { ...positionPayload.position, id: 991003, latitude: 95 },
    });
    record('traccar: coordenadas inválidas devuelven 400', r.status === 400, `status ${r.status} ${r.text}`);
  }

  {
    const r = await traccarIngest({
      ...positionPayload,
      device: { uniqueId: `edge-traccar-unknown-${runId}` },
      position: { ...positionPayload.position, id: 991004 },
    });
    record(
      'traccar: dispositivo no registrado devuelve 404 para forzar reintento/registro',
      r.status === 404 && r.json?.error === 'device_not_registered',
      `status ${r.status} ${r.text}`
    );
  }

  const eventPayload = {
    device: { uniqueId: traccarDeviceId, name: 'Traccar Device' },
    position: {
      id: 991002,
      fixTime: '2026-12-22T12:01:00.000Z',
      latitude: -0.1807,
      longitude: -78.4678,
      speed: 5,
      attributes: { batteryLevel: 80 },
    },
    event: {
      id: 771001,
      type: 'geofenceEnter',
      eventTime: '2026-12-22T12:01:00.000Z',
      deviceId: 1,
      positionId: 991002,
      geofenceId: 7,
      attributes: {},
    },
    geofence: { id: 7, name: 'Zona Quito' },
  };

  {
    const r = await traccarIngest(eventPayload);
    const { data: alert } = await admin
      .from('alerts')
      .select('organization_id, vehicle_id, plate, severity, title, description, location_name, lat, lng, speed, battery, timestamp, traccar_event_id')
      .eq('traccar_event_id', 771001)
      .maybeSingle();
    record(
      'traccar: geofenceEnter crea alerta con organización, vehículo y geocerca',
      r.status === 200 &&
        r.json?.kind === 'alert' &&
        alert?.organization_id === orgA &&
        alert?.vehicle_id === traccarDeviceId &&
        alert?.severity === 'warning' &&
        alert?.title === 'Entrada a geocerca' &&
        alert?.description === 'El dispositivo entró en la geocerca Zona Quito.' &&
        alert?.location_name === 'Zona Quito' &&
        alert?.lat === -0.1807 &&
        alert?.lng === -78.4678 &&
        alert?.speed === 9.26 &&
        alert?.battery === 80 &&
        alert?.traccar_event_id === 771001 &&
        !leaksSensitiveData(r.text),
      JSON.stringify({ status: r.status, json: r.json, alert })
    );
  }

  {
    const r = await traccarIngest(eventPayload);
    const { data: alerts } = await admin
      .from('alerts')
      .select('id')
      .eq('traccar_event_id', 771001);
    record(
      'traccar: reintento del mismo evento no duplica alerts',
      r.status === 200 && alerts?.length === 1,
      `status ${r.status}, filas=${alerts?.length}`
    );
  }

  {
    const r = await traccarIngest({
      ...eventPayload,
      event: { ...eventPayload.event, id: 771002, type: 'deviceMoving' },
    });
    record(
      'traccar: evento no alertable se ignora con 200',
      r.status === 200 && r.json?.ignored === true && r.json?.reason === 'event_not_alerted',
      `status ${r.status} ${r.text}`
    );
  }

  // ---- provision-device: anti-hijack y re-aprovisionamiento ---------------
  await resetRateLimits();
  {
    const r = await provision(deviceA, codeA);
    record(
      'provision: re-aprovisionar dispositivo activo se rechaza (403)',
      r.status === 403,
      `status ${r.status} ${r.text}`
    );
  }

  await resetRateLimits();
  {
    const foreignDevice = `edge-foreign-${runId}`;
    await admin.from('devices').insert({
      id: foreignDevice,
      organization_id: orgB,
      status: 'active',
    });
    const r = await provision(foreignDevice, codeA);
    record(
      'provision: un código de A no puede reclamar un device de B (403)',
      r.status === 403,
      `status ${r.status} ${r.text}`
    );
  }

  // ---- provision-device: rate limiting ------------------------------------
  await resetRateLimits();
  {
    const statuses = [];
    for (let i = 0; i < 5; i += 1) {
      const r = await invoke('provision-device', {
        body: { deviceId: `edge-rate-${i}-${runId}`, activationCode: 'codigo-invalido' },
      });
      statuses.push(r.status);
    }
    const sixth = await invoke('provision-device', {
      body: { deviceId: `edge-rate-6-${runId}`, activationCode: 'codigo-invalido' },
    });
    record(
      'provision: tras 5 fallos devuelve 429',
      statuses.every((s) => s === 403) && sixth.status === 429,
      `fallos [${statuses.join(',')}], sexto ${sixth.status}`
    );
  }
  await resetRateLimits();

  // ---- provision-device: la ventana de rate limit también expira -----------
  // No hay TTL en organizations.activation_code, así que "código expirado" se
  // valida aquí sobre el único estado que caduca de verdad: provision_rate_limits.
  await resetRateLimits();
  {
    await invoke('provision-device', {
      body: { deviceId: `edge-probe-${runId}`, activationCode: `probe-${runId}` },
    });
    const ipKey = await findIpRateLimitKey();
    record(
      'provision: el rate limit persiste una clave de IP en base de datos',
      Boolean(ipKey) && ipKey.startsWith('ip:'),
      `clave ${ipKey}`
    );

    if (!ipKey) throw new Error('No se pudo descubrir la clave de IP del rate limit');

    await admin.from('provision_rate_limits').upsert({
      key: ipKey,
      attempts: 5,
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    });
    const r = await invoke('provision-device', {
      body: { deviceId: `edge-expired-${runId}`, activationCode: `expired-${runId}` },
    });
    record(
      'provision: una ventana de rate limit expirada no bloquea (403, no 429)',
      r.status === 403,
      `status ${r.status} ${r.text}`
    );

    await admin.from('provision_rate_limits').upsert({
      key: ipKey,
      attempts: 5,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    const blocked = await invoke('provision-device', {
      body: { deviceId: `edge-expired-2-${runId}`, activationCode: `expired-2-${runId}` },
    });
    record(
      'provision: una ventana de rate limit vigente sí bloquea (429)',
      blocked.status === 429,
      `status ${blocked.status} ${blocked.text}`
    );
  }
  await resetRateLimits();

  // ---- delete-device-user: autorización -----------------------------------
  const cleanupDevice = `edge-del-${runId}`;
  const cleanupProvision = await provision(cleanupDevice, codeA);
  record('delete: dispositivo de prueba provisionado', cleanupProvision.status === 200, `status ${cleanupProvision.status}`);
  const cleanupDeviceRow = await getDevice(cleanupDevice);
  const cleanupAuthId = cleanupDeviceRow?.auth_user_id;

  // Guardar el token del dispositivo ANTES de revocarlo: así se demuestra que
  // un token todavía no expirado deja de poder escribir tras la baja.
  let cleanupDeviceToken = null;
  {
    const deviceSession = createClient(SUPABASE_URL, ANON_KEY, opts);
    const { data, error } = await deviceSession.auth.signInWithPassword({
      email: cleanupProvision.json?.email,
      password: cleanupProvision.json?.password,
    });
    if (error) throw new Error(`login device cleanup: ${error.message}`);
    cleanupDeviceToken = data.session.access_token;
  }

  {
    const r = await invoke('delete-device-user', { body: { device_id: cleanupDevice } });
    record('delete: sin Authorization devuelve 401', r.status === 401, `status ${r.status}`);
  }

  {
    const r = await invoke('delete-device-user', {
      body: { device_id: cleanupDevice },
      token: 'token-invalido',
    });
    record('delete: token inválido devuelve 401', r.status === 401, `status ${r.status}`);
  }

  {
    const r = await deleteDevice(cleanupDevice, tokenViewer);
    record('delete: viewer no autorizado devuelve 403', r.status === 403, `status ${r.status} ${r.text}`);
  }

  {
    const r = await deleteDevice(cleanupDevice, tokenB);
    record(
      'delete: admin de otra organización devuelve 403',
      r.status === 403,
      `status ${r.status} ${r.text}`
    );
  }

  {
    const r = await invoke('delete-device-user', {
      body: { device_id: cleanupDevice },
      token: tokenA,
    });
    record('delete: admin de la organización devuelve 200', r.status === 200, `status ${r.status} ${r.text}`);
    record(
      'delete: la respuesta de éxito no filtra secretos ni esquema',
      !leaksSensitiveData(r.text),
      r.text
    );
  }

  {
    const device = await getDevice(cleanupDevice);
    const { data: vehicle } = await admin
      .from('vehicles')
      .select('id')
      .eq('id', cleanupDevice)
      .maybeSingle();
    const { data: registry } = await admin
      .from('device_registry')
      .select('device_id')
      .eq('device_id', cleanupDevice)
      .maybeSingle();
    record(
      'delete: device inactivo, auth_user_id nulo y vehicle/registry eliminados',
      device?.status === 'inactive' &&
        device?.auth_user_id === null &&
        device?.deletion_pending === false &&
        !vehicle &&
        !registry,
      JSON.stringify({ device, vehicle, registry })
    );
    record(
      'delete: el usuario de Auth fue revocado y eliminado',
      cleanupAuthId ? !(await authUserExists(cleanupAuthId)) : false,
      `auth_user_id ${cleanupAuthId}`
    );
  }

  {
    // El token del dispositivo no había expirado cuando se revocó: el rechazo
    // tiene que venir de la baja real (Auth + status inactivo), no de su TTL.
    const eventId = `edge-after-delete-${runId}`;
    const response = await fetch(`${SUPABASE_URL.replace(/\/$/, '')}/rest/v1/gps_locations`, {
      method: 'POST',
      headers: {
        apikey: ANON_KEY,
        Authorization: `Bearer ${cleanupDeviceToken}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation',
      },
      body: JSON.stringify({
        device_id: cleanupDevice,
        latitude: -0.22,
        longitude: -78.52,
        event_id: eventId,
      }),
    });
    const { data: persisted } = await admin
      .from('gps_locations')
      .select('id')
      .eq('device_id', cleanupDevice)
      .eq('event_id', eventId)
      .maybeSingle();
    record(
      'delete: token de dispositivo aún vigente no escribe posiciones tras la baja',
      !response.ok && !persisted,
      `HTTP ${response.status}, persistida=${Boolean(persisted)}`
    );
  }

  {
    const r = await deleteDevice(cleanupDevice, tokenA);
    record('delete: segunda llamada es idempotente (200)', r.status === 200, `status ${r.status} ${r.text}`);
  }

  // ---- delete-device-user: cuerpo y método --------------------------------
  {
    const r = await invoke('delete-device-user', { body: {}, token: tokenA });
    record('delete: sin identificadores devuelve 400', r.status === 400, `status ${r.status}`);
  }

  {
    const r = await invoke('delete-device-user', { body: 'no-es-json', token: tokenA });
    record('delete: JSON inválido devuelve 400', r.status === 400, `status ${r.status}`);
  }

  {
    const r = await invoke('delete-device-user', { method: 'GET', token: tokenA });
    record('delete: GET rechazado con 405', r.status === 405, `status ${r.status}`);
  }

  // ---- delete-device-user: cruce de organización -------------------------
  // Un auth_user_id que no pertenece a ningún dispositivo devuelve 404, no
  // 403: para probar el cruce de tenant hace falta un usuario de dispositivo
  // real de la organización B.
  {
    const deviceB = `edge-dev-b-${runId}`;
    const vehicleB = `edge-veh-b-${runId}`;
    const deviceBEmail = `edge-device-b-${runId}@example.test`;

    const { data: deviceBUser, error: deviceBUserError } = await admin.auth.admin.createUser({
      email: deviceBEmail,
      password,
      email_confirm: true,
      app_metadata: { role: 'device', device_id: deviceB },
    });
    if (deviceBUserError) throw new Error(`deviceB user: ${deviceBUserError.message}`);

    await admin.from('devices').insert({
      id: deviceB,
      organization_id: orgB,
      auth_user_id: deviceBUser.user.id,
      status: 'active',
    });
    await admin.from('vehicles').insert({
      id: vehicleB,
      device_id: deviceB,
      organization_id: orgB,
      name: 'Vehicle B',
      status: 'active',
    });

    const byVehicle = await invoke('delete-device-user', {
      body: { vehicle_id: vehicleB },
      token: tokenA,
    });
    record(
      'delete: admin de A no puede borrar un vehicle_id de B (403)',
      byVehicle.status === 403,
      `status ${byVehicle.status} ${byVehicle.text}`
    );
    record(
      'delete: el 403 de cruce de organización no filtra secretos ni esquema',
      !leaksSensitiveData(byVehicle.text),
      byVehicle.text
    );

    const byAuth = await invoke('delete-device-user', {
      body: { auth_user_id: deviceBUser.user.id },
      token: tokenA,
    });
    record(
      'delete: auth_user_id de un dispositivo de otra organización devuelve 403',
      byAuth.status === 403,
      `status ${byAuth.status} ${byAuth.text}`
    );

    const byDevice = await invoke('delete-device-user', {
      body: { device_id: deviceB },
      token: tokenA,
    });
    record(
      'delete: device_id de otra organización devuelve 403',
      byDevice.status === 403,
      `status ${byDevice.status} ${byDevice.text}`
    );

    const byDeviceAndAuth = await invoke('delete-device-user', {
      body: { device_id: deviceB, auth_user_id: deviceBUser.user.id },
      token: tokenA,
    });
    record(
      'delete: device_id + auth_user_id de otra organización devuelve 403',
      byDeviceAndAuth.status === 403,
      `status ${byDeviceAndAuth.status} ${byDeviceAndAuth.text}`
    );

    // C-01: un vehículo sin dispositivo no puede usarse como puerta para
    // borrar una cuenta Auth arbitraria.
    const emptyVehicleA = `edge-empty-veh-a-${runId}`;
    const { error: emptyVehicleAError } = await admin.from('vehicles').insert({
      id: emptyVehicleA,
      device_id: null,
      organization_id: orgA,
      name: 'Empty vehicle A',
      status: 'active',
    });
    if (emptyVehicleAError) throw new Error(`emptyVehicleA: ${emptyVehicleAError.message}`);

    const byEmptyVehicle = await invoke('delete-device-user', {
      body: { vehicle_id: emptyVehicleA, auth_user_id: ownerB.id },
      token: tokenA,
    });
    record(
      'delete: vehicle_id sin device no permite borrar un auth_user_id ajeno',
      byEmptyVehicle.status === 404,
      `status ${byEmptyVehicle.status} ${byEmptyVehicle.text}`
    );
    record(
      'delete: la cuenta Auth ajena sigue existiendo tras el intento',
      await authUserExists(ownerB.id),
      `ownerB ${ownerB.id}`
    );

    const { data: emptyVehicleAAfter } = await admin
      .from('vehicles')
      .select('id')
      .eq('id', emptyVehicleA)
      .maybeSingle();
    record(
      'delete: el vehículo sin device usado en el intento sigue existiendo',
      Boolean(emptyVehicleAAfter),
      JSON.stringify({ emptyVehicleAAfter })
    );

    // Aunque el auth_user_id sí pertenezca a un dispositivo de la organización,
    // un vehículo sin device no puede servir para borrarlo: los identificadores
    // son incoherentes y deben rechazarse.
    const { data: deviceARow } = await admin
      .from('devices')
      .select('auth_user_id')
      .eq('id', deviceA)
      .maybeSingle();
    const byEmptyVehicleSameOrg = await invoke('delete-device-user', {
      body: { vehicle_id: emptyVehicleA, auth_user_id: deviceARow?.auth_user_id },
      token: tokenA,
    });
    record(
      'delete: vehicle_id sin device + auth_user_id de la misma org devuelve 409',
      byEmptyVehicleSameOrg.status === 409,
      `status ${byEmptyVehicleSameOrg.status} ${byEmptyVehicleSameOrg.text}`
    );

    // Un vehículo sin dispositivo de OTRA organización tampoco debe ser usable.
    const emptyVehicleB = `edge-empty-veh-b-${runId}`;
    const { error: emptyVehicleBError } = await admin.from('vehicles').insert({
      id: emptyVehicleB,
      device_id: null,
      organization_id: orgB,
      name: 'Empty vehicle B',
      status: 'active',
    });
    if (emptyVehicleBError) throw new Error(`emptyVehicleB: ${emptyVehicleBError.message}`);

    const byEmptyCrossOrg = await invoke('delete-device-user', {
      body: { vehicle_id: emptyVehicleB },
      token: tokenA,
    });
    record(
      'delete: vehicle_id sin device de otra organización devuelve 403',
      byEmptyCrossOrg.status === 403,
      `status ${byEmptyCrossOrg.status} ${byEmptyCrossOrg.text}`
    );

    // El camino legítimo (borrar un vehículo propio sin dispositivo) sigue vivo.
    const deleteOwnEmpty = await invoke('delete-device-user', {
      body: { vehicle_id: emptyVehicleA },
      token: tokenA,
    });
    record(
      'delete: admin puede borrar su propio vehículo sin dispositivo',
      deleteOwnEmpty.status === 200,
      `status ${deleteOwnEmpty.status} ${deleteOwnEmpty.text}`
    );

    // B sigue intacto: ningún intento de A debe haber modificado sus filas.
    const { data: deviceBAfter } = await admin
      .from('devices')
      .select('status, auth_user_id, deletion_pending')
      .eq('id', deviceB)
      .maybeSingle();
    const { data: vehicleBAfter } = await admin
      .from('vehicles')
      .select('id')
      .eq('id', vehicleB)
      .maybeSingle();
    record(
      'delete: los intentos de A dejan intacto el dispositivo de B',
      deviceBAfter?.status === 'active' &&
        deviceBAfter?.auth_user_id === deviceBUser.user.id &&
        deviceBAfter?.deletion_pending === false &&
        Boolean(vehicleBAfter),
      JSON.stringify({ deviceBAfter, vehicleBAfter })
    );
  }

  return {
    orgIds: [orgA, orgB],
    userIds: [ownerA.id, viewerA.id, ownerB.id],
  };
}

let refs = { orgIds: [], userIds: [] };

try {
  refs = await run();
} catch (error) {
  record('Ejecución del arnés', false, error.message);
} finally {
  for (const orgId of refs.orgIds) {
    const { data } = await admin
      .from('devices')
      .select('auth_user_id')
      .eq('organization_id', orgId);
    for (const row of data ?? []) {
      if (row.auth_user_id) {
        try {
          await admin.auth.admin.deleteUser(row.auth_user_id);
        } catch {
          // limpieza best-effort
        }
      }
    }
  }
  for (const userId of refs.userIds) {
    try {
      await admin.auth.admin.deleteUser(userId);
    } catch {
      // limpieza best-effort
    }
  }
  for (const orgId of refs.orgIds) {
    await admin.from('organizations').delete().eq('id', orgId);
  }
  await resetRateLimits();
}

console.log(results.join('\n'));
console.log(`\nResultado: ${passed} PASS, ${failed} FAIL de ${passed + failed}\n`);

if (failed > 0 || passed === 0) {
  process.exit(1);
}
