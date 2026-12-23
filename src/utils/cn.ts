import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

/**
 * Merge Tailwind class names safely.
 *
 * `clsx` handles conditionals and arrays; `twMerge` resolves conflicts so a
 * caller's `px-6` beats a component's default `px-4` instead of both landing in
 * the class list and letting stylesheet order decide.
 */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}
