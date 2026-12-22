#!/usr/bin/env bash
# Genera deploy/traccar/.env con secretos aleatorios para levantar el stack.
#
# Uso:
#   ./deploy/traccar/init-env.sh --ingest-url https://<ref>.supabase.co/functions/v1/traccar-ingest
#   ./deploy/traccar/init-env.sh --local
#
# --local usa la URL de Supabase local vista desde Docker
# (http://host.docker.internal:54321/functions/v1/traccar-ingest).
# No imprime los secretos; el archivo se crea con permisos 600.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${ENV_FILE:-$SCRIPT_DIR/.env}"
INGEST_URL="${TRACCAR_INGEST_URL:-}"
INGEST_SECRET="${TRACCAR_INGEST_SECRET:-}"
DB_PASSWORD="${TRACCAR_DB_PASSWORD:-}"
WEB_PORT="${TRACCAR_WEB_PORT:-8082}"
FORCE=false
LOCAL=false

usage() {
  cat <<'EOF'
Uso: ./deploy/traccar/init-env.sh [--ingest-url URL | --local] [--force]

Opciones:
  --ingest-url URL  URL pública de la Edge Function traccar-ingest.
  --local           Usa la URL de Supabase local desde el contenedor Traccar.
  --force           Sobrescribe deploy/traccar/.env si ya existe.

Variables de entorno opcionales:
  TRACCAR_INGEST_URL, TRACCAR_INGEST_SECRET, TRACCAR_DB_PASSWORD,
  TRACCAR_WEB_PORT, ENV_FILE
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ingest-url)
      [[ $# -ge 2 ]] || { echo "Falta el valor de --ingest-url" >&2; usage >&2; exit 1; }
      INGEST_URL="$2"
      shift 2
      ;;
    --local)
      LOCAL=true
      shift
      ;;
    --force)
      FORCE=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Argumento no reconocido: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ "$LOCAL" == true ]]; then
  INGEST_URL="${INGEST_URL:-http://host.docker.internal:54321/functions/v1/traccar-ingest}"
  [[ "$INGEST_URL" == http://host.docker.internal:* ]] || {
    echo "Con --local no combines --ingest-url con otra URL." >&2
    exit 1
  }
fi

if [[ -z "$INGEST_URL" ]]; then
  echo "Falta --ingest-url (o --local, o TRACCAR_INGEST_URL)." >&2
  usage >&2
  exit 1
fi

if [[ -e "$ENV_FILE" && "$FORCE" != true ]]; then
  echo "Ya existe $ENV_FILE. Usa --force para sobrescribirlo." >&2
  exit 1
fi

command -v openssl >/dev/null 2>&1 || {
  echo "Se requiere openssl para generar secretos aleatorios." >&2
  exit 1
}

[[ -n "$DB_PASSWORD" ]] || DB_PASSWORD="$(openssl rand -hex 24)"
[[ -n "$INGEST_SECRET" ]] || INGEST_SECRET="$(openssl rand -hex 32)"

umask 077
cat > "$ENV_FILE" <<EOF
# Generado por deploy/traccar/init-env.sh. No commitear este archivo.
TRACCAR_DB_PASSWORD=$DB_PASSWORD
TRACCAR_WEB_PORT=$WEB_PORT
TRACCAR_INGEST_URL=$INGEST_URL
TRACCAR_INGEST_SECRET=$INGEST_SECRET
EOF
chmod 600 "$ENV_FILE"

echo "✅ $ENV_FILE creado con permisos 600."
echo
echo "Configura el MISMO secreto en Supabase (el valor no se muestra):"
echo '  supabase secrets set TRACCAR_INGEST_SECRET="$(sed -n '\''s/^TRACCAR_INGEST_SECRET=//p'\'' deploy/traccar/.env)"'
if [[ "$LOCAL" == true ]]; then
  echo "Para Supabase local, añade esa misma línea a supabase/functions/.env antes de 'supabase start'."
fi
echo
echo "Después:"
echo "  cd deploy/traccar && docker compose up -d"
