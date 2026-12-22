// Mapeo puro de los reenvíos JSON de Traccar al contrato de datos de Supabase.
//
// Traccar reenvía:
//   - Posiciones: { position, device }
//   - Eventos:    { event, position, device, geofence }
//
// Este módulo no depende de Deno, red ni Supabase para poder probarse con Vitest.
// Cualquier cambio en el formato de Traccar debe reflejarse aquí y en sus pruebas.

export class TraccarPayloadError extends Error {
  constructor(code) {
    super(code);
    this.name = 'TraccarPayloadError';
    this.code = code;
  }
}

const DEVICE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const KNOTS_TO_KPH = 1.852;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value, maxLen) {
  if (value === undefined || value === null) return null;
  const text = String(value).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!text) return null;
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

export function normalizeDeviceId(value) {
  const id = cleanText(value, 128);
  if (!id || !DEVICE_ID_RE.test(id)) {
    throw new TraccarPayloadError('device_id_invalid');
  }
  return id;
}

function finiteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function positiveInt(value) {
  const n = finiteNumber(value);
  if (n === null || !Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}

function parseTimestamp(...candidates) {
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === '') continue;
    const ms = typeof candidate === 'number' ? candidate : Date.parse(String(candidate));
    if (Number.isFinite(ms)) {
      const date = new Date(ms);
      if (!Number.isNaN(date.getTime())) return date.toISOString();
    }
  }
  throw new TraccarPayloadError('timestamp_invalid');
}

export function knotsToKmh(knots) {
  return Math.round(knots * KNOTS_TO_KPH * 100) / 100;
}

function normalizeBattery(attributes) {
  if (!isPlainObject(attributes)) return null;
  const value = finiteNumber(attributes.batteryLevel);
  if (value === null) return null;
  return Math.min(100, Math.max(0, Math.round(value)));
}

function normalizeCoordinates(position, { required }) {
  const lat = finiteNumber(position.latitude);
  const lng = finiteNumber(position.longitude);
  const valid =
    lat !== null && lng !== null && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
  if (!valid) {
    if (required) throw new TraccarPayloadError('coordinates_invalid');
    return { latitude: null, longitude: null };
  }
  return { latitude: lat, longitude: lng };
}

function normalizeSpeed(position) {
  const knots = finiteNumber(position.speed);
  if (knots === null) return 0;
  return knotsToKmh(Math.max(0, knots));
}

function normalizeAccuracy(position) {
  const value = finiteNumber(position.accuracy);
  return value === null || value < 0 ? null : value;
}

function normalizeAltitude(position) {
  return finiteNumber(position.altitude);
}

function normalizeBearing(position) {
  const value = finiteNumber(position.course);
  if (value === null) return null;
  return ((value % 360) + 360) % 360;
}

export function normalizePositionPayload(payload) {
  if (!isPlainObject(payload) || !isPlainObject(payload.position) || !isPlainObject(payload.device)) {
    throw new TraccarPayloadError('position_payload_invalid');
  }

  const deviceId = normalizeDeviceId(payload.device.uniqueId);
  const { position } = payload;

  if (position.valid === false) {
    return { kind: 'ignored', reason: 'position_invalid', deviceId };
  }

  const { latitude, longitude } = normalizeCoordinates(position, { required: true });
  const timestamp = parseTimestamp(position.fixTime, position.serverTime, position.deviceTime);
  const positionId = positiveInt(position.id);
  const eventId =
    positionId !== null
      ? `traccar:${positionId}`
      : `traccar:${deviceId}:${timestamp}:${latitude}:${longitude}`;

  return {
    kind: 'position',
    deviceId,
    positionId,
    eventId,
    latitude,
    longitude,
    speedKph: normalizeSpeed(position),
    accuracy: normalizeAccuracy(position),
    altitude: normalizeAltitude(position),
    bearing: normalizeBearing(position),
    timestamp,
    battery: normalizeBattery(position.attributes),
  };
}

