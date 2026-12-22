// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  knotsToKmh,
  normalizeEventPayload,
  normalizePositionPayload,
  normalizeTraccarPayload,
  TraccarPayloadError,
} from '../../supabase/functions/_shared/traccar_payload.js';

const basePositionPayload = (overrides = {}) => ({
  device: { uniqueId: 'dev-001', name: 'Camión 1' },
  position: {
    id: 1001,
    fixTime: '2026-12-22T12:00:00.000Z',
    latitude: -0.1807,
    longitude: -78.4678,
    altitude: 2850,
    speed: 10,
    course: 45,
    accuracy: 5,
    valid: true,
    attributes: { batteryLevel: 88 },
    ...overrides,
  },
});

const baseEventPayload = (eventType, eventOverrides = {}, payloadOverrides = {}) => ({
  device: { uniqueId: 'dev-001' },
  position: {
    id: 1002,
    fixTime: '2026-12-22T12:01:00.000Z',
    latitude: -0.1807,
    longitude: -78.4678,
    speed: 5,
    attributes: { batteryLevel: 80 },
  },
  event: {
    id: 5001,
    type: eventType,
    eventTime: '2026-12-22T12:01:00.000Z',
    attributes: {},
    ...eventOverrides,
  },
  geofence: { id: 7, name: 'Zona Quito' },
  ...payloadOverrides,
});

describe('knotsToKmh', () => {
  it('convierte nudos a km/h con dos decimales', () => {
    expect(knotsToKmh(10)).toBe(18.52);
    expect(knotsToKmh(0)).toBe(0);
  });
});

describe('normalizePositionPayload', () => {
  it('normaliza una posición válida de Traccar', () => {
    const result = normalizePositionPayload(basePositionPayload());
    expect(result).toMatchObject({
      kind: 'position',
      deviceId: 'dev-001',
      positionId: 1001,
      eventId: 'traccar:1001',
      latitude: -0.1807,
      longitude: -78.4678,
      speedKph: 18.52,
      accuracy: 5,
      altitude: 2850,
      bearing: 45,
      timestamp: '2026-12-22T12:00:00.000Z',
      battery: 88,
    });
  });

  it('convierte la velocidad de nudos a km/h y normaliza el rumbo', () => {
    const result = normalizePositionPayload(
      basePositionPayload({ speed: 20, course: -10, attributes: { batteryLevel: 150 } })
    );
    expect(result.speedKph).toBe(37.04);
    expect(result.bearing).toBe(350);
    expect(result.battery).toBe(100);
  });

  it('ignora posiciones marcadas como inválidas por Traccar', () => {
    expect(normalizePositionPayload(basePositionPayload({ valid: false }))).toEqual({
      kind: 'ignored',
      reason: 'position_invalid',
      deviceId: 'dev-001',
    });
  });

  it('rechaza coordenadas fuera de rango', () => {
    expect(() => normalizePositionPayload(basePositionPayload({ latitude: 95 }))).toThrow(
      TraccarPayloadError
    );
    expect(() => normalizePositionPayload(basePositionPayload({ longitude: 200 }))).toThrow(
      'coordinates_invalid'
    );
  });

  it('rechaza un uniqueId inválido o vacío', () => {
    expect(() =>
      normalizePositionPayload({ ...basePositionPayload(), device: { uniqueId: '../otro' } })
    ).toThrow('device_id_invalid');
    expect(() =>
      normalizePositionPayload({ ...basePositionPayload(), device: { uniqueId: '' } })
    ).toThrow('device_id_invalid');
  });

  it('rechaza payloads sin position/device', () => {
    expect(() => normalizePositionPayload({})).toThrow('position_payload_invalid');
    expect(() => normalizePositionPayload([])).toThrow('position_payload_invalid');
  });

  it('genera un event_id determinista si falta position.id o es 0', () => {
    for (const id of [undefined, 0]) {
      const result = normalizePositionPayload(basePositionPayload({ id }));
      expect(result.positionId).toBeNull();
      expect(result.eventId).toBe('traccar:dev-001:2026-12-22T12:00:00.000Z:-0.1807:-78.4678');
    }
  });
});

describe('normalizeEventPayload', () => {
  it('mapea geofenceEnter a una alerta con el nombre de la geocerca', () => {
    const result = normalizeEventPayload(baseEventPayload('geofenceEnter'));
    expect(result).toMatchObject({
      kind: 'alert',
      deviceId: 'dev-001',
      traccarEventId: 5001,
      eventType: 'geofenceEnter',
      severity: 'warning',
      title: 'Entrada a geocerca',
      description: 'El dispositivo entró en la geocerca Zona Quito.',
      locationName: 'Zona Quito',
      latitude: -0.1807,
      longitude: -78.4678,
      speedKph: 9.26,
      battery: 80,
      timestamp: '2026-12-22T12:01:00.000Z',
    });
  });

  it('mapea exceso de velocidad como alerta crítica con la velocidad convertida', () => {
    const result = normalizeEventPayload(
      baseEventPayload('deviceOverspeed', {}, {
        position: {
          fixTime: '2026-12-22T12:01:00.000Z',
          latitude: -0.2,
          longitude: -78.5,
          speed: 40,
        },
      })
    );
    expect(result.severity).toBe('critical');
    expect(result.title).toBe('Exceso de velocidad');
    expect(result.description).toContain('74.08 km/h');
  });

  it('mapea una alarma incluyendo su atributo alarm', () => {
    const result = normalizeEventPayload(
      baseEventPayload('alarm', { attributes: { alarm: 'sos' } })
    );
    expect(result.severity).toBe('critical');
    expect(result.description).toBe('Se activó la alarma sos.');
  });

  it('ignora eventos que no generan alerta sin exigir event.id', () => {
    const result = normalizeEventPayload(
      baseEventPayload('deviceMoving', { id: undefined })
    );
    expect(result).toEqual({
      kind: 'ignored',
      reason: 'event_not_alerted',
      deviceId: 'dev-001',
      eventType: 'deviceMoving',
    });
  });

  it('rechaza eventos de alerta sin id para poder deduplicar', () => {
    expect(() =>
      normalizeEventPayload(baseEventPayload('geofenceExit', { id: undefined }))
    ).toThrow('event_id_invalid');
  });

  it('rechaza payloads de evento incompletos', () => {
    expect(() => normalizeEventPayload({ event: { type: 'alarm' } })).toThrow(
      'event_payload_invalid'
    );
    expect(() => normalizeEventPayload({ device: { uniqueId: 'dev-001' }, event: {} })).toThrow(
      'event_type_invalid'
    );
  });
});

describe('normalizeTraccarPayload', () => {
  it('detecta eventos y posiciones por la forma del payload', () => {
    expect(normalizeTraccarPayload(baseEventPayload('deviceOnline')).kind).toBe('alert');
    expect(normalizeTraccarPayload(basePositionPayload()).kind).toBe('position');
  });
});
