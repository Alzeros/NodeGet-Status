import { useEffect, useState } from 'react'
import { parseGitRepo } from "../utils/git"
import { HardDriveDownload, FolderSync, Lock, Unlock } from 'lucide-react'


export function Footer({
  text,
  repo,
  dist_page,
  adminUnlocked,
  onAdminClick,
}: {
  text?: string
  repo?: string
  dist_page?: string
  adminUnlocked?: boolean
  onAdminClick?: () => void
}) {
  const [latest, setLatest] = useState<string | null>(null)

  const git = parseGitRepo(repo)
  const PKG_URL = `https://raw.githubusercontent.com/${git.user}/${git.repo}/main/package.json`

  useEffect(() => {
    fetch(PKG_URL)
      .then(r => (r.ok ? r.json() : null))
      .then(j => j?.version && setLatest(String(j.version)))
      .catch(() => { })
  }, [])

  const outdated = latest != null && latest !== __APP_VERSION__
  const laststDist = dist_page ? `${dist_page}/NodeGet-StatusShow.zip?version=v${latest}` : repo + '/releases'

  return (
    <footer className="border-t">
      <div className="max-w-[1600px] mx-auto px-6 sm:px-8 lg:px-12 xl:px-16 py-4 flex items-center justify-end gap-3 text-xs text-muted-foreground">
        <a href={repo} target="_blank" rel="noreferrer" className="hover:text-primary transition-colors mr-auto">
          {text || 'Powered by NodeGet'}
        </a>
        <a href="download.html" target="_blank" rel="noreferrer" className="ml-2 flex items-center hover:text-primary transition-colors">
          <HardDriveDownload className='inline-block w-3 mr-1' />
          提取当前主题
        </a>
        {outdated && (
          <>
            <a href={laststDist} target="_blank" rel="noreferrer" className="flex items-center hover:text-primary transition-colors ml-2 text-destructive">
              <FolderSync className='inline-block w-3 mr-1' />
              升级到 v{latest}
            </a>
          </>
        )}
        {onAdminClick && (
          <button
            type="button"
            onClick={onAdminClick}
            aria-label={adminUnlocked ? '管理模式设置' : '管理员解锁'}
            title={adminUnlocked ? '管理员模式已解锁（点击查看或锁定）' : '管理员解锁 (Ctrl/⌘+Shift+M)'}
            className={
              adminUnlocked
                ? 'ml-1 p-1 rounded text-emerald-500 hover:bg-accent transition-colors'
                : 'ml-1 p-1 rounded text-muted-foreground/45 hover:text-foreground hover:bg-accent transition-colors'
            }
          >
            {adminUnlocked ? <Unlock className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
          </button>
        )}
      </div>
    </footer>
  )
}
