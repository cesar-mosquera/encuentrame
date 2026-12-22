-- Bug encontrado en las pruebas de integración de Edge Functions:
-- devices.auth_user_id tiene FK ON DELETE SET NULL. Cuando GoTrue borra el
-- usuario (delete-device-user -> auth.admin.deleteUser), la cascada corre como
-- supabase_auth_admin, sin JWT y sin service_role. En ese contexto is_admin()
-- devuelve false y el trigger abortaba el DELETE con:
--   "No esta permitido modificar la estructura u organizacion de un dispositivo existente"
-- dejando el usuario de Auth vivo y el dispositivo a medio dar de baja.
--
-- La desvinculación (auth_user_id -> NULL) es una operación de sistema legítima
-- y no permite escalamiento: RLS no da a los dispositivos policy de UPDATE
-- sobre devices, y cualquier reasignación a un usuario NO nulo sigue bloqueada
-- para quien no sea admin. Solo se permite el paso a NULL.
create or replace function public.protect_device_structural_fields()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    if NEW.organization_id is distinct from OLD.organization_id
       or NEW.id is distinct from OLD.id
       or (
         NEW.auth_user_id is distinct from OLD.auth_user_id
         and not (NEW.auth_user_id is null and OLD.auth_user_id is not null)
       ) then
      raise exception 'No esta permitido modificar la estructura u organizacion de un dispositivo existente';
    end if;
  end if;
  return NEW;
end;
$$;
