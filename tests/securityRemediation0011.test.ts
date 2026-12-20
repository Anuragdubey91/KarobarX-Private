import fs from 'node:fs';
import path from 'node:path';
import { saveBusinessAndSettings } from '@/database/repositories/businessRepo';
import {
  authenticateStaffPin,
  getStaffMemberById,
  listStaffMembers,
  saveStaffMember,
} from '@/database/repositories/staffRepo';
import { __setTestDatabase, getDatabase } from '@/database/sqlite';
import { DEFAULT_ROLE_PERMISSIONS, useAuthStore } from '@/stores/authStore';
import { createInMemoryTestDb, teardownTestDb } from './helpers/sqliteTestDb';

describe('Migration 0011 Security Remediation & Client Hardening', () => {
  const m11Path = path.resolve(__dirname, '../supabase/migrations/0011_security_remediation.sql');
  const m11Sql = fs.readFileSync(m11Path, 'utf8');

  beforeEach(() => {
    createInMemoryTestDb();
    useAuthStore.getState().clearSession();
  });

  afterEach(() => {
    teardownTestDb();
    __setTestDatabase(null);
    jest.restoreAllMocks();
  });

  describe('SQL Migration 0011 Structural & Security Guarantees', () => {
    it('A. locks check_and_consume_rate_limit to service_role only with canonical server bounds', () => {
      expect(m11Sql).toContain(
        'revoke all on function public.check_and_consume_rate_limit(text, text, integer, integer, integer) from public, anon, authenticated;',
      );
      expect(m11Sql).toContain(
        'grant execute on function public.check_and_consume_rate_limit(text, text, integer, integer, integer) to service_role;',
      );
      expect(m11Sql).toContain("current_setting('request.jwt.claim.role', true)");
      expect(m11Sql).toContain("current_setting('request.jwt.claims', true)");
      expect(m11Sql).not.toContain('session_user');
      expect(m11Sql).toContain("Unsupported rate-limit action");
      expect(m11Sql).toContain('set search_path = public');
    });

    it('B. enforces server-authoritative pricing_plans and platform_payment_settings terms on payment_orders', () => {
      expect(m11Sql).toContain('create table if not exists public.platform_payment_settings');
      expect(m11Sql).toContain('create or replace function public.enforce_payment_order_plan_snapshot()');
      expect(m11Sql).toContain('create trigger trg_enforce_payment_order_plan_snapshot');
      expect(m11Sql).toContain('new.merchant_upi_id := trim(v_platform_upi);');
      expect(m11Sql).toContain('new.expected_amount := v_plan.price_inr;');
      expect(m11Sql).toContain('new.plan_duration_days := v_plan.duration_days;');
      expect(m11Sql).toContain("Submitted payment amount must be greater than zero.");
      expect(m11Sql).not.toContain('new.submitted_amount := v_plan.price_inr;');
      expect(m11Sql).toContain('v_order.expected_amount is distinct from v_plan.price_inr');
      expect(m11Sql).toContain('v_order.submitted_amount is distinct from v_plan.price_inr');
      expect(m11Sql).toContain('create sequence if not exists public.karobarx_license_seq');
      expect(m11Sql).toContain("nextval('public.karobarx_license_seq')");
    });

    it('C. installs cross-tenant parent validation trigger across all child business tables', () => {
      expect(m11Sql).toContain('create or replace function public.enforce_same_business_parent()');
      expect(m11Sql).toContain('create trigger trg_enforce_same_business_parent');
      for (const tbl of [
        'products',
        'inventory_movements',
        'sales',
        'sale_items',
        'sale_payments',
        'sale_audit_logs',
        'held_bills',
        'purchases',
        'purchase_items',
        'purchase_payments',
        'expenses',
        'customer_ledger',
        'supplier_ledger',
        'quotations',
        'quotation_items',
        'delivery_orders',
        'delivery_order_items',
        'staff_activity_logs',
      ]) {
        expect(m11Sql).toContain(`'${tbl}'`);
      }
      expect(m11Sql).toContain('new.quotation_id');
      expect(m11Sql).toContain('new.delivery_order_id');
      expect(m11Sql).toContain("v_staff_id uuid := null;");
    });

    it('D. removes direct hard DELETE policy on businesses and prevents owner reassignment', () => {
      expect(m11Sql).toContain('drop policy if exists "Users can delete own businesses" on public.businesses;');
      expect(m11Sql).toContain('create trigger trg_immutable_business_owner');
      expect(m11Sql).toContain('revoke all on function public.delete_my_account() from public, anon;');
      expect(m11Sql).toContain('grant execute on function public.delete_my_account() to authenticated;');
    });

    it('E. revokes client SELECT on staff_members.pin_hash and rate-limits verify_staff_pin without rolling back lockout writes', () => {
      expect(m11Sql).toContain('revoke select on public.staff_members from public, anon, authenticated;');
      expect(m11Sql).toMatch(/grant select \(\s*id, business_id, name, phone, email, role, permissions_json, is_active, created_at, updated_at, deleted_at\s*\) on public\.staff_members to authenticated;/);
      expect(m11Sql).toContain('create or replace function public.verify_staff_pin(');
      expect(m11Sql).toContain('returns jsonb');
      expect(m11Sql).toContain('pg_advisory_xact_lock(hashtextextended(v_key, 0))');
      expect(m11Sql).toContain('pg_advisory_xact_lock(hashtextextended(v_bucket, 0))');
      expect(m11Sql).toContain('v_has_rl := found;');
      expect(m11Sql).toContain('staff_pin_rate_limited');
      expect(m11Sql).toContain('delete from public.api_rate_limits where bucket_key = v_bucket;');
      expect(m11Sql).toContain('revoke all on function public.verify_staff_pin(uuid, text) from public, anon;');

      // Extract verify_staff_pin body (ignoring comments) and confirm no RAISE EXCEPTION follows any api_rate_limits write
      const fnStart = m11Sql.indexOf('create or replace function public.verify_staff_pin(');
      const fnEnd = m11Sql.indexOf('revoke all on function public.verify_staff_pin(');
      const fnBodyNoComments = m11Sql
        .slice(fnStart, fnEnd)
        .replace(/--.*$/gm, '');
      const firstWriteIdx = fnBodyNoComments.indexOf('insert into public.api_rate_limits');
      const lastRaiseIdx = fnBodyNoComments.lastIndexOf('raise exception');
      expect(firstWriteIdx).toBeGreaterThan(-1);
      expect(lastRaiseIdx).toBeGreaterThan(-1);
      expect(lastRaiseIdx).toBeLessThan(firstWriteIdx);
    });

    it('F. grants salesmen SELECT on own registered shops and blocks cross-tenant shops.business_id insert', () => {
      expect(m11Sql).toContain('create policy "shops_isolation_policy" on public.shops');
      expect(m11Sql).toContain('create policy "shops_self_insert" on public.shops');
      expect(m11Sql).toContain('and (business_id is null or public.is_business_owner(business_id))');
      expect(m11Sql).toContain('public.is_salesman()');
      expect(m11Sql).toContain('and registered_by_id = auth.uid()');
      expect(m11Sql).toContain("and registered_by_role = 'salesman'");
    });

    it('G. enforces single active release, license payment FK/uniqueness, pending ledger guard, and RPC hardening', () => {
      expect(m11Sql).toContain('create unique index if not exists idx_pg_app_releases_single_active');
      expect(m11Sql).toContain('add constraint fk_licenses_payment_order');
      expect(m11Sql).toContain('create unique index if not exists idx_pg_licenses_unique_payment_order');
      expect(m11Sql).toContain('create trigger trg_guard_pending_customer_ledger');
      expect(m11Sql).toContain('create or replace function public.upsert_business_with_settings(');
      expect(m11Sql).toContain('revoke all on function public.upsert_business_with_settings(jsonb, jsonb) from public, anon;');
    });
  });

  describe('Edge Functions Trusted Rate Limiting Verification', () => {
    it('routes check_and_consume_rate_limit exclusively through SUPABASE_SERVICE_ROLE_KEY inside Edge Functions', () => {
      const fnNames = [
        'auth-rate-guard',
        'admin-verify-payment',
        'verify-upi-payment',
        'check-app-update',
      ];
      for (const fn of fnNames) {
        const src = fs.readFileSync(
          path.resolve(__dirname, `../supabase/functions/${fn}/index.ts`),
          'utf8',
        );
        expect(src).toContain("Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')");
        expect(src).toContain("serviceClient.rpc('check_and_consume_rate_limit'");
        expect(src).toContain('status: 503');
      }

      const authRateGuard = fs.readFileSync(
        path.resolve(__dirname, '../supabase/functions/auth-rate-guard/index.ts'),
        'utf8',
      );
      expect(authRateGuard).toContain('AUTH_REQUIRED_ACTIONS');
      expect(authRateGuard).toContain("userClient.auth.getUser()");
    });
  });

  describe('Client Staff PIN Masking & Sync Safety', () => {
    it('masks pin_hash from UI repository reads while preserving local PIN verification across updates', async () => {
      const { business } = await saveBusinessAndSettings({
        owner_id: 'owner-pin-mask',
        name: 'Safe Pin Store',
        owner_name: 'Owner',
        category: 'Kirana',
        phone: '9888888888',
        currency: 'INR',
        financial_year: '2026-2027',
        invoice_prefix: 'SP',
        gst_enabled: false,
        default_gst_rate: 0,
        allow_negative_stock: false,
      });

      const created = await saveStaffMember({
        businessId: business.id,
        name: 'Cashier Meera',
        role: 'cashier',
        pin: '2580',
        permissions: DEFAULT_ROLE_PERMISSIONS.cashier,
      });
      expect(created.pin_hash).toBe('');

      const list = await listStaffMembers(business.id);
      expect(list).toHaveLength(1);
      expect(list[0].pin_hash).toBe('');

      const fetched = await getStaffMemberById(created.id);
      expect(fetched?.pin_hash).toBe('');

      // Updating permissions without re-entering PIN keeps authentication working
      await saveStaffMember({
        id: created.id,
        businessId: business.id,
        name: 'Cashier Meera Updated',
        role: 'manager',
        permissions: DEFAULT_ROLE_PERMISSIONS.manager,
      });

      const authed = await authenticateStaffPin(business.id, '2580');
      expect(authed.name).toBe('Cashier Meera Updated');
      expect(authed.pin_hash).toBe('');
    });

    it('pulls only non-secret staff_members columns during sync and preserves local pin_hash', async () => {
      const { business } = await saveBusinessAndSettings({
        owner_id: 'owner-sync-pin',
        name: 'Sync Pin Store',
        owner_name: 'Owner',
        category: 'Kirana',
        phone: '9777777771',
        currency: 'INR',
        financial_year: '2026-2027',
        invoice_prefix: 'SY',
        gst_enabled: false,
        default_gst_rate: 0,
        allow_negative_stock: false,
      });

      const localStaff = await saveStaffMember({
        businessId: business.id,
        name: 'Existing Staff',
        role: 'cashier',
        pin: '1357',
        permissions: DEFAULT_ROLE_PERMISSIONS.cashier,
      });

      // Clear outbox so only pull is exercised
      const db = await getDatabase();
      await db.runAsync('DELETE FROM sync_outbox');

      const staffSelectCols: string[] = [];
      const remoteNewStaffId = '11111111-2222-4333-8444-555555555555';
      const futureTs = new Date(Date.now() + 60_000).toISOString();

      const mockClient = {
        auth: {
          getSession: async () => ({ data: { session: { user: { id: 'owner-sync-pin' } } } }),
        },
        from: (table: string) => ({
          select: (cols: string) => {
            if (table === 'staff_members') {
              staffSelectCols.push(cols);
            }
            return {
              eq: () => ({
                gt: () => ({
                  order: () => ({
                    limit: async () => {
                      if (table !== 'staff_members') return { data: [], error: null };
                      return {
                        data: [
                          {
                            id: localStaff.id,
                            business_id: business.id,
                            name: 'Existing Staff Renamed Remotely',
                            phone: null,
                            email: null,
                            role: 'cashier',
                            permissions_json: JSON.stringify(DEFAULT_ROLE_PERMISSIONS.cashier),
                            is_active: true,
                            created_at: localStaff.created_at,
                            updated_at: futureTs,
                            deleted_at: null,
                          },
                          {
                            id: remoteNewStaffId,
                            business_id: business.id,
                            name: 'Second Device Staff',
                            phone: null,
                            email: null,
                            role: 'manager',
                            permissions_json: JSON.stringify(DEFAULT_ROLE_PERMISSIONS.manager),
                            is_active: true,
                            created_at: futureTs,
                            updated_at: futureTs,
                            deleted_at: null,
                          },
                        ],
                        error: null,
                      };
                    },
                  }),
                }),
              }),
            };
          },
        }),
      };

      await new Promise<void>((resolve, reject) => {
        jest.isolateModules(() => {
          void (async () => {
            try {
              const isolatedSqlite = require('@/database/sqlite');
              isolatedSqlite.__setTestDatabase(db);
              jest.doMock('expo-network', () => ({
                NetworkStateType: { WIFI: 'WIFI' },
                getNetworkStateAsync: jest.fn(async () => ({
                  isConnected: true,
                  isInternetReachable: true,
                  type: 'WIFI',
                })),
              }));
              jest.doMock('@/services/supabase', () => ({
                isSupabaseConfigured: true,
                getSupabase: () => mockClient,
              }));
              const { syncNow } = require('@/services/syncEngine');
              const res = await syncNow(business.id);
              expect(res).toMatchObject({ status: 'synced' });
              resolve();
            } catch (err) {
              reject(err);
            }
          })();
        });
      });

      expect(staffSelectCols[0]).toBe(
        'id, business_id, name, phone, email, role, permissions_json, is_active, created_at, updated_at, deleted_at',
      );
      expect(staffSelectCols[0]).not.toContain('pin_hash');

      // Existing staff kept their local PIN hash even after remote rename pull
      const authedExisting = await authenticateStaffPin(business.id, '1357');
      expect(authedExisting.name).toBe('Existing Staff Renamed Remotely');

      // Newly synced staff row uses safe remote placeholder instead of exposing a hash
      const rawNew = await db.getFirstAsync<{ pin_hash: string }>(
        'SELECT pin_hash FROM staff_members WHERE id = ?',
        remoteNewStaffId,
      );
      expect(rawNew?.pin_hash).toBe('__PIN_SET_REMOTELY__');

      // Deactivating & then editing metadata on secondary device preserves isActive=false and pushes UPDATE (not UPSERT)
      await saveStaffMember({
        id: remoteNewStaffId,
        businessId: business.id,
        name: 'Second Device Staff',
        role: 'manager',
        permissions: DEFAULT_ROLE_PERMISSIONS.manager,
        isActive: false,
      });
      const editedInactive = await saveStaffMember({
        id: remoteNewStaffId,
        businessId: business.id,
        name: 'Second Device Staff Renamed',
        role: 'cashier',
        permissions: DEFAULT_ROLE_PERMISSIONS.cashier,
      });
      expect(editedInactive.is_active).toBe(false);

      const updateCalls: Array<{ table: string; payload: Record<string, unknown> }> = [];
      const upsertCalls: Array<{ table: string; payload: Record<string, unknown> }> = [];
      const pushMockClient = {
        auth: {
          getSession: async () => ({ data: { session: { user: { id: 'owner-sync-pin' } } } }),
        },
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
              gt: () => ({
                order: () => ({
                  limit: async () => ({ data: [], error: null }),
                }),
              }),
            }),
          }),
          update: (payload: Record<string, unknown>) => {
            updateCalls.push({ table, payload });
            return {
              eq: () => ({
                eq: async () => ({ error: null }),
              }),
            };
          },
          upsert: async (payload: Record<string, unknown>) => {
            upsertCalls.push({ table, payload });
            return { error: null };
          },
        }),
      };

      await new Promise<void>((resolve, reject) => {
        jest.isolateModules(() => {
          void (async () => {
            try {
              const isolatedSqlite = require('@/database/sqlite');
              isolatedSqlite.__setTestDatabase(db);
              jest.doMock('expo-network', () => ({
                NetworkStateType: { WIFI: 'WIFI' },
                getNetworkStateAsync: jest.fn(async () => ({
                  isConnected: true,
                  isInternetReachable: true,
                  type: 'WIFI',
                })),
              }));
              jest.doMock('@/services/supabase', () => ({
                isSupabaseConfigured: true,
                getSupabase: () => pushMockClient,
              }));
              const { syncNow } = require('@/services/syncEngine');
              const pushRes = await syncNow(business.id);
              expect(pushRes).toMatchObject({ status: 'synced' });
              resolve();
            } catch (err) {
              reject(err);
            }
          })();
        });
      });

      expect(upsertCalls.some((c) => c.table === 'staff_members')).toBe(false);
      expect(updateCalls).toHaveLength(2);
      expect(updateCalls[0].table).toBe('staff_members');
      expect(updateCalls[0].payload).not.toHaveProperty('pin_hash');
      expect(updateCalls[0].payload.is_active).toBe(false);
      expect(updateCalls[1].table).toBe('staff_members');
      expect(updateCalls[1].payload).not.toHaveProperty('pin_hash');
      expect(updateCalls[1].payload.is_active).toBe(false);
      expect(updateCalls[1].payload.name).toBe('Second Device Staff Renamed');
    });

    it('handles verify_staff_pin JSONB verified, wrong-PIN, rate-limited, and offline responses properly', async () => {
      const { business } = await saveBusinessAndSettings({
        owner_id: 'owner-verify-rpc',
        name: 'Verify RPC Store',
        owner_name: 'Owner',
        category: 'Kirana',
        phone: '9666666661',
        currency: 'INR',
        financial_year: '2026-2027',
        invoice_prefix: 'VR',
        gst_enabled: false,
        default_gst_rate: 0,
        allow_negative_stock: false,
      });

      const db = await getDatabase();
      let mockRpcImpl: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }> =
        async () => ({ data: null, error: null });

      await new Promise<void>((resolve, reject) => {
        jest.isolateModules(() => {
          void (async () => {
            try {
              const isolatedSqlite = require('@/database/sqlite');
              isolatedSqlite.__setTestDatabase(db);
              jest.doMock('@/services/supabase', () => ({
                isSupabaseConfigured: true,
                getSupabase: () => ({
                  rpc: (fn: string, args: Record<string, unknown>) => mockRpcImpl(fn, args),
                }),
              }));
              const isolatedStaffRepo = require('@/database/repositories/staffRepo');

              // 1. Server returns remaining_attempts=2 -> error reports bounded remaining attempts
              mockRpcImpl = async () => ({
                data: {
                  verified: false,
                  rate_limited: false,
                  remaining_attempts: 2,
                  retry_after_seconds: 0,
                  staff: null,
                },
                error: null,
              });
              await expect(isolatedStaffRepo.authenticateStaffPin(business.id, '9999')).rejects.toThrow(
                '2 attempt(s) left before cooldown',
              );

              // 2. Server returns rate_limited=true -> throws distinct lockout error even if local device had <5 attempts
              mockRpcImpl = async () => ({
                data: {
                  verified: false,
                  rate_limited: true,
                  remaining_attempts: 0,
                  retry_after_seconds: 120,
                  staff: null,
                },
                error: null,
              });
              await expect(isolatedStaffRepo.authenticateStaffPin(business.id, '1234')).rejects.toThrow(
                'Too many invalid staff PIN attempts. Locked for 120s.',
              );

              // 3. Server returns verified=true -> authenticates cleanly without pin_hash and clears local bucket
              mockRpcImpl = async () => ({
                data: {
                  verified: true,
                  rate_limited: false,
                  remaining_attempts: 5,
                  retry_after_seconds: 0,
                  staff: {
                    id: 'remote-staff-1',
                    name: 'Cloud Verified Cashier',
                    role: 'cashier',
                    permissions_json: JSON.stringify(DEFAULT_ROLE_PERMISSIONS.cashier),
                    is_active: true,
                  },
                },
                error: null,
              });
              const staff = await isolatedStaffRepo.authenticateStaffPin(business.id, '1234');
              expect(staff.name).toBe('Cloud Verified Cashier');
              expect(staff.pin_hash).toBe('');

              resolve();
            } catch (err) {
              reject(err);
            }
          })();
        });
      });
    });
  });
});
