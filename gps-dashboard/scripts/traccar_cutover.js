/**
 * Cutover controlado por dispositivo entre la ingesta Android legada y Traccar.
 *
 * `devices.ingest_mode`:
 *   - 'android': el APK puede seguir escribiendo directo en Supabase.
 *   - 'traccar': la RLS/RPC bloquean al APK y solo traccar-ingest escribe.
 *
 * Uso (dry-run por defecto):
 *   TRACCAR_URL=... TRACCAR_ADMIN_USER=admin TRACCAR_ADMIN_PASSWORD=... \
 *   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
 *   npm run traccar:cutover -- <device-id> [<device-id> ...]
 *
 *   # Todos los dispositivos activos (requiere --all explicito):
 *   npm run traccar:cutover -- --all
 *
 *   # Aplicar realmente:
 *   npm run traccar:cutover -- <device-id> --apply
 *
 *   # Revertir a la ingesta Android legada:
 *   npm run traccar:cutover -- <device-id> --rollback --apply
 *
 * Para cortar a Traccar el dispositivo debe existir antes en Traccar con
 * uniqueId = devices.id (ver traccar_sync_devices.js).
 */

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const rollback = args.includes('--rollback');
const all = args.includes('--all');
const help = args.includes('--help') || args.includes('-h');
const knownFlags = new Set(['--apply', '--rollback', '--all', '--help', '-h']);
const unknownFlags = args.filter((a) => a.startsWith('-') && !knownFlags.has(a));
const deviceIds = args.filter((a) => !a.startsWith('-'));

if (help) {
  console.log(
    'Uso: npm run traccar:cutover -- [--all | <device-id> ...] [--rollback] [--apply]'
  );
  process.exit(0);
}
if (unknownFlags.length > 0) {
  console.error(`❌ Argumentos no reconocidos: ${unknownFlags.join(' ')}`);
  process.exit(1);
}
if (!all && deviceIds.length === 0) {
  console.error('❌ Indica al menos un device-id o usa --all de forma explícita.');
  process.exit(1);
}

const targetMode = rollback ? 'android' : 'traccar';
const TRACCAR_URL = (process.env.TRACCAR_URL ?? '').replace(/\/+$/, '');
const TRACCAR_ADMIN_USER = process.env.TRACCAR_ADMIN_USER || 'admin';
const TRACCAR_ADMIN_PASSWORD = process.env.TRACCAR_ADMIN_PASSWORD || '';
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('❌ Faltan SUPABASE_URL y/o SUPABASE_SERVICE_ROLE_KEY.');
  process.exit(1);
}
if (!rollback && (!TRACCAR_URL || !TRACCAR_ADMIN_PASSWORD)) {
  console.error(
    '❌ Para cortar a Traccar faltan TRACCAR_URL y/o TRACCAR_ADMIN_PASSWORD (o usa --rollback).'
  );
  process.exit(1);
}

const authHeader =
  'Basic ' +
  Buffer.from(`${TRACCAR_ADMIN_USER}:${TRACCAR_ADMIN_PASSWORD}`).toString('base64');

async function fetchTraccarDevices() {
  const response = await fetch(`${TRACCAR_URL}/api/devices`, {
    headers: { Authorization: authHeader, Accept: 'application/json' },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Traccar GET /api/devices HTTP ${response.status}: ${text.slice(0, 300)}`);
  }
  const devices = JSON.parse(text);
  if (!Array.isArray(devices)) throw new Error('Traccar /api/devices no devolvió un arreglo');
  return new Set(devices.map((d) => String(d.uniqueId)));
}

async function main() {
  const { createClient } = await import('@supabase/supabase-js');
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let traccarUniqueIds = null;
  if (!rollback) traccarUniqueIds = await fetchTraccarDevices();

  const { data: devices, error } = await supabase
    .from('devices')
    .select('id, label, status, ingest_mode')
    .order('id');
  if (error) throw new Error(`Supabase devices: ${error.message}`);

  const wanted = all ? new Set(devices.map((d) => d.id)) : new Set(deviceIds);
  const known = new Set(devices.map((d) => d.id));
  const missing = [...wanted].filter((id) => !known.has(id));

  console.log(
    `\n${apply ? 'APLICANDO' : 'DRY-RUN'} cutover -> ${targetMode} (${wanted.size} dispositivo(s) solicitado(s))\n`
  );

  let changed = 0;
  let failed = 0;

  for (const id of missing) {
    failed += 1;
    console.error(`! ${id}: no existe en public.devices`);
  }

  for (const device of devices) {
    if (!wanted.has(device.id)) continue;
    if (device.status === 'inactive' || device.status === 'revoked') {
      console.log(`- ${device.id}: omitido (status=${device.status})`);
      continue;
    }
    if (device.ingest_mode === targetMode) {
      console.log(`= ${device.id}: ya está en ingest_mode=${targetMode}`);
      continue;
    }
    if (!rollback && !traccarUniqueIds.has(device.id)) {
      failed += 1;
      console.error(
        `! ${device.id}: no existe en Traccar; ejecuta primero traccar:sync-devices --apply`
      );
      continue;
    }
    if (!apply) {
      console.log(
        `~ ${device.id} (${device.label ?? 'sin label'}): ${device.ingest_mode} -> ${targetMode}`
      );
      continue;
    }

    const { error: updateError } = await supabase
      .from('devices')
      .update({ ingest_mode: targetMode, updated_at: new Date().toISOString() })
      .eq('id', device.id);
    if (updateError) {
      failed += 1;
      console.error(`! ${device.id}: ${updateError.message}`);
      continue;
    }
    changed += 1;
    console.log(`✓ ${device.id}: ingest_mode=${targetMode}`);
  }

  console.log(`\nResumen: ${changed} actualizado(s), ${failed} error(es).`);
  if (!apply && failed === 0) {
    console.log('Ejecuta de nuevo con --apply para aplicar los cambios.');
  }
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('❌ Error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
