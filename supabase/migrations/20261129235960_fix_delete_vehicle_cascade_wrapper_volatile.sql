-- Bug encontrado en las pruebas de integración de delete-device-user:
-- el overload de 1 argumento de delete_vehicle_cascade se declaró `stable`.
-- Una función STABLE no puede ejecutar UPDATE/DELETE: el wrapper delegaba en la
-- versión VOLATILE de 2 argumentos, pero Postgres marca la transacción de solo
-- lectura y la cascada fallaba con:
--   "cannot execute UPDATE in a read-only transaction"
-- El usuario de Auth ya se había borrado, así que el vehículo quedaba huérfano.
--
-- Se recrea el wrapper como VOLATILE (default) manteniendo firma y permisos.
create or replace function public.delete_vehicle_cascade(
  p_vehicle_id text
)
returns jsonb
language sql
volatile
security definer
set search_path = public
as $$
  select public.delete_vehicle_cascade(p_vehicle_id, null::uuid);
$$;

grant execute on function public.delete_vehicle_cascade(text) to authenticated;
