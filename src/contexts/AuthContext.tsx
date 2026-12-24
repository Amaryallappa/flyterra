import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { authApi, UserProfile } from '@/api/auth'
import { apiErrorMsg } from '@/api/client'
import { supabase } from '@/api/supabase'
import toast from 'react-hot-toast'

interface AuthContextType {
  user: UserProfile | null
  /** True while the first session check, or a retry of it, is in flight. */
  loading: boolean
  /** Set when a signed-in user's profile could not be loaded, so screens can say so. */
  error: string | null
  login: (email: string, password: string, requiredRole: 'Farmer' | 'Operator' | 'Admin') => Promise<void>
  logout: () => Promise<void>
  refresh: () => Promise<void>
}

const AuthContext = createContext<AuthContextType | undefined>(undefined)

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<UserProfile | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  // Guards against setting state after unmount, and against a slow first fetch
  // overwriting a newer result from a sign-in that happened meanwhile.
  const mounted = useRef(true)
  const requestId = useRef(0)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  // The browser keeps ONE login for the whole site. Signing in to another
  // portal in a second tab replaces it here too, so this tab must notice,
  // instead of carrying on with the old name and failing ("Forbidden").
  const shownId = useRef<string | null>(null)

  const load = useCallback(async () => {
    const id = ++requestId.current
    try {
      const profile = await authApi.me()
      if (!mounted.current || id !== requestId.current) return
      const before = shownId.current
      if (before && profile && profile.account_id !== before) {
        toast(
          `You signed in as a different account (${profile.role.toLowerCase()} "${profile.username}") ` +
          'in another tab. This browser keeps one login at a time, so this tab now uses that account. ' +
          'Sign out and sign in again to switch back.',
          { icon: '⚠️', duration: 10_000, id: 'account-switched' },
        )
      }
      shownId.current = profile?.account_id ?? null
      setUser(profile)
      setError(null)
    } catch (err) {
      if (!mounted.current || id !== requestId.current) return
      // A definite answer from the server carries a code and ends the session
      // here. No answer at all does not: coming back to the tab re-checks the
      // account, and a weak signal must not close the page someone is using.
      if ((err as { code?: string })?.code) setUser(null)
      // Only a genuine fault reaches here: `authApi.me()` returns null for a
      // logged-out visitor rather than throwing, so an anonymous page load stays
      // quiet. This fires when a signed-in user has no `accounts` row, or a
      // row-level-security policy refuses it — rare, and worth surfacing rather
      // than dumping a raw object into the console as this used to.
      setError(apiErrorMsg(err, 'Could not load your account.'))
    } finally {
      if (mounted.current && id === requestId.current) setLoading(false)
    }
  }, [])

  const refresh = useCallback(async () => {
    setLoading(true)
    await load()
  }, [load])

  useEffect(() => {
    load()

    // Keep the app in step with the session. Without this, a token that expires,
    // or a sign-out in another tab, left the UI looking signed in until the user
    // happened to reload — and their next action failed for no visible reason.
    // Another tab changed the stored login, or a server function refused us:
    // read the account again.
    const recheck = () => { void load() }
    const onStorage = (e: StorageEvent) => { if (e.key && e.key.includes('auth-token')) recheck() }
    const onVisible = () => { if (document.visibilityState === 'visible') recheck() }
    window.addEventListener('storage', onStorage)
    window.addEventListener('ht-auth-recheck', recheck)
    document.addEventListener('visibilitychange', onVisible)

    const { data: sub } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT') {
        requestId.current++          // cancel anything in flight
        shownId.current = null
        setUser(null)
        setError(null)
        setLoading(false)
        return
      }
      if (event === 'SIGNED_IN' || event === 'USER_UPDATED') {
        load()
      }
      // TOKEN_REFRESHED needs no work: the same user, a new access token.
    })

    return () => {
      sub.subscription.unsubscribe()
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('ht-auth-recheck', recheck)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [load])

  const login = async (
    email: string,
    password: string,
    requiredRole: 'Farmer' | 'Operator' | 'Admin',
  ) => {
    await authApi.login({ email, password })

    const profile = await authApi.me()
    if (!profile) {
      await authApi.logout()
      throw new Error('We could not load your account. Please try again.')
    }

    if (profile.role !== requiredRole) {
      await authApi.logout()
      throw new Error(
        `This is the ${requiredRole.toLowerCase()} sign-in page, and that account is ` +
        `registered as a ${profile.role.toLowerCase()}. Please use the ${profile.role.toLowerCase()} sign-in page.`,
      )
    }

    if (profile.is_active === false) {
      await authApi.logout()
      throw new Error('This account has been deactivated. Please contact HecTerra support.')
    }

    requestId.current++
    shownId.current = profile.account_id
    setUser(profile)
    setError(null)
    setLoading(false)
  }

  const logout = async () => {
    await authApi.logout()
    requestId.current++
    shownId.current = null
    setUser(null)
    setError(null)
  }

  return (
    <AuthContext.Provider value={{ user, loading, error, login, logout, refresh }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const context = useContext(AuthContext)
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider')
  }
  return context
}
