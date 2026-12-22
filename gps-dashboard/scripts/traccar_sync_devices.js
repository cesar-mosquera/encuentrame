/**
 * Sincroniza los dispositivos de Supabase hacia Traccar.
 *
 * Crea en Traccar los dispositivos activos que aún no existen usando
 * uniqueId = devices.id, que es el contrato de identidad de traccar-ingest.
 * No modifica ni borra dispositivos existentes.
 *
 * Uso:
 *   TRACCAR_URL=http://localhost:8082 \
 *   TRACCAR_ADMIN_USER=admin \
 *   TRACCAR_ADMIN_PASSWORD=... \
 *   SUPABASE_URL=... \
 *   SUPABASE_SERVICE_ROLE_KEY=... \
 *   npm run traccar:sync-devices
 *
 * Por defecto es dry-run. Para aplicar los altas: añadir --apply.
 */

import { createClient } from '@supabase/supabase-js';

const apply = process.argv.includes('--apply');
const unknownArgs = process.argv.slice(2).filter((arg) => arg !== '--apply');
if (unknownArgs.length > 0) {
  console.error(`❌ Argumentos no reconocidos: ${unknownArgs.join(' ')}`);
  console.error('Uso: npm run traccar:sync-devices [-- --apply]');
  process.exit(1);
}

const TRACCAR_URL = (process.env.TRACCAR_URL ?? '').replace(/\/+$/, '');
const TRACCAR_ADMIN_USER = process.env.TRACCAR_ADMIN_USER || 'admin';
const TRACCAR_ADMIN_PASSWORD = process.env.TRACCAR_ADMIN_PASSWORD || '';
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

if (
  !TRACCAR_URL ||
  !TRACCAR_ADMIN_PASSWORD ||
  !SUPABASE_URL ||
  !SUPABASE_SERVICE_ROLE_KEY
) {
  console.error(
    '❌ Faltan variables: TRACCAR_URL, TRACCAR_ADMIN_PASSWORD, SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY son obligatorias.'
  );
  console.error('TRACCAR_ADMIN_USER es opcional (por defecto admin).');
  process.exit(1);
}

const authHeader =
  'Basic ' + Buffer.from(`${TRACCAR_ADMIN_USER}:${TRACCAR_ADMIN_PASSWORD}`).toString('base64');

async function traccarRequest(path, options = {}) {
  const response = await fetch(`${TRACCAR_URL}${path}`, {
    ...options,
    headers: {
      Authorization: authHeader,
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    },
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!response.ok) {
    const detail = body && typeof body === 'object' ? JSON.stringify(body) : String(body);
    throw new Error(`HTTP ${response.status} ${path}: ${detail.slice(0, 300)}`);
  }
  return body;
}

async function main() {
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: devices, error: devicesError } = await supabase
    .from('devices')
    .select('id, label, status')
    .not('status', 'in', '("inactive","revoked")')
    .order('id');
  if (devicesError) throw new Error(`Supabase devices: ${devicesError.message}`);

  const { data: vehicles, error: vehiclesError } = await supabase
    .from('vehicles')
    .select('device_id, name, plate');
  if (vehiclesError) throw new Error(`Supabase vehicles: ${vehiclesError.message}`);

  const vehicleByDevice = new Map();
  for (const vehicle of vehicles ?? []) {
    if (vehicle.device_id && !vehicleByDevice.has(vehicle.device_id)) {
      vehicleByDevice.set(vehicle.device_id, vehicle);
    }
  }

  const existing = await traccarRequest('/api/devices');
  if (!Array.isArray(existing)) throw new Error('Traccar /api/devices no devolvió un arreglo');
  const existingByUniqueId = new Map(existing.map((device) => [String(device.uniqueId), device]));

  let created = 0;
  let alreadyExists = 0;
  let failed = 0;

  console.log(
    `\n${apply ? 'APLICANDO' : 'DRY-RUN'} sincronización Supabase -> Traccar (${TRACCAR_URL})\n`
  );

  for (const device of devices ?? []) {
    const existingDevice = existingByUniqueId.get(device.id);
    if (existingDevice) {
      alreadyExists += 1;
      console.log(`= ${device.id} ya existe en Traccar (id ${existingDevice.id})`);
      continue;
    }

    const vehicle = vehicleByDevice.get(device.id);
    const name =
      (vehicle?.name ?? '').trim() || (device.label ?? '').trim() || `Dispositivo ${device.id}`;

    if (!apply) {
      console.log(`+ ${device.id} se crearía con nombre "${name}"`);
      continue;
    }

    try {
      const newDevice = await traccarRequest('/api/devices', {
        method: 'POST',
        body: JSON.stringify({ name, uniqueId: device.id }),
      });
      created += 1;
      console.log(`+ ${device.id} creado en Traccar (id ${newDevice?.id ?? '?'})`);
    } catch (err) {
      failed += 1;
      console.error(`! ${device.id} falló: ${err instanceof Error ? err.message : err}`);
    }
  }

  console.log(
    `\nResumen: ${devices?.length ?? 0} en Supabase, ${alreadyExists} ya existían, ${created} creados, ${failed} fallos.`
  );
  if (!apply && (devices?.length ?? 0) > alreadyExists) {
    console.log('Ejecuta con --apply para crear los dispositivos faltantes.');
  }
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('❌ Error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
