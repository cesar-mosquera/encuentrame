/**
 * Pruebas de integración de RLS y aislamiento multi-tenant contra un Supabase
 * LOCAL/EFÍMERO (nunca producción).
 *
 * Demuestra, con usuarios y tokens reales (no búsquedas de texto en SQL):
 *   - La organización A no puede leer, modificar ni eliminar datos de la B.
 *   - Un viewer de A no puede escribir.
 *   - Un JWT de dispositivo solo escribe sus propias posiciones y no puede
 *     modificar su fila de devices.
 *   - Un dispositivo revocado deja de poder insertar posiciones.
 *   - Un cliente anónimo no obtiene datos.
 *
 * Requiere:
 *   SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY
 *
 * Uso:
 *   SUPABASE_URL=http://127.0.0.1:54321 \
 *   SUPABASE_ANON_KEY=<anon> \
 *   SUPABASE_SERVICE_ROLE_KEY=<service_role> \
 *   node scripts/rls_integration.js
 */

import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';

const SUPABASE_URL = process.env.SUPABASE_URL;
const ANON_KEY = process.env.SUPABASE_ANON_KEY;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !ANON_KEY || !SERVICE_KEY) {
  console.error(
    '❌ Faltan variables: SUPABASE_URL, SUPABASE_ANON_KEY y SUPABASE_SERVICE_ROLE_KEY son obligatorias.'
  );
  process.exit(1);
}

if (/supabase\.co/i.test(SUPABASE_URL) && !/127\.0\.0\.1|localhost/i.test(SUPABASE_URL)) {
  console.error(
    `❌ DENEGADO: este arnés crea y borra datos. Solo puede apuntar a Supabase local/efímero, no a "${SUPABASE_URL}".`
  );
  process.exit(1);
}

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

function ok(name, detail) {
  record(name, true, detail);
}

function fail(name, detail) {
  record(name, false, detail);
}

const runId = randomUUID().slice(0, 8);
const password = `Rls-${randomUUID()}`;

async function createUser(label, appMetadata = {}) {
  const email = `rls-${label}-${runId}@example.test`;
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    app_metadata: appMetadata,
  });
  if (error) throw new Error(`createUser(${label}): ${error.message}`);
  return { id: data.user.id, email };
}

async function createOrg(label) {
  const { data, error } = await admin
    .from('organizations')
    .insert({ name: `RLS ${label} ${runId}` })
    .select()
    .single();
  if (error) throw new Error(`createOrg(${label}): ${error.message}`);
  return data.id;
}

async function createProfile(userId, orgId, role) {
  const { error } = await admin.from('profiles').insert({
    user_id: userId,
    organization_id: orgId,
    full_name: `RLS ${role}`,
    role,
  });
  if (error) throw new Error(`createProfile(${role}): ${error.message}`);
}

async function signIn(label, email) {
  const client = createClient(SUPABASE_URL, ANON_KEY, opts);
  const { error } = await client.auth.signInWithPassword({ email, password });
  if (error) throw new Error(`signIn(${label}): ${error.message}`);
  return client;
}

function decodeJwt(token) {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
}

async function assertUserToken(client, label) {
  const {
    data: { session },
  } = await client.auth.getSession();
  const payload = decodeJwt(session.access_token);
  record(
    `${label}: opera con JWT de usuario (role=authenticated, no service_role)`,
    payload.role === 'authenticated',
    `role=${payload.role}`
  );
  return payload;
}

async function seedOrg(orgId, tag) {
  const deviceId = `dev-${tag}-${runId}`;
  const vehicleId = `veh-${tag}-${runId}`;

  const { error: deviceError } = await admin.from('devices').insert({
    id: deviceId,
    organization_id: orgId,
    status: 'active',
    label: `Device ${tag}`,
  });
  if (deviceError) throw new Error(`seed device(${tag}): ${deviceError.message}`);

  const { error: vehicleError } = await admin.from('vehicles').insert({
    id: vehicleId,
    device_id: deviceId,
    organization_id: orgId,
    name: `Vehicle ${tag}`,
    plate: `${tag.toUpperCase()}123`,
    status: 'active',
  });
  if (vehicleError) throw new Error(`seed vehicle(${tag}): ${vehicleError.message}`);

  const { error: gpsError } = await admin.from('gps_locations').insert({
    device_id: deviceId,
    latitude: -0.18,
    longitude: -78.48,
    event_id: `evt-${tag}-${runId}`,
  });
  if (gpsError) throw new Error(`seed gps(${tag}): ${gpsError.message}`);

  const { data: fence, error: fenceError } = await admin
    .from('geofences')
    .insert({ organization_id: orgId, name: `Fence ${tag}` })
    .select('id')
    .single();
  if (fenceError) throw new Error(`seed geofence(${tag}): ${fenceError.message}`);

  const { data: alert, error: alertError } = await admin
    .from('alerts')
    .insert({ organization_id: orgId, title: `Alert ${tag}`, vehicle_id: vehicleId })
    .select('id')
    .single();
  if (alertError) throw new Error(`seed alert(${tag}): ${alertError.message}`);

  return { deviceId, vehicleId, geofenceId: fence.id, alertId: alert.id };
}

