import type { ReactNode } from 'react'
import { GalleryVerticalEnd, Layers, MessagesSquare, PanelLeft } from 'lucide-react'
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
    <div className="brand"><GalleryVerticalEnd size={21} strokeWidth={2.1} />Remna</div>
    <div className="switch space-switch" role="group" aria-label="切换学习空间">
      <button aria-pressed={!interview} onClick={interview ? switchSpace : undefined} disabled={interview && disabled}>
        <Layers />闪卡
      </button>
      <button aria-pressed={interview} onClick={interview ? undefined : switchSpace}>
        <MessagesSquare />AI 面试
      </button>
    </div>
    {children}
  </aside>
}

export function ToggleSidebar() {
  const collapsed = useView(state => state.collapsed)
  return <button aria-label="切换侧栏" onClick={() => useView.setState({ collapsed: !collapsed })}><PanelLeft /></button>
}
