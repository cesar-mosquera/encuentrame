// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { GuardError, validateStagingTarget } from './verify_guard.js';

const STAGING_REF = 'stagingabc123';
const PROD_REF = 'prodxyz123';
const STAGING_URL = `https://${STAGING_REF}.supabase.co`;

const valid = (overrides = {}) => ({
  env: 'staging',
  url: STAGING_URL,
  stagingRefs: STAGING_REF,
  productionRefs: PROD_REF,
  stagingUrls: undefined,
  ...overrides,
});

const expectGuardError = (input, matcher) => {
  expect(() => validateStagingTarget(input)).toThrow(GuardError);
  expect(() => validateStagingTarget(input)).toThrow(matcher);
};

describe('validateStagingTarget: caso válido', () => {
  it('acepta staging por allowlist de Project ID', () => {
    expect(validateStagingTarget(valid())).toEqual({
      hostname: `${STAGING_REF}.supabase.co`,
      projectRef: STAGING_REF,
      normalizedUrl: STAGING_URL,
    });
  });

  it('acepta staging por allowlist de URL exacta', () => {
    expect(
      validateStagingTarget(
        valid({ stagingRefs: undefined, stagingUrls: STAGING_URL })
      ).projectRef
    ).toBe(STAGING_REF);
  });

  it('normaliza mayúsculas en la allowlist', () => {
    expect(
      validateStagingTarget(valid({ stagingRefs: STAGING_REF.toUpperCase() })).projectRef
    ).toBe(STAGING_REF);
  });

  it('normaliza el hostname mediante el parser de URL', () => {
    expect(
      validateStagingTarget(
        valid({ url: `https://${STAGING_REF.toUpperCase()}.supabase.co` })
      ).projectRef
    ).toBe(STAGING_REF);
  });

  it('acepta espacios exteriores de forma intencional (trim), no internos', () => {
    expect(
      validateStagingTarget(valid({ stagingRefs: `  ${STAGING_REF}  ` })).projectRef
    ).toBe(STAGING_REF);
    expectGuardError(valid({ stagingRefs: `${STAGING_REF} extra` }), /entrada inválida/);
  });

  it('deduplica entradas repetidas de forma determinista', () => {
    const duplicated = `${STAGING_REF},${STAGING_REF.toUpperCase()},${STAGING_REF}`;
    expect(validateStagingTarget(valid({ stagingRefs: duplicated })).projectRef).toBe(
      STAGING_REF
    );
    expect(
      validateStagingTarget(
        valid({ productionRefs: `${PROD_REF},${PROD_REF}` })
      ).projectRef
    ).toBe(STAGING_REF);
  });
});

describe('validateStagingTarget: entorno', () => {
  it('rechaza VERIFY_ENV ausente', () => {
    expectGuardError(valid({ env: undefined }), /VERIFY_ENV debe ser exactamente "staging"/);
  });

  it('rechaza VERIFY_ENV distinto de staging', () => {
    expectGuardError(valid({ env: 'production' }), /VERIFY_ENV/);
  });
});

describe('validateStagingTarget: denylist obligatoria y validada', () => {
  it('rechaza denylist ausente', () => {
    expectGuardError(valid({ productionRefs: undefined }), /PRODUCTION_PROJECT_REFS es obligatorio/);
  });

  it('rechaza denylist vacía o solo espacios', () => {
    expectGuardError(valid({ productionRefs: '   ' }), /PRODUCTION_PROJECT_REFS es obligatorio/);
  });

  it('rechaza denylist con entrada vacía', () => {
    expectGuardError(valid({ productionRefs: `${PROD_REF},` }), /entrada vacía/);
  });

  it('rechaza denylist con Project ID mal formado', () => {
    expectGuardError(valid({ productionRefs: 'prod ref' }), /entrada inválida/);
    expectGuardError(valid({ productionRefs: 'ab' }), /entrada inválida/);
  });
});

describe('validateStagingTarget: allowlist obligatoria y validada', () => {
  it('rechaza allowlist ausente', () => {
    expectGuardError(
      valid({ stagingRefs: undefined, stagingUrls: undefined }),
      /Allowlist de staging obligatoria/
    );
  });

  it('rechaza allowlist vacía', () => {
    expectGuardError(valid({ stagingRefs: ' , ' }), /entrada vacía/);
  });

  it('rechaza allowlist con entrada mal formada', () => {
    expectGuardError(valid({ stagingRefs: 'bad ref' }), /entrada inválida/);
  });

  it('rechaza URL de allowlist con dominio no permitido', () => {
    expectGuardError(
      valid({ stagingRefs: undefined, stagingUrls: 'https://staging.example.com' }),
      /debe ser exactamente/
    );
  });
});

describe('validateStagingTarget: exclusión de producción', () => {
  it('rechaza el Project ID de producción aunque esté en la allowlist (denylist manda)', () => {
    expectGuardError(
      valid({
        url: `https://${PROD_REF}.supabase.co`,
        stagingRefs: `${STAGING_REF},${PROD_REF}`,
      }),
      /denylist de PRODUCCIÓN/
    );
  });

  it('no usa substrings: un ref de staging que contiene al de producción es válido', () => {
    expect(
      validateStagingTarget(
        valid({ stagingRefs: `${PROD_REF}abc`, url: `https://${PROD_REF}abc.supabase.co` })
      ).projectRef
    ).toBe(`${PROD_REF}abc`);
  });

  it('no confunde un ref más largo con el de la allowlist', () => {
    expectGuardError(
      valid({ url: `https://${STAGING_REF}9.supabase.co`, stagingRefs: STAGING_REF }),
      /no está en la allowlist/
    );
  });
});

describe('validateStagingTarget: validación estricta de URL', () => {
  const badUrls = {
    'URL ausente': '',
    'URL inválida': 'no-es-url',
    'http en vez de https': `http://${STAGING_REF}.supabase.co`,
    'credenciales embebidas': `https://user:pass@${STAGING_REF}.supabase.co`,
    'puerto explícito': `https://${STAGING_REF}.supabase.co:8443`,
    'ruta adicional': `https://${STAGING_REF}.supabase.co/rest/v1`,
    'query string': `https://${STAGING_REF}.supabase.co/?ref=1`,
    'fragmento': `https://${STAGING_REF}.supabase.co/#x`,
    'dominio parecido': `https://${STAGING_REF}.supabase.co.evil.com`,
    'sufijo sin punto': `https://${STAGING_REF}-supabase.co`,
    'subdominio extra': `https://a.${STAGING_REF}.supabase.co`,
    'punto final': `https://${STAGING_REF}.supabase.co.`,
    'dominio ajeno': `https://${STAGING_REF}.example.com`,
  };

  for (const [name, url] of Object.entries(badUrls)) {
    it(`rechaza ${name}`, () => {
      expect(() => validateStagingTarget(valid({ url }))).toThrow(GuardError);
    });
  }
});