async function expectOnlyOrg(client, table, orgId, label) {
  const { data, error } = await client.from(table).select('organization_id');
  if (error) {
    fail(`${label}: SELECT ${table}`, error.message);
    return;
  }
  const leaked = (data ?? []).filter((row) => row.organization_id !== orgId);
  record(
    `${label}: SELECT ${table} devuelve solo su organización`,
    leaked.length === 0 && (data ?? []).length > 0,
    leaked.length
      ? `${leaked.length} fila(s) de otra organización`
      : 'sin filas propias'
  );
}

async function expectNoWrite(client, table, column, value, rowId, label) {
  const { data, error } = await client
    .from(table)
    .update({ [column]: value })
    .eq('id', rowId)
    .select();

  if (error) {
    // RLS también puede rechazar con error; eso es un resultado seguro.
    ok(`${label}: UPDATE ${table} ajeno rechazado`, error.message);
  } else {
    record(
      `${label}: UPDATE ${table} ajeno no afecta filas`,
      (data ?? []).length === 0,
      `${(data ?? []).length} fila(s) modificada(s)`
    );
  }
}

async function expectNoDelete(client, table, rowId, label) {
  const { data, error } = await client.from(table).delete().eq('id', rowId).select();
  if (error) {
    ok(`${label}: DELETE ${table} ajeno rechazado`, error.message);
  } else {
    record(
      `${label}: DELETE ${table} ajeno no afecta filas`,
      (data ?? []).length === 0,
      `${(data ?? []).length} fila(s) borrada(s)`
    );
  }
}

