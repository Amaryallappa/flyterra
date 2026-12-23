import React from 'react'
import ReactDOM from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Toaster } from 'react-hot-toast'
import App from './App'
import { ErrorBoundary } from './components/ErrorBoundary'
import { apiErrorMsg } from './api/client'

import './index.css'

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      // One retry for a flaky connection, but never for "you are not allowed"
      // or "it isn't there" — retrying those just makes the user wait longer
      // before being told the same thing.
      retry: (failureCount, error) => {
        const code = (error as { code?: string; status?: number })?.code
        const status = (error as { status?: number })?.status
        if (code === 'PGRST116' || code === '42501') return false
        if (status === 401 || status === 403 || status === 404) return false
        return failureCount < 1
      },
      refetchOnWindowFocus: false,
    },
    mutations: {
      // Anything that writes and fails without its own handler still has to
      // say so — silent failures were a recurring theme in the audit.
      onError: (error) => {
        if (import.meta.env.DEV) console.error('[mutation]', error)
      },
    },
  },
})

// A last-resort handler so a rejected promise outside React does not vanish.
if (typeof window !== 'undefined') {
  window.addEventListener('unhandledrejection', (event) => {
    if (import.meta.env.DEV) {
      console.error('[unhandled rejection]', apiErrorMsg(event.reason, 'Unknown error'))
    }
  })
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <App />
        <Toaster
          position="top-right"
          toastOptions={{
            duration: 4000,
            // Errors need longer than a success note: the user has to read them.
            error: { duration: 6000 },
            style: {
              borderRadius: '12px',
              background: '#18181B',
              color: '#fff',
              fontSize: '14px',
              maxWidth: '420px',
            },
          }}
        />
      </QueryClientProvider>
    </ErrorBoundary>
  </React.StrictMode>,
)
