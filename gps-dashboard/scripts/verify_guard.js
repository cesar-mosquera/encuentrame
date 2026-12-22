/**
 * Guard de destino para la verificación de esquema Supabase.
 *
 * Módulo puro (sin process.exit) para poder probarlo automáticamente.
 * Aplica cuatro controles independientes y falla cerrado:
 *   1. VERIFY_ENV === "staging".
 *   2. URL estricta: https, sin credenciales/puerto/ruta/query, host exacto
 *      "<ref>.supabase.co" (tres etiquetas, sin subdominios extra ni dominios
 *      parecidos).
 *   3. Denylist de producción obligatoria y con entradas válidas.
 *   4. Allowlist de staging obligatoria, con entradas válidas y comparación
 *      exacta del Project ID (nunca substrings).
 */

export class GuardError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GuardError';
  }
}

const PROJECT_REF_PATTERN = /^[a-z0-9]{6,}$/;

const isMissing = (value) =>
  value === undefined || value === null || String(value).trim() === '';

function parseProjectRefList(raw, name) {
  if (isMissing(raw)) return null;

  const parts = String(raw).split(',');
  const refs = [];

  for (const part of parts) {
    const token = part.trim().toLowerCase();
    if (token === '') {
      throw new GuardError(`${name} contiene una entrada vacía.`);
    }
    if (!PROJECT_REF_PATTERN.test(token)) {
      throw new GuardError(`${name} contiene una entrada inválida: "${token}".`);
    }
    refs.push(token);
  }

  return [...new Set(refs)];
}

function parseStagingUrlAllowlist(raw, name) {
  if (isMissing(raw)) return null;

  const parts = String(raw).split(',');
  const urls = [];

  for (const part of parts) {
    const token = part.trim();
    if (token === '') {
      throw new GuardError(`${name} contiene una entrada vacía.`);
    }
    const { normalizedUrl } = analyzeSupabaseUrl(token, name);
    urls.push(normalizedUrl);
  }

  return [...new Set(urls)];
}

function analyzeSupabaseUrl(rawUrl, label = 'SUPABASE_URL') {
  if (isMissing(rawUrl)) {
    throw new GuardError(`${label} no configurado.`);
  }

  let parsed;
  try {
    parsed = new URL(String(rawUrl).trim());
  } catch {
    throw new GuardError(`${label} no es una URL válida: "${rawUrl}".`);
  }

  if (parsed.protocol !== 'https:') {
    throw new GuardError(`${label} debe usar https://.`);
  }
  if (parsed.username || parsed.password) {
    throw new GuardError(`${label} no debe incluir credenciales embebidas.`);
  }
  if (parsed.port) {
    throw new GuardError(`${label} no debe incluir un puerto explícito.`);
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new GuardError(`${label} debe apuntar al host raíz, sin ruta.`);
  }
  if (parsed.search || parsed.hash) {
    throw new GuardError(`${label} no debe incluir query ni fragmento.`);
  }

  const hostname = parsed.hostname.toLowerCase();
  const labels = hostname.split('.');

  // Debe ser exactamente <ref>.supabase.co. Esto rechaza "a.b.supabase.co",
  // "ref.supabase.co.evil.com", "ref.supabase.co." y "ref-supabase.co".
  if (labels.length !== 3 || labels[1] !== 'supabase' || labels[2] !== 'co') {
    throw new GuardError(
      `${label} debe ser exactamente "<ref>.supabase.co" (recibido: "${hostname}").`
    );
  }

  const projectRef = labels[0];
  if (!PROJECT_REF_PATTERN.test(projectRef)) {
    throw new GuardError(`Project ID inválido en ${label}: "${projectRef}".`);
  }

  return { hostname, projectRef, normalizedUrl: `https://${hostname}` };
}

export function validateStagingTarget({
  env,
  url,
  stagingRefs,
  productionRefs,
  stagingUrls,
} = {}) {
  const targetEnv = String(env ?? '').trim().toLowerCase();
  if (targetEnv !== 'staging') {
    throw new GuardError(
      'VERIFY_ENV debe ser exactamente "staging". No se permite ejecutar esta ' +
      'verificación (service_role + RPCs privilegiadas) contra otro entorno.'
    );
  }

  const { hostname, projectRef, normalizedUrl } = analyzeSupabaseUrl(url);

  const allowRefs = parseProjectRefList(stagingRefs, 'STAGING_PROJECT_REFS');
  const denyRefs = parseProjectRefList(productionRefs, 'PRODUCTION_PROJECT_REFS');
  const allowUrls = parseStagingUrlAllowlist(stagingUrls, 'STAGING_SUPABASE_URLS');

  if (!denyRefs || denyRefs.length === 0) {
    throw new GuardError(
      'PRODUCTION_PROJECT_REFS es obligatorio y debe contener al menos un Project ID válido.'
    );
  }

  if ((!allowRefs || allowRefs.length === 0) && (!allowUrls || allowUrls.length === 0)) {
    throw new GuardError(
      'Allowlist de staging obligatoria: define STAGING_PROJECT_REFS o STAGING_SUPABASE_URLS con al menos un valor válido.'
    );
  }

  const isDenied = denyRefs.includes(projectRef);
  if (isDenied) {
    throw new GuardError(
      `el Project ID "${projectRef}" está en la denylist de PRODUCCIÓN.`
    );
  }

  const isAllowlisted =
    (allowRefs?.includes(projectRef) ?? false) ||
    (allowUrls?.includes(normalizedUrl) ?? false);

  if (!isAllowlisted) {
    throw new GuardError(
      `el Project ID "${projectRef}" no está en la allowlist de staging (comparación exacta).`
    );
  }

  return { hostname, projectRef, normalizedUrl };
}
