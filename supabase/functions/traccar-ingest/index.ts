// Edge Function de Supabase: traccar-ingest
//
// Recibe los reenvíos JSON de posiciones y eventos de Traccar, los valida y los
// persiste en las tablas existentes para que el panel React actual siga
// funcionando sin cambios. Es el puente de la migración a Traccar como motor de
// ingesta; el APK Android queda congelado como rastreador legado.
//
// Seguridad:
//   - verify_jwt=false porque Traccar no tiene sesión de Supabase.
//   - La única credencial aceptada es el header X-Traccar-Token, que se compara
//     contra TRACCAR_INGEST_SECRET en tiempo constante.
//   - Se usa service_role únicamente del lado servidor; nunca se expone al cliente.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import {
  normalizeTraccarPayload,
  TraccarPayloadError,
} from '../_shared/traccar_payload.js'

const supabase = createClient(
  Deno.env.get('SUPABASE_URL') ?? '',
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
)

const INGEST_SECRET = Deno.env.get('TRACCAR_INGEST_SECRET')
if (!INGEST_SECRET) {
  throw new Error(
    '[traccar-ingest] Variable de entorno TRACCAR_INGEST_SECRET no configurada. ' +
      'Defina el secret antes de desplegar: supabase secrets set TRACCAR_INGEST_SECRET=<valor-largo-aleatorio>',
  )
}

const MAX_BODY_BYTES = 256 * 1024

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

const digest = (value: string): Promise<Uint8Array> =>
  crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)).then(
    (buf) => new Uint8Array(buf),
  )

async function secretEquals(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([digest(a), digest(b)])
  let diff = 0
  for (let i = 0; i < ha.length; i++) diff |= ha[i] ^ hb[i]
  return diff === 0
}

type DeviceRow = {
  id: string
  organization_id: string | null
  status: string | null
  label: string | null
  deletion_pending: boolean | null
  ingest_mode: string | null
}

type IngestOutcome = {
  status: number
  body: Record<string, unknown>
}

type VehicleRow = {
  id: string
  plate: string | null
  name: string | null
}

async function findDevice(deviceId: string): Promise<DeviceRow | null> {
  const { data, error } = await supabase
    .from('devices')
    .select('id, organization_id, status, label, deletion_pending, ingest_mode')
    .eq('id', deviceId)
    .maybeSingle()
  if (error) throw new Error(`devices_select_failed: ${error.message}`)
  return (data as DeviceRow | null) ?? null
}

async function findVehicle(deviceId: string): Promise<VehicleRow | null> {
  const { data, error } = await supabase
    .from('vehicles')
    .select('id, plate, name')
    .eq('device_id', deviceId)
    .limit(1)
    .maybeSingle()
  if (error) throw new Error(`vehicles_select_failed: ${error.message}`)
  return (data as VehicleRow | null) ?? null
}

function isDeviceIngestible(device: DeviceRow): boolean {
  if (device.deletion_pending === true) return false
  return device.status !== 'inactive' && device.status !== 'revoked'
}

