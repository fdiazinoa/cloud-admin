-- Disposable empty PostgreSQL only. From repository root, pass the ERP
-- bootstrap function DDL as -v bootstrap=/absolute/path/bootstrap.sql.
\set ON_ERROR_STOP on
begin;
create role anon;
create role authenticated;
create role service_role bypassrls;
create schema auth;
create schema landlord;
create table auth.users(id uuid primary key,raw_app_meta_data jsonb,deleted_at timestamptz);
create table landlord.tenants(id uuid primary key,slug text,contracted_product text,erp_core_enabled boolean,erp_ui_enabled boolean,customer_erp_access boolean);
create table public.erp_tenants(id uuid primary key default gen_random_uuid(),config jsonb);
create table public.erp_companies(id uuid primary key,tenant_id uuid);
create table public.erp_roles(id uuid primary key default gen_random_uuid(),name text,tenant_id uuid,is_system boolean,permissions jsonb);
create table public.erp_user_roles(user_id uuid primary key,tenant_id uuid,role_id uuid,company_id uuid);
create table public.erp_user_organization_access(user_id uuid,tenant_id uuid,company_scope text);
create table public.tenant_memberships(user_id uuid,tenant_id uuid references public.erp_tenants,role text, primary key (user_id,tenant_id));
grant usage on schema landlord to service_role;
grant insert on public.erp_tenants to service_role,authenticated;
\i :bootstrap
\i supabase/migrations/20261223133346_initial_erp_owner.sql

do $test$
declare
    cloud_id uuid := gen_random_uuid();
    principal uuid := gen_random_uuid();
    target uuid := gen_random_uuid();
    legacy uuid := gen_random_uuid();
    cfg jsonb := jsonb_build_object('cloudAdminTenantId',cloud_id,'cloudAdminCompanyId','demo',
                                    'erpEnabled',true,'activationSource','CLOUD_ADMIN_RPC');
begin
    assert not has_table_privilege('authenticated','landlord.erp_pending_owners','INSERT');
    assert not has_table_privilege('anon','landlord.erp_pending_owners','INSERT');
    insert into landlord.tenants values(cloud_id,'demo','POS_ERP',true,true,true);
    insert into auth.users values(principal,jsonb_build_object('tenant_id',cloud_id,'cloud_admin_tenant_id',cloud_id),null);
    set local role service_role;
    insert into landlord.erp_pending_owners values(cloud_id,principal);
    insert into public.erp_tenants values(legacy,'{}');
    insert into public.erp_tenants(config) values(cfg || '{"activationSource":"POS_CLOUD_STAGING","erpEnabled":false,"cloudAdminTenantId":"other"}');
    reset role;
    update public.erp_tenants set config = cfg where id = legacy;
    assert not exists(select from public.tenant_memberships);
    begin
        set local role service_role;
        insert into public.erp_tenants values(target,cfg);
        raise exception 'duplicate mirror accepted';
    exception when raise_exception then
        if sqlerrm <> 'ERP_INITIAL_OWNER_SCOPE_CONFLICT' then raise; end if;
    end;
    update public.erp_tenants set config = '{}' where id = legacy;
    update auth.users set raw_app_meta_data = raw_app_meta_data || jsonb_build_object('erp_tenant_id',legacy);
    begin
        set local role service_role;
        insert into public.erp_tenants values(target,cfg);
        raise exception 'foreign ERP alias accepted';
    exception when raise_exception then
        if sqlerrm <> 'ERP_INITIAL_OWNER_SCOPE_CONFLICT' then raise; end if;
    end;
    update auth.users set raw_app_meta_data = raw_app_meta_data - 'erp_tenant_id';
    insert into public.erp_user_organization_access values(principal,target,'LIMITED');
    begin
        set local role service_role;
        insert into public.erp_tenants values(target,cfg);
        raise exception 'restricted account accepted';
    exception when insufficient_privilege then
        if sqlerrm <> 'ERP_BOOTSTRAP_OWNER_REQUIRED' then raise; end if;
    end;
    assert not exists(select from public.erp_tenants where id = target);
    assert not exists(select from public.tenant_memberships);
    assert exists(select from landlord.erp_pending_owners where user_id = principal);
    delete from public.erp_user_organization_access where user_id = principal;
    -- Exercise a clean first activation, then roll it back to repeat with the Cloud alias.
    begin
        set local role service_role;
        insert into public.erp_tenants values(target,cfg);
        reset role;
        assert exists(select from public.erp_user_roles where user_id = principal and tenant_id = target);
        raise exception 'repeat with alias';
    exception when raise_exception then
        if sqlerrm <> 'repeat with alias' then raise; end if;
    end;
    update auth.users set raw_app_meta_data = raw_app_meta_data || jsonb_build_object('erp_tenant_id',cloud_id);
    set local role service_role;
    insert into public.erp_tenants values(target,cfg);
    insert into public.erp_tenants(config) values(cfg);
    reset role;
    assert not exists(select from landlord.erp_pending_owners);
    assert (select count(*) from public.tenant_memberships) = 1;
    assert (select count(*) from public.erp_user_roles) = 1;
    assert exists(select from public.tenant_memberships m join public.erp_user_roles a using(user_id,tenant_id)
                  join public.erp_roles r on r.id=a.role_id and r.tenant_id=m.tenant_id
                  where m.tenant_id=target and m.user_id=principal and m.role='owner' and r.name='admin');
end;
$test$;
rollback;
