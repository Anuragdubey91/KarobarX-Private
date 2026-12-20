import { type Href, router } from 'expo-router';
import { LifeBuoy, RefreshCw, Users } from 'lucide-react-native';
import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { AdminCloudStatusBar, AdminPaginationBar } from '@/components/admin/AdminListControls';
import { AdminShell } from '@/components/admin/AdminShell';
import { Badge, Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { Input } from '@/components/ui/Input';
import { KeyboardSafeModal } from '@/components/ui/KeyboardSafeModal';
import { SearchBar } from '@/components/ui/SearchBar';
import { Radii, Spacing, Typography } from '@/constants/theme';
import {
  createSalesman,
  listAuditLogsPage,
  listSalesmen,
  listShopsWithLicenseStatusPage,
  listSupportTicketsPage,
  replySupportTicket,
  type ShopWithLicenseSummary,
} from '@/database/repositories/adminRepo';
import { useAppTheme } from '@/hooks/useAppTheme';
import { useAdminStore } from '@/stores/adminStore';
import { useToastStore } from '@/stores/toastStore';
import type { AdminActivityLogRecord, SalesmanRecord, SupportTicketRecord } from '@/types/database';

type TabKey = 'customers' | 'tickets' | 'salesmen' | 'audit';

export default function AdminSupportAndLogsScreen() {
  const { colors } = useAppTheme();
  const session = useAdminStore((s) => s.session);
  const showToast = useToastStore((s) => s.show);

  const [tab, setTab] = useState<TabKey>('customers');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [dataSource, setDataSource] = useState<'supabase' | 'sqlite_cache'>('sqlite_cache');
  const [cloudWarning, setCloudWarning] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const [customers, setCustomers] = useState<ShopWithLicenseSummary[]>([]);
  const [tickets, setTickets] = useState<SupportTicketRecord[]>([]);
  const [salesmen, setSalesmen] = useState<SalesmanRecord[]>([]);
  const [logs, setLogs] = useState<AdminActivityLogRecord[]>([]);

  const PAGE_SIZE = 25;

  const [replyTarget, setReplyTarget] = useState<SupportTicketRecord | null>(null);
  const [replyText, setReplyText] = useState('');
  const [resolveFlag, setResolveFlag] = useState(true);

  const [salesmanName, setSalesmanName] = useState('');
  const [salesmanPhone, setSalesmanPhone] = useState('');
  const [salesmanTerritory, setSalesmanTerritory] = useState('');
  const [addingSalesman, setAddingSalesman] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [cRes, tRes, s, lRes] = await Promise.all([
        listShopsWithLicenseStatusPage({ page: tab === 'customers' ? page : 0, pageSize: PAGE_SIZE, search: tab === 'customers' ? search : '' }),
        listSupportTicketsPage({ page: tab === 'tickets' ? page : 0, pageSize: PAGE_SIZE, search: tab === 'tickets' ? search : '' }),
        listSalesmen(),
        listAuditLogsPage({ page: tab === 'audit' ? page : 0, pageSize: PAGE_SIZE, search: tab === 'audit' ? search : '' }),
      ]);
      setCustomers(cRes.items);
      setTickets(tRes.items);
      setSalesmen(s);
      setLogs(lRes.items);
      const activePageRes = tab === 'customers' ? cRes : tab === 'tickets' ? tRes : tab === 'audit' ? lRes : null;
      if (activePageRes) {
        setTotalCount(activePageRes.totalCount);
        setHasMore(activePageRes.hasMore);
        setDataSource(activePageRes.source);
        setCloudWarning(activePageRes.warning ?? null);
      } else {
        setTotalCount(s.length);
        setHasMore(false);
        setDataSource(cRes.source);
        setCloudWarning(cRes.warning ?? null);
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to load support and audit records');
    } finally {
      setLoading(false);
    }
  }, [page, search, tab]);

  useEffect(() => {
    if (session?.role !== 'super_admin') return;
    let active = true;
    Promise.all([
      listShopsWithLicenseStatusPage({ page: tab === 'customers' ? page : 0, pageSize: PAGE_SIZE, search: tab === 'customers' ? search : '' }),
      listSupportTicketsPage({ page: tab === 'tickets' ? page : 0, pageSize: PAGE_SIZE, search: tab === 'tickets' ? search : '' }),
      listSalesmen(),
      listAuditLogsPage({ page: tab === 'audit' ? page : 0, pageSize: PAGE_SIZE, search: tab === 'audit' ? search : '' }),
    ])
      .then(([cRes, tRes, s, lRes]) => {
        if (!active) return;
        setLoadError(null);
        setCustomers(cRes.items);
        setTickets(tRes.items);
        setSalesmen(s);
        setLogs(lRes.items);
        const activePageRes = tab === 'customers' ? cRes : tab === 'tickets' ? tRes : tab === 'audit' ? lRes : null;
        if (activePageRes) {
          setTotalCount(activePageRes.totalCount);
          setHasMore(activePageRes.hasMore);
          setDataSource(activePageRes.source);
          setCloudWarning(activePageRes.warning ?? null);
        } else {
          setTotalCount(s.length);
          setHasMore(false);
          setDataSource(cRes.source);
          setCloudWarning(cRes.warning ?? null);
        }
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setLoadError(err instanceof Error ? err.message : 'Unable to load support and audit records');
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [page, search, session?.role, tab]);

  const handleSendReply = async () => {
    if (!replyTarget || !session) return;
    if (!replyText.trim()) {
      showToast('error', 'Enter a reply message');
      return;
    }
    try {
      await replySupportTicket({
        actor: { id: session.userId, label: session.fullName, role: session.role },
        ticketId: replyTarget.id,
        reply: replyText,
        markResolved: resolveFlag,
      });
      setReplyTarget(null);
      setReplyText('');
      await loadAll();
      showToast('success', 'Support reply saved');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Reply failed');
    }
  };

  const handleCreateSalesman = async () => {
    if (!session) return;
    setAddingSalesman(true);
    try {
      await createSalesman({
        actor: { id: session.userId, label: session.fullName, role: session.role },
        name: salesmanName,
        phone: salesmanPhone,
        territory: salesmanTerritory,
      });
      setSalesmanName('');
      setSalesmanPhone('');
      setSalesmanTerritory('');
      await loadAll();
      showToast('success', 'Salesman profile added');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Could not add salesman');
    } finally {
      setAddingSalesman(false);
    }
  };

  return (
    <AdminShell
      title="Customers, Support, Sales Team & Audit Logs"
      subtitle="Customer directory, real support tickets, salesman onboarding roster, and immutable Admin audit trail"
      headerAction={
        <Button
          title="Refresh"
          variant="outline"
          size="sm"
          icon={<RefreshCw size={14} color={colors.textPrimary} />}
          onPress={loadAll}
          loading={loading}
        />
      }
    >
      <View style={{ gap: Spacing.md }}>
        <AdminCloudStatusBar source={dataSource} warning={cloudWarning} error={loadError} />

        {tab !== 'salesmen' ? (
          <SearchBar
            value={search}
            onChangeText={(txt) => {
              setPage(0);
              setSearch(txt);
            }}
            placeholder="Search customers, support tickets, or audit actions..."
          />
        ) : null}

        <View style={styles.tabRow}>
          {(
            [
              { id: 'customers', label: `Customers (${customers.length})` },
              { id: 'tickets', label: `Support (${tickets.length})` },
              { id: 'salesmen', label: `Sales Team (${salesmen.length})` },
              { id: 'audit', label: `Audit Logs (${logs.length})` },
            ] as const
          ).map((item) => {
            const active = tab === item.id;
            return (
              <Pressable
                key={item.id}
                onPress={() => {
                  setPage(0);
                  setTab(item.id);
                }}
                style={[
                  styles.tabChip,
                  {
                    backgroundColor: active ? colors.primarySoft : colors.surfaceMuted,
                    borderColor: active ? colors.primary : colors.border,
                  },
                ]}
              >
                <Text style={{ fontSize: 12, fontWeight: active ? '700' : '600', color: active ? colors.primary : colors.textSecondary }}>
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {tab === 'customers' ? (
          customers.length === 0 ? (
            <EmptyState
              icon={<Users size={24} color={colors.textMuted} />}
              title="No customers registered yet"
              description="Registered shopkeepers appear here with their license and login status."
            />
          ) : (
            customers.map((c) => (
              <Card key={c.shop.id}>
                <View style={styles.rowBetween}>
                  <View style={{ flex: 1 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary }}>
                        {c.shop.owner_name} • {c.shop.shop_name}
                      </Text>
                      <Badge label={c.shop.shop_code} tone="neutral" />
                      <Badge
                        label={`Login: ${c.shop.login_status.toUpperCase()}`}
                        tone={c.shop.login_status === 'active' ? 'success' : 'danger'}
                      />
                    </View>
                    <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 3 }}>
                      {c.shop.phone} {c.shop.email ? `• ${c.shop.email}` : ''} • Plan: {c.latestLicense?.plan_name ?? 'Trial'} • Expiry: {(c.latestLicense?.expiry_date ?? c.shop.trial_expires_at)?.slice(0, 10) ?? '-'}
                    </Text>
                  </View>
                  <Button title="Manage Shop" size="sm" variant="outline" onPress={() => router.push('/admin/shops' as Href)} />
                </View>
              </Card>
            ))
          )
        ) : null}

        {tab === 'tickets' ? (
          tickets.length === 0 ? (
            <EmptyState
              icon={<LifeBuoy size={24} color={colors.textMuted} />}
              title="No support requests"
              description="Customer support tickets submitted from the KarobarX app appear here."
            />
          ) : (
            tickets.map((t) => (
              <Card key={t.id}>
                <View style={styles.rowBetween}>
                  <View style={{ flex: 1 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary }}>
                        {t.ticket_code} • {t.category}
                      </Text>
                      <Badge
                        label={t.status.toUpperCase()}
                        tone={t.status === 'resolved' ? 'success' : t.status === 'replied' ? 'primary' : 'warning'}
                      />
                    </View>
                    <Text style={{ fontSize: 12, color: colors.textSecondary, marginTop: 3 }}>
                      {t.customer_name} ({t.shop_name} • {t.phone}) • {t.created_at.slice(0, 10)}
                    </Text>
                    <Text style={{ fontSize: 12, color: colors.textPrimary, marginTop: 6 }}>{t.message}</Text>
                    {t.admin_reply ? (
                      <Text style={{ fontSize: 12, color: colors.primary, marginTop: 6 }}>
                        Admin Reply ({t.replied_by}): {t.admin_reply}
                      </Text>
                    ) : null}
                  </View>
                  <Button
                    title={t.admin_reply ? 'Update Reply' : 'Reply / Resolve'}
                    size="sm"
                    onPress={() => {
                      setReplyTarget(t);
                      setReplyText(t.admin_reply ?? '');
                      setResolveFlag(true);
                    }}
                  />
                </View>
              </Card>
            ))
          )
        ) : null}

        {tab === 'salesmen' ? (
          <View style={{ gap: Spacing.md }}>
            <Card>
              <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
                Register Sales Team Member
              </Text>
              <Text style={{ fontSize: 12, color: colors.textMuted, marginBottom: 10 }}>
                Salesmen can submit registrations & track own status only. Payment approvals, pricing, and license activation are locked to Super Admin.
              </Text>
              <Input label="Salesman Name *" value={salesmanName} onChangeText={setSalesmanName} placeholder="e.g. Amit Verma" />
              <Input label="Mobile Number *" value={salesmanPhone} onChangeText={setSalesmanPhone} keyboardType="phone-pad" placeholder="9876543210" />
              <Input label="Territory / Area" value={salesmanTerritory} onChangeText={setSalesmanTerritory} placeholder="e.g. Jaipur West" />
              <Button title="Add Salesman" onPress={handleCreateSalesman} loading={addingSalesman} />
            </Card>

            {salesmen.map((s) => (
              <Card key={s.id}>
                <View style={styles.rowBetween}>
                  <View>
                    <Text style={{ fontSize: 13, fontWeight: '700', color: colors.textPrimary }}>{s.name}</Text>
                    <Text style={{ fontSize: 12, color: colors.textMuted }}>
                      {s.phone} {s.territory ? `• ${s.territory}` : ''}
                    </Text>
                  </View>
                  <Badge label={s.is_active ? 'ACTIVE' : 'INACTIVE'} tone={s.is_active ? 'success' : 'neutral'} />
                </View>
              </Card>
            ))}
          </View>
        ) : null}

        {tab === 'audit' ? (
          <Card>
            <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 4 }]}>
              Immutable Admin Activity Logs
            </Text>
            <Text style={{ fontSize: 11, color: colors.textMuted, marginBottom: 10 }}>
              Append-only security trail. Records cannot be edited or deleted from the UI.
            </Text>
            {logs.length === 0 ? (
              <Text style={{ fontSize: 12, color: colors.textMuted }}>No audit entries recorded yet.</Text>
            ) : (
              logs.map((log) => (
                <View key={log.id} style={[styles.logRow, { borderBottomColor: colors.border }]}>
                  <Text style={{ fontSize: 12, fontWeight: '700', color: colors.textPrimary }}>
                    {log.action.toUpperCase()} • {log.target_type}:{log.target_id}
                  </Text>
                  <Text style={{ fontSize: 11, color: colors.textSecondary, marginTop: 2 }}>
                    By {log.admin_label} • {new Date(log.created_at).toLocaleString()}
                  </Text>
                  {log.previous_value || log.new_value || log.reason ? (
                    <Text style={{ fontSize: 11, color: colors.textMuted, marginTop: 2 }}>
                      {log.previous_value ? `${log.previous_value} → ` : ''}
                      {log.new_value ?? ''}
                      {log.reason ? ` (${log.reason})` : ''}
                    </Text>
                  ) : null}
                </View>
              ))
            )}
          </Card>
        ) : null}

        {tab !== 'salesmen' ? (
          <AdminPaginationBar
            page={page}
            pageSize={PAGE_SIZE}
            totalCount={totalCount}
            hasMore={hasMore}
            loading={loading}
            onPageChange={setPage}
          />
        ) : null}
      </View>

      <KeyboardSafeModal
        visible={Boolean(replyTarget)}
        variant="center"
        animationType="fade"
        onRequestClose={() => setReplyTarget(null)}
      >
        {replyTarget ? (
          <View style={[styles.modalCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <Text style={[Typography.h3, { color: colors.textPrimary, marginBottom: 8 }]}>
              Reply to {replyTarget.ticket_code}
            </Text>
            <Input label="Admin Reply *" value={replyText} onChangeText={setReplyText} multiline />
            <Pressable
              onPress={() => setResolveFlag((v) => !v)}
              style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 12 }}
            >
              <Badge label={resolveFlag ? 'MARK RESOLVED: YES' : 'KEEP REPLIED ONLY'} tone={resolveFlag ? 'success' : 'warning'} />
            </Pressable>
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Button title="Cancel" variant="outline" onPress={() => setReplyTarget(null)} style={{ flex: 1 }} />
              <Button title="Send Reply" onPress={handleSendReply} style={{ flex: 1 }} />
            </View>
          </View>
        ) : null}
      </KeyboardSafeModal>
    </AdminShell>
  );
}

const styles = StyleSheet.create({
  tabRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  tabChip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: Radii.md,
    borderWidth: 1,
  },
  rowBetween: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 10,
    flexWrap: 'wrap',
  },
  logRow: {
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  modalCard: {
    width: '100%',
    maxWidth: 460,
    alignSelf: 'center',
    borderRadius: Radii.xl,
    borderWidth: 1,
    padding: Spacing.lg,
  },
});
