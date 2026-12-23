import { cn } from '@/utils/cn'

export function Card({ className, children, ...rest }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('bg-white rounded-2xl shadow-sm border border-neutral-200/80', className)}
      {...rest}
    >
      {children}
    </div>
  )
}

Card.Header = function CardHeader(
  { className, children, ...rest }: React.HTMLAttributes<HTMLDivElement>,
) {
  return (
    <div
      className={cn('px-5 sm:px-6 py-4 border-b border-neutral-200/80 flex flex-wrap items-center justify-between gap-3', className)}
      {...rest}
    >
      {children}
    </div>
  )
}

Card.Title = function CardTitle(
  { className, children, ...rest }: React.HTMLAttributes<HTMLHeadingElement>,
) {
  return (
    <h2 className={cn('text-base font-semibold text-neutral-900', className)} {...rest}>
      {children}
    </h2>
  )
}

Card.Body = function CardBody(
  { className, children, ...rest }: React.HTMLAttributes<HTMLDivElement>,
) {
  return <div className={cn('p-5 sm:p-6', className)} {...rest}>{children}</div>
}

Card.Footer = function CardFooter(
  { className, children, ...rest }: React.HTMLAttributes<HTMLDivElement>,
) {
  return (
    <div
      className={cn('px-5 sm:px-6 py-4 border-t border-neutral-200/80 flex flex-wrap items-center gap-3', className)}
      {...rest}
    >
      {children}
    </div>
  )
}
