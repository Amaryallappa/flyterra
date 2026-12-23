/**
 * Notifications for the signed-in account.
 *
 * RLS: `notifications_own_read` / `notifications_own_update` restrict every row
 * to `account_id = auth.uid()`, so there is no "all notifications" read here —
 * an admin sees the rows addressed to them and nothing else. Coverage requests
 * are written by the backend (service role) to each admin account.
 */
import { RealtimeChannel } from '@supabase/supabase-js'
import { supabase } from './supabase'

export type NotificationKind = 'Coverage_Request' | 'Coverage_Opened' | 'General'

export interface AppNotification {
  notification_id: number
  account_id: string
  title: string
  body: string | null
  is_read: boolean
  booking_id: number | null
  field_id: number | null
  kind: NotificationKind
  created_at: string
}

function unwrap<T>(res: { data: T | null; error: { message: string } | null }): T {
  if (res.error) throw res.error
  if (res.data === null || res.data === undefined) throw new Error('We could not find that record. It may have been removed.')
  return res.data
}

export const notificationsApi = {
  list: async (limit = 100): Promise<AppNotification[]> =>
    unwrap<AppNotification[]>(await supabase.from('notifications')
      .select('*').order('created_at', { ascending: false }).limit(limit)) ?? [],

  unreadCount: async (): Promise<number> => {
    const { count, error } = await supabase.from('notifications')
      .select('notification_id', { count: 'exact', head: true }).eq('is_read', false)
    if (error) throw error
    return count ?? 0
  },

  markRead: async (id: number): Promise<void> => {
    const { error } = await supabase.from('notifications')
      .update({ is_read: true }).eq('notification_id', id)
    if (error) throw error
  },

  markAllRead: async (): Promise<void> => {
    const { error } = await supabase.from('notifications')
      .update({ is_read: true }).eq('is_read', false)
    if (error) throw error
  },
}

/** Live feed of this account's notifications. The RLS SELECT policy is applied
 *  to Realtime payloads too, so no filter on account_id is needed here. */
export function subscribeNotifications(
  accountId: string,
  onRow: (row: AppNotification, event: 'INSERT' | 'UPDATE' | 'DELETE') => void,
): () => void {
  const c: RealtimeChannel = supabase
    .channel(`notifications-${accountId}`)
    .on('postgres_changes',
      { event: '*', schema: 'public', table: 'notifications', filter: `account_id=eq.${accountId}` },
      (p) => {
        const row = (p.eventType === 'DELETE' ? p.old : p.new) as AppNotification
        if (row && Object.keys(row).length) onRow(row, p.eventType as 'INSERT' | 'UPDATE' | 'DELETE')
      })
    .subscribe()
  return () => { supabase.removeChannel(c) }
}

export function kindLabel(kind: NotificationKind): string {
  switch (kind) {
    case 'Coverage_Request': return 'Coverage request'
    case 'Coverage_Opened':  return 'Coverage opened'
    default:                 return 'General'
  }
}
