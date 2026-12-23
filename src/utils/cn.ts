import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

export function loadColor(v?: number | null) {
  if (v == null || !Number.isFinite(v)) return 'bg-muted-foreground/40'
  if (v >= 90) return 'bg-rose-500'
  if (v >= 70) return 'bg-amber-500'
  return 'bg-emerald-500'
}

export function strokeColor(v?: number | null) {
  if (v == null || !Number.isFinite(v)) return 'stroke-muted-foreground/40'
  if (v >= 90) return 'stroke-rose-500'
  if (v >= 70) return 'stroke-amber-500'
  return 'stroke-emerald-500'
}

export function getStatusColor(online: number, total: number) {
  if (total <= 0) return { text: 'text-muted-foreground', ring: 'text-muted-foreground/30' }
  if (online === total) return { text: 'text-green-500', ring: 'text-emerald-500' }
  const ratio = online / total
  if (ratio >= 0.8) return { text: 'text-amber-500', ring: 'text-amber-500' }
  return { text: 'text-rose-500', ring: 'text-rose-500' }
}

export const REGION_BASELINE: Record<string, number> = {
  US: 220,
  CA: 230,
  HK: 80,
  MO: 80,
  CN: 60,
  TW: 120,
  KR: 120,
  IN: 120,
  JP: 120,
  SG: 125,
  MY: 120,
  TH: 120,
  VN: 120,
  PH: 120,
  KH: 120,
  ID: 150,
  AU: 200,
  NZ: 220,
  BR: 330,
  DE: 250,
  GB: 250,
  FR: 250,
  NL: 250,
  ES: 260,
  IT: 260,
  PL: 260,
  CH: 250,
  RU: 150,
  IS: 320,
  DEFAULT: 250,
}

export interface NetworkQualityResult {
  status: 'green' | 'yellow' | 'red'
  ratio: number
  className: string
}

export function getNetworkColor(
  latency: number,
  lossRate: number,
  region?: string | null,
): NetworkQualityResult {
  const baseline = REGION_BASELINE[region?.trim().toUpperCase() || ''] || REGION_BASELINE.DEFAULT
  const R = latency / baseline

  const isRed = R > 1.5 || lossRate > 1
  const isYellow = R > 1.2 || lossRate > 0.1

  if (isRed) return { status: 'red', ratio: R, className: 'bg-rose-500' }
  if (isYellow) return { status: 'yellow', ratio: R, className: 'bg-amber-500' }
  return { status: 'green', ratio: R, className: 'bg-emerald-500' }
}
