import type { ReactNode } from 'react'
import { PanelLeft } from 'lucide-react'
import { useView } from './store'

interface Props {
  interview?: boolean
  disabled?: boolean
  switchSpace: () => void
  children: ReactNode
}

export function Sidebar({ interview = false, disabled, switchSpace, children }: Props) {
  const collapsed = useView(state => state.collapsed)
  if (collapsed) return null
  return <aside>
    <div className="rail-top">
      {location.hash === '#preview' && <small>预览</small>}
      <ToggleSidebar inSidebar />
    </div>
    <div className="brand" role="img" aria-label="Remna"><span>Remna</span></div>
    <div className="switch space-switch" role="group" aria-label="切换学习空间">
      <button aria-pressed={!interview} onClick={interview ? switchSpace : undefined} disabled={interview && disabled}>闪卡</button>
      <button aria-pressed={interview} onClick={interview ? undefined : switchSpace}>AI 面试</button>
    </div>
    {children}
  </aside>
}

export function ToggleSidebar({ inSidebar = false }: { inSidebar?: boolean }) {
  const collapsed = useView(state => state.collapsed)
  if (inSidebar === collapsed) return null
  return <button className="rail-toggle" aria-label="切换侧栏" aria-expanded={!collapsed}
    title={collapsed ? '展开侧栏' : '收起侧栏'} onClick={() => useView.setState({ collapsed: !collapsed })}><PanelLeft /></button>
}
