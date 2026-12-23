-- Install before deploying admin-provision-tenant. No backfill.
-- The provisioning rollback deletes either parent and cancels the pending grant.
create table landlord.erp_pending_owners (
    cloud_tenant_id uuid primary key references landlord.tenants(id) on delete cascade,
    user_id uuid not null unique references auth.users(id) on delete cascade
);
alter table landlord.erp_pending_owners enable row level security;
revoke all on landlord.erp_pending_owners from public, anon, authenticated, service_role;
grant insert on landlord.erp_pending_owners to service_role;

create function landlord.apply_initial_erp_owner()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
    cloud_id uuid;
    principal uuid;
    assignment jsonb;
begin
    -- Only a new Cloud Admin registration can have a pending owner.
    select p.cloud_tenant_id, p.user_id into cloud_id, principal
    from landlord.erp_pending_owners p
    where p.cloud_tenant_id::text = new.config->>'cloudAdminTenantId'
    for update;
    if not found then return new; end if;

    if not exists (
        select 1 from landlord.tenants t join auth.users u on u.id = principal
        where t.id = cloud_id and t.slug = new.config->>'cloudAdminCompanyId'
          and t.contracted_product = 'POS_ERP' and t.erp_core_enabled
          and t.erp_ui_enabled and t.customer_erp_access
          and u.deleted_at is null
          and u.raw_app_meta_data->>'cloud_admin_tenant_id' = cloud_id::text
          and u.raw_app_meta_data->>'tenant_id' = cloud_id::text
          -- Before the first mirror, Auth sync may still use the Cloud ID as the ERP alias.
          and coalesce(u.raw_app_meta_data->>'erp_tenant_id', cloud_id::text) = cloud_id::text
    ) or exists (
        select 1 from public.erp_tenants e where e.id <> new.id
          and e.config->>'cloudAdminTenantId' = cloud_id::text
    ) or exists (
        select 1 from public.tenant_memberships where user_id = principal
    ) then
        raise exception 'ERP_INITIAL_OWNER_SCOPE_CONFLICT';
    end if;

    insert into public.tenant_memberships(user_id, tenant_id, role)
    values (principal, new.id, 'owner');
    assignment := public.erp_bootstrap_trusted_owner(principal, new.id);
    if assignment->>'created' is distinct from 'true'
       or assignment->>'name' is distinct from 'admin' then
        raise exception 'ERP_INITIAL_OWNER_ASSIGNMENT_CONFLICT';
    end if;
    delete from landlord.erp_pending_owners where cloud_tenant_id = cloud_id;
    return new;
end;
$$;
revoke all on function landlord.apply_initial_erp_owner() from public, anon, authenticated, service_role;

-- WHEN runs as the inserting role, before entering the privileged function.
create trigger apply_initial_erp_owner after insert on public.erp_tenants
for each row when (
    current_user = 'service_role'
    and new.config->>'activationSource' in ('CLOUD_ADMIN_RPC', 'CLOUD_ADMIN_HTTP', 'CLOUD_ADMIN')
    and new.config->>'erpEnabled' = 'true'
    and new.config->>'cloudAdminTenantId' is not null
) execute function landlord.apply_initial_erp_owner();
