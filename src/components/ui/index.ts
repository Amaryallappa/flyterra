/**
 * Shared UI kit.
 *
 * One place for the button, field, card, table, modal, badge, page header and
 * the loading / empty / error states, so screens stop each inventing their own.
 *
 *   import { Button, Input, Card, Table, EmptyState } from '@/components/ui'
 */
export { Button } from './Button'
export type { ButtonProps } from './Button'
export { IconButton } from './IconButton'
export { Input, Select, Textarea, FieldShell } from './Field'
export type { InputProps, SelectProps, TextareaProps } from './Field'
export { Card } from './Card'
export { Badge, toneForStatus } from './Badge'
export type { BadgeTone } from './Badge'
export { Table } from './Table'
export { Modal } from './Modal'
export { PageHeader } from './PageHeader'
export { EmptyState } from './EmptyState'
export { ErrorState } from './ErrorState'
export {
  Skeleton, LoadingRegion, TableSkeleton, CardListSkeleton, DashboardSkeleton, PageLoader,
} from './Skeleton'
