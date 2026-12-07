import { useEffect, useRef, useState } from 'react'
import { Lock, ShieldCheck } from 'lucide-react'
import { ViewToggle } from './ViewToggle'
import { ThemeToggle } from './ThemeToggle'
import { StyleMenu } from './StyleMenu'
import { Button } from './ui/button'
import type { View } from '../types'

interface Props {
  siteName: string
  logo?: string
  view: View
  onView: (v: View) => void
  adminUnlocked?: boolean
  onAdminStatusClick?: () => void
  onAdminLock?: () => void
}

/** 导航栏只留站点级的东西：视图、样式、主题。搜索和排序只有节点页用得上，在那页的顶栏里 */
export function Navbar({
  siteName,
  logo,
  view,
  onView,
  adminUnlocked,
  onAdminStatusClick,
  onAdminLock,
}: Props) {
  const [stuck, setStuck] = useState(false)
  const headerRef = useRef<HTMLElement>(null)

  useEffect(() => {
    const onScroll = () => {
      const h = headerRef.current?.offsetHeight ?? 60
      setStuck(window.scrollY > h)
    }
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  return (
    <header
      ref={headerRef}
      className={`sticky top-0 z-50 transition-all duration-300 ${
        stuck
          ? 'border-b border-border/30 bg-background/60 backdrop-blur-md shadow-sm'
          : 'border-b border-transparent bg-transparent backdrop-blur-none'
      }`}
    >
      <div className="max-w-[1600px] mx-auto flex items-center justify-between gap-2 px-6 sm:px-8 lg:px-12 xl:px-16 py-3">
        <a
          href="./"
          className="flex items-center gap-2 min-w-0 shrink-0 hover:opacity-80 transition-opacity"
        >
          {logo && <img src={logo} alt="" className="w-6 h-6 rounded shrink-0" />}
          <span className="font-semibold tracking-wide truncate">{siteName}</span>
        </a>
        <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
          {adminUnlocked && (
            <div className="inline-flex items-center gap-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onAdminStatusClick}
                title="管理模式已解锁（点击查看权限或更换 Token）"
                className="gap-1.5 border-emerald-500/40 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/10"
              >
                <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden sm:inline">管理模式</span>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="icon"
                onClick={onAdminLock}
                title="锁定并清除管理员 Token"
                aria-label="锁定管理模式"
                className="text-muted-foreground hover:text-destructive"
              >
                <Lock className="h-3.5 w-3.5" />
              </Button>
            </div>
          )}
          <ViewToggle value={view} onChange={onView} />
          <StyleMenu />
          <ThemeToggle />
        </div>
      </div>
    </header>
  )
}