async function run() {
  console.log(`\nRLS integration (run ${runId}) contra ${SUPABASE_URL}\n`);

  const userA = await createUser('owner-a');
  const userB = await createUser('owner-b');
  const userViewer = await createUser('viewer-a');

  const orgA = await createOrg('A');
  const orgB = await createOrg('B');

  await createProfile(userA.id, orgA, 'owner');
  await createProfile(userB.id, orgB, 'owner');
  await createProfile(userViewer.id, orgA, 'viewer');

  const a = await seedOrg(orgA, 'a');
  const b = await seedOrg(orgB, 'b');

  const clientA = await signIn('owner-a', userA.email);
  const clientB = await signIn('owner-b', userB.email);
  const clientViewer = await signIn('viewer-a', userViewer.email);

  // Criterio 1: las operaciones de usuario usan su JWT + anon key, nunca service_role.
  await assertUserToken(clientA, 'Org A');
  await assertUserToken(clientB, 'Org B');
  await assertUserToken(clientViewer, 'Viewer');

  // 1. Aislamiento de lectura por organización.
  for (const table of ['vehicles', 'devices', 'gps_locations', 'geofences', 'alerts']) {
    await expectOnlyOrg(clientA, table, orgA, 'Org A');
    await expectOnlyOrg(clientB, table, orgB, 'Org B');
  }

  // 2. Aislamiento de organizations.
  {
    const { data, error } = await clientA.from('organizations').select('id');
    record(
      'Org A: SELECT organizations solo ve la suya',
      !error && (data ?? []).length === 1 && data[0].id === orgA,
      error?.message || `vio ${(data ?? []).length}`
    );
  }

  // 3. A no puede modificar ni borrar recursos de B.
  await expectNoWrite(clientA, 'vehicles', 'name', 'HACKED', b.vehicleId, 'Org A');
  await expectNoWrite(clientA, 'devices', 'label', 'HACKED', b.deviceId, 'Org A');
  await expectNoDelete(clientA, 'vehicles', b.vehicleId, 'Org A');
  await expectNoDelete(clientA, 'devices', b.deviceId, 'Org A');
  await expectNoDelete(clientA, 'geofences', b.geofenceId, 'Org A');
  await expectNoDelete(clientA, 'alerts', b.alertId, 'Org A');

  // Verificación directa con service_role: B sigue intacto.
  {
    const { data: vehicle } = await admin
      .from('vehicles')
      .select('name, organization_id')
      .eq('id', b.vehicleId)
      .maybeSingle();
    record(
      'B permanece intacto tras intentos de A',
      vehicle?.name === 'Vehicle b' && vehicle?.organization_id === orgB,
      JSON.stringify(vehicle)
    );
  }

  // 4. A no puede insertar filas declarando la organización B.
  {
    const { error } = await clientA.from('vehicles').insert({
      id: `evil-${runId}`,
      device_id: b.deviceId,
      organization_id: orgB,
      name: 'Evil',
      status: 'active',
    });
    record('Org A: INSERT en organización B rechazado', Boolean(error), 'se insertó sin error');
  }

  {
    const { error } = await clientA.from('devices').insert({
      id: `evil-dev-${runId}`,
      organization_id: orgB,
      status: 'active',
    });
    record('Org A: INSERT device en organización B rechazado', Boolean(error), 'se insertó sin error');
  }

  // 5. Viewer de A: lectura sí, escritura no.
  {
    const { data, error } = await clientViewer.from('vehicles').select('id');
    record(
      'Viewer: puede leer vehículos de su organización',
      !error && (data ?? []).some((row) => row.id === a.vehicleId),
      error?.message
    );
  }
  await expectNoWrite(clientViewer, 'vehicles', 'name', 'VIEWER', a.vehicleId, 'Viewer');
  {
    const { error } = await clientViewer.from('vehicles').insert({
      id: `viewer-${runId}`,
      organization_id: orgA,
      name: 'Viewer insert',
      status: 'active',
    });
    record('Viewer: INSERT rechazado', Boolean(error), 'se insertó sin error');
  }

  // 6. JWT de dispositivo: solo sus posiciones; no puede editar devices.
  const deviceUser = await createUser('device-a', {
    role: 'device',
    device_id: a.deviceId,
  });
  {
    const { error } = await admin
      .from('devices')
      .update({ auth_user_id: deviceUser.id })
      .eq('id', a.deviceId);
    if (error) throw new Error(`link device auth: ${error.message}`);
  }

  const deviceClient = await signIn('device-a', deviceUser.email);
  {
    const payload = await assertUserToken(deviceClient, 'Dispositivo');
    record(
      'Dispositivo: el JWT lleva el device_id correcto en app_metadata',
      payload.app_metadata?.device_id === a.deviceId &&
        payload.app_metadata?.role === 'device',
      JSON.stringify(payload.app_metadata)
    );
  }

  {
    const { error } = await deviceClient.from('gps_locations').insert({
      device_id: a.deviceId,
      latitude: -0.19,
      longitude: -78.49,
      event_id: `evt-device-${runId}`,
    });
    record('Dispositivo: INSERT de su propia posición permitido', !error, error?.message);
  }

  {
    const { error } = await deviceClient.from('gps_locations').insert({
      device_id: b.deviceId,
      latitude: -0.2,
      longitude: -78.5,
      event_id: `evt-cross-${runId}`,
    });
    record('Dispositivo: INSERT de posición ajena rechazado', Boolean(error), 'se insertó sin error');
  }

  {
    const { data, error } = await deviceClient
      .from('gps_locations')
      .select('device_id');
    const foreign = (data ?? []).filter((row) => row.device_id !== a.deviceId);
    record(
      'Dispositivo: SELECT de posiciones solo ve las suyas',
      !error && foreign.length === 0 && (data ?? []).length > 0,
      error?.message || `${foreign.length} ajenas`
    );
  }

  {
    const { data, error } = await deviceClient
      .from('devices')
      .update({ status: 'inactive' })
      .eq('id', a.deviceId)
      .select();
    record(
      'Dispositivo: no puede modificar su fila de devices',
      Boolean(error) || (data ?? []).length === 0,
      error?.message || `${(data ?? []).length} fila(s) modificada(s)`
    );
  }

  // 7. Revocación: dispositivo inactivo deja de insertar.
  {
    const { error } = await admin
      .from('devices')
      .update({ status: 'inactive' })
      .eq('id', a.deviceId);
    if (error) throw new Error(`revoke device: ${error.message}`);

    const { error: insertError } = await deviceClient.from('gps_locations').insert({
      device_id: a.deviceId,
      latitude: -0.21,
      longitude: -78.51,
      event_id: `evt-revoked-${runId}`,
    });
    record('Dispositivo revocado: INSERT rechazado', Boolean(insertError), 'se insertó sin error');

    // El mismo token sigue siendo válido (puede leer lo suyo), así que el bloqueo
    // de escritura proviene de la revocación efectiva, no de un token expirado.
    const { data: ownRows, error: readError } = await deviceClient
      .from('gps_locations')
      .select('device_id');
    record(
      'Revocación efectiva: token aún válido pero solo lectura, no escritura',
      !readError && (ownRows ?? []).length > 0,
      readError?.message || 'sin lecturas'
    );
  }

  // 8. Anónimo: sin datos.
  {
    const anon = createClient(SUPABASE_URL, ANON_KEY, opts);
    const { data, error } = await anon.from('vehicles').select('id');
    record(
      'Anónimo: SELECT vehicles sin datos',
      Boolean(error) || (data ?? []).length === 0,
      error?.message || `${(data ?? []).length} fila(s)`
    );
  }

  return { userIds: [userA.id, userB.id, userViewer.id, deviceUser.id], orgIds: [orgA, orgB] };
}

let cleanupRefs = { userIds: [], orgIds: [] };

try {
  cleanupRefs = await run();
} catch (error) {
  fail('Ejecución del arnés', error.message);
} finally {
  for (const orgId of cleanupRefs.orgIds) {
    await admin.from('organizations').delete().eq('id', orgId);
  }
  for (const userId of cleanupRefs.userIds) {
    try {
      await admin.auth.admin.deleteUser(userId);
    } catch {
      // La limpieza no debe enmascarar el resultado de las pruebas.
    }
  }
}

console.log(results.join('\n'));
console.log(`\nResultado: ${passed} PASS, ${failed} FAIL de ${passed + failed}\n`);

if (failed > 0 || passed === 0) {
  process.exit(1);
}