async function ingestPosition(position: Record<string, unknown>): Promise<IngestOutcome> {
  const deviceId = position.deviceId as string
  const device = await findDevice(deviceId)
  if (!device) return { status: 404, body: { error: 'device_not_registered' } }
  if (!isDeviceIngestible(device)) {
    return { status: 200, body: { ok: true, ignored: true, reason: 'device_inactive' } }
  }
  if (device.ingest_mode !== 'traccar') {
    // 409 (no 200): Traccar reintenta la posicion hasta que el dispositivo se
    // corta a Traccar con ingest_mode='traccar', en vez de perderla en silencio.
    return { status: 409, body: { error: 'device_not_cutover' } }
  }

  const now = new Date().toISOString()
  const { error: positionError } = await supabase.from('gps_locations').upsert(
    {
      device_id: deviceId,
      organization_id: device.organization_id,
      latitude: position.latitude,
      longitude: position.longitude,
      speed: position.speedKph,
      accuracy: position.accuracy,
      altitude: position.altitude,
      bearing: position.bearing,
      timestamp: position.timestamp,
      event_id: position.eventId,
      traccar_position_id: position.positionId,
      ingest_source: 'traccar',
    },
    { onConflict: 'device_id,event_id', ignoreDuplicates: true },
  )
  if (positionError) throw new Error(`gps_locations_upsert_failed: ${positionError.message}`)

  const deviceUpdate: Record<string, unknown> = {
    last_seen: now,
    updated_at: now,
  }
  if (position.battery !== null) deviceUpdate.battery = position.battery
  const { error: deviceError } = await supabase
    .from('devices')
    .update(deviceUpdate)
    .eq('id', deviceId)
  if (deviceError) console.warn('[traccar-ingest] devices_update_failed:', deviceError.message)

  const vehicleUpdate: Record<string, unknown> = {
    speed: position.speedKph,
    last_update: now,
  }
  if (position.battery !== null) vehicleUpdate.battery = position.battery
  const { error: vehicleError } = await supabase
    .from('vehicles')
    .update(vehicleUpdate)
    .eq('device_id', deviceId)
  if (vehicleError) console.warn('[traccar-ingest] vehicles_update_failed:', vehicleError.message)

  return { status: 200, body: { ok: true, kind: 'position' } }
}

async function ingestAlert(alert: Record<string, unknown>): Promise<IngestOutcome> {
  const deviceId = alert.deviceId as string
  const device = await findDevice(deviceId)
  if (!device) return { status: 404, body: { error: 'device_not_registered' } }
  if (!isDeviceIngestible(device)) {
    return { status: 200, body: { ok: true, ignored: true, reason: 'device_inactive' } }
  }
  if (device.ingest_mode !== 'traccar') {
    return { status: 409, body: { error: 'device_not_cutover' } }
  }

  const vehicle = await findVehicle(deviceId)
  const vehicleId = vehicle?.id ?? deviceId
  const plate = vehicle?.plate ?? device.label ?? deviceId

  const { error } = await supabase.from('alerts').upsert(
    {
      organization_id: device.organization_id,
      vehicle_id: vehicleId,
      plate,
      severity: alert.severity,
      title: alert.title,
      description: alert.description,
      location_name: alert.locationName,
      lat: alert.latitude,
      lng: alert.longitude,
      speed: alert.speedKph,
      battery: alert.battery,
      timestamp: alert.timestamp,
      traccar_event_id: alert.traccarEventId,
    },
    { onConflict: 'traccar_event_id', ignoreDuplicates: true },
  )
  if (error) throw new Error(`alerts_upsert_failed: ${error.message}`)

  return { status: 200, body: { ok: true, kind: 'alert' } }
}

serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405)

  const token = req.headers.get('X-Traccar-Token') ?? ''
  if (!token || !(await secretEquals(token, INGEST_SECRET))) {
    return json({ error: 'unauthorized' }, 401)
  }

  const raw = await req.text()
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
    return json({ error: 'payload_too_large' }, 413)
  }

  let payload: unknown
  try {
    payload = JSON.parse(raw)
  } catch {
    return json({ error: 'json_invalido' }, 400)
  }

  let normalized: Record<string, unknown>
  try {
    normalized = normalizeTraccarPayload(payload)
  } catch (err) {
    if (err instanceof TraccarPayloadError) {
      return json({ error: 'payload_invalido', code: err.code }, 400)
    }
    console.error('[traccar-ingest] normalize_failed:', err instanceof Error ? err.message : err)
    return json({ error: 'payload_invalido' }, 400)
  }

  if (normalized.kind === 'ignored') {
    return json({ ok: true, ignored: true, reason: normalized.reason })
  }

  try {
    const outcome =
      normalized.kind === 'position'
        ? await ingestPosition(normalized)
        : await ingestAlert(normalized)
    return json(outcome.body, outcome.status)
  } catch (err) {
    console.error(
      `[traccar-ingest] ingest_failed (${String(normalized.kind)}):`,
      err instanceof Error ? err.message : err,
    )
    return json({ error: 'ingest_failed' }, 500)
  }
})
