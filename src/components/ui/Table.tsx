import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { cn } from '@/utils/cn'

/**
 * A table that survives a phone screen.
 *
 * Measured at 390px wide, the admin tables run from 600px to 1455px. They did
 * scroll sideways, but nothing on screen said so — the Stations table cut off
 * mid-word at "LOCATION" with the Edit and Delete buttons out of sight, and an
 * admin on a phone had no way to know they existed.
 *
 * This adds the missing signal: a fade and a chevron on the right edge while
 * there is more to see, both of which disappear once you reach the end.
 */
export function Table({
  className, children, ...rest
}: React.HTMLAttributes<HTMLDivElement>) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const [more, setMore] = useState(false)

  const measure = useCallback(() => {
    const el = scrollerRef.current
    if (!el) return
    // 2px of slack so sub-pixel widths don't leave the hint stuck on.
    setMore(el.scrollWidth - el.clientWidth - el.scrollLeft > 2)
  }, [])

  useEffect(() => {
    measure()
    const el = scrollerRef.current
    if (!el) return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    // Rows arriving after the first render change the width too.
    const mo = new MutationObserver(measure)
    mo.observe(el, { childList: true, subtree: true })
    window.addEventListener('resize', measure)
    return () => {
      ro.disconnect()
      mo.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [measure])

  return (
    <div className={cn('relative bg-white rounded-2xl border border-neutral-200/80 shadow-sm', className)} {...rest}>
      <div
        ref={scrollerRef}
        onScroll={measure}
        tabIndex={0}
        role="region"
        aria-label="Table, scrollable sideways"
        className="overflow-x-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neutral-900 rounded-2xl"
      >
        {children}
      </div>

      {more && (
        <>
          <div
            aria-hidden
            className="pointer-events-none absolute right-0 top-0 bottom-0 w-12 bg-gradient-to-l from-white to-transparent rounded-r-2xl"
          />
          <div
            aria-hidden
            className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 h-7 w-7 rounded-full bg-white shadow-md border border-neutral-200 flex items-center justify-center"
          >
            <ChevronRight size={15} className="text-neutral-600" />
          </div>
        </>
      )}
    </div>
  )
}

Table.Root = function TableRoot(
  { className, children, ...rest }: React.TableHTMLAttributes<HTMLTableElement>,
) {
  return (
    <table className={cn('w-full border-collapse text-sm', className)} {...rest}>
      {children}
    </table>
  )
}

Table.Head = function TableHead(
  { className, children, ...rest }: React.HTMLAttributes<HTMLTableSectionElement>,
) {
  return (
    <thead className={cn('bg-neutral-50', className)} {...rest}>
      {children}
    </thead>
  )
}

Table.HeaderCell = function TableHeaderCell({
  className, children, sticky, ...rest
}: React.ThHTMLAttributes<HTMLTableCellElement> & { sticky?: boolean }) {
  return (
    <th
      scope="col"
      className={cn(
        'text-left font-semibold uppercase tracking-wider text-[11px] text-neutral-600 px-4 py-3 whitespace-nowrap',
        // The first column stays put so a row never loses its identity while
        // the rest of it scrolls away.
        sticky && 'sticky left-0 z-10 bg-neutral-50',
        className,
      )}
      {...rest}
    >
      {children}
    </th>
  )
}

Table.Body = function TableBody(
  { className, children, ...rest }: React.HTMLAttributes<HTMLTableSectionElement>,
) {
  return (
    <tbody className={cn('divide-y divide-neutral-100', className)} {...rest}>
      {children}
    </tbody>
  )
}

Table.Row = function TableRow(
  { className, children, ...rest }: React.HTMLAttributes<HTMLTableRowElement>,
) {
  return (
    // Solid colours only: the sticky cell inherits this one and has to hide the
    // columns that scroll underneath it.
    <tr className={cn('bg-white hover:bg-neutral-50 transition-colors', className)} {...rest}>
      {children}
    </tr>
  )
}

Table.Cell = function TableCell({
  className, children, sticky, ...rest
}: React.TdHTMLAttributes<HTMLTableCellElement> & { sticky?: boolean }) {
  return (
    <td
      className={cn(
        'px-4 py-3 text-neutral-800 align-middle',
        sticky && 'sticky left-0 z-10 bg-inherit',
        className,
      )}
      {...rest}
    >
      {children}
    </td>
  )
}

/**
 * Below `sm:` a wide table is unusable however well it scrolls. Render the same
 * rows through this instead and each one becomes a stacked card.
 */
Table.CardList = function TableCardList<T>({
  items, getKey, render, className,
}: {
  items: T[]
  getKey: (item: T, index: number) => string | number
  render: (item: T) => React.ReactNode
  className?: string
}) {
  return (
    <ul className={cn('space-y-3 sm:hidden', className)}>
      {items.map((item, i) => (
        <li
          key={getKey(item, i)}
          className="bg-white rounded-2xl border border-neutral-200/80 shadow-sm p-4 space-y-2"
        >
          {render(item)}
        </li>
      ))}
    </ul>
  )
}