const EVENT_ALERTS = {
  geofenceEnter: {
    severity: 'warning',
    title: 'Entrada a geocerca',
    describe: ({ geofenceName }) =>
      geofenceName
        ? `El dispositivo entró en la geocerca ${geofenceName}.`
        : 'El dispositivo entró en una geocerca.',
  },
  geofenceExit: {
    severity: 'warning',
    title: 'Salida de geocerca',
    describe: ({ geofenceName }) =>
      geofenceName
        ? `El dispositivo salió de la geocerca ${geofenceName}.`
        : 'El dispositivo salió de una geocerca.',
  },
  geofenceCrossed: {
    severity: 'info',
    title: 'Cruce de geocerca',
    describe: ({ geofenceName }) =>
      geofenceName
        ? `El dispositivo cruzó la geocerca ${geofenceName}.`
        : 'El dispositivo cruzó una geocerca.',
  },
  deviceOverspeed: {
    severity: 'critical',
    title: 'Exceso de velocidad',
    describe: ({ speedKph }) =>
      speedKph > 0
        ? `El dispositivo superó el límite de velocidad (${speedKph} km/h).`
        : 'El dispositivo superó el límite de velocidad.',
  },
  alarm: {
    severity: 'critical',
    title: 'Alarma del dispositivo',
    describe: ({ alarm }) =>
      alarm ? `Se activó la alarma ${alarm}.` : 'Se activó una alarma del dispositivo.',
  },
  deviceFuelDrop: {
    severity: 'warning',
    title: 'Caída de combustible',
    describe: () => 'Se detectó una caída de combustible.',
  },
  deviceOffline: {
    severity: 'warning',
    title: 'Dispositivo desconectado',
    describe: () => 'El dispositivo se desconectó.',
  },
  deviceOnline: {
    severity: 'info',
    title: 'Dispositivo conectado',
    describe: () => 'El dispositivo se reconectó.',
  },
  maintenance: {
    severity: 'info',
    title: 'Mantenimiento',
    describe: () => 'Mantenimiento programado del dispositivo.',
  },
};

export function normalizeEventPayload(payload) {
  if (!isPlainObject(payload) || !isPlainObject(payload.event) || !isPlainObject(payload.device)) {
    throw new TraccarPayloadError('event_payload_invalid');
  }

  const deviceId = normalizeDeviceId(payload.device.uniqueId);
  const { event } = payload;
  const eventType = cleanText(event.type, 64);
  if (!eventType) throw new TraccarPayloadError('event_type_invalid');

  const alertDef = EVENT_ALERTS[eventType];
  if (!alertDef) {
    return { kind: 'ignored', reason: 'event_not_alerted', deviceId, eventType };
  }

  const traccarEventId = positiveInt(event.id);
  if (traccarEventId === null) throw new TraccarPayloadError('event_id_invalid');

  const position = isPlainObject(payload.position) ? payload.position : {};
  const geofence = isPlainObject(payload.geofence) ? payload.geofence : {};
  const attributes = isPlainObject(event.attributes) ? event.attributes : {};
  const geofenceName = cleanText(geofence.name ?? attributes.geofenceName, 200);
  const alarm = cleanText(attributes.alarm, 100);
  const { latitude, longitude } = normalizeCoordinates(position, { required: false });
  const speedKph = normalizeSpeed(position);
  const timestamp = parseTimestamp(event.eventTime, position.fixTime, position.serverTime);

  return {
    kind: 'alert',
    deviceId,
    traccarEventId,
    eventType,
    severity: alertDef.severity,
    title: alertDef.title,
    description: alertDef.describe({ geofenceName, alarm, speedKph }),
    locationName: geofenceName,
    latitude,
    longitude,
    speedKph,
    battery: normalizeBattery(position.attributes),
    timestamp,
  };
}

export function normalizeTraccarPayload(payload) {
  if (isPlainObject(payload) && isPlainObject(payload.event)) {
    return normalizeEventPayload(payload);
  }
  return normalizePositionPayload(payload);
}
