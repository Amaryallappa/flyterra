export interface PriceLimits {
  min: number
  max: number
  /** Refuse zero, for a price that must never be free by accident. */
  aboveZero?: boolean
}

/** Checks what an admin typed. Returns the number, or what is wrong in plain words. */
export function parsePrice(raw: string, { min, max, aboveZero }: PriceLimits): { value: number } | { problem: string } {
  const text = raw.trim()
  if (!text) return { problem: 'Enter a number' }
  if (!/^-?\d*\.?\d+$/.test(text)) return { problem: 'Enter a number, such as 450 or 450.50' }
  const value = Number(text)
  if (aboveZero && value <= 0) return { problem: 'Must be more than 0' }
  if (value < min) return { problem: `Must be ${min} or more` }
  if (value > max) return { problem: `Must be ${max.toLocaleString('en-IN')} or less` }
  if (/\.\d{3,}$/.test(text)) return { problem: 'Use at most 2 decimal places' }
  return { value }
}
