import { useId, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { Paper } from './Paper'

const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

// The fold starts at the bottom right and straightens toward the spine.
// Reflect the page about the crease, then clip it to the unturned side.
function fold(width: number, height: number, progress: number) {
  const angle = Math.PI / 4 - 0.63 * Math.sin(progress * Math.PI / 2)
  const x = Math.cos(angle), y = Math.sin(angle)
  const depth = 31 + progress * (width * x + height * y)
  const cx = width - depth * x, cy = height - depth * y
  const reach = width + height
  const dx = y * reach, dy = -x * reach
  const edge = `M ${cx - dx} ${cy - dy} l ${2 * dx} ${2 * dy} l ${-x * reach} ${-y * reach} l ${-2 * dx} ${-2 * dy} Z`
  const a = 1 - 2 * x * x, b = -2 * x * y
  const offset = 2 * (cx * x + cy * y)
  const reflection = `matrix(${a} ${b} ${b} ${-a} ${offset * x} ${offset * y})`
  const radius = Math.min(depth, 14 + 0.2 * depth, 115)
  // Give the two lifted edges a shallow bow, strongest at the free corner.
  const right = Math.max(0, height - depth / y)
  const bottom = Math.max(0, width - depth / x)
  const bend = radius * 0.24
  const flap = `M 0 0 H ${width} V ${right}
    Q ${width - bend} ${(right + height) / 2} ${width} ${height - 7}
    Q ${width} ${height} ${width - 7} ${height}
    Q ${(bottom + width) / 2} ${height - bend} ${bottom} ${height} H 0 Z`
  return { edge, reflection, flap }
}

interface Props {
  children: ReactNode
  disabled: boolean
  showHint: boolean
  turning: boolean
  reveal: () => void
  finish: () => void
}

export function PageTurn({ children, disabled, showHint, turning, reveal, finish }: Props) {
  const id = useId()
  const page = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [amount, setAmount] = useState(0)
  const position = useRef(0)
  const frame = useRef(0)
  const drag = useRef<{ id: number; x: number; y: number; moved: boolean } | null>(null)

  function draw(value: number) {
    position.current = value
    setAmount(value)
  }

  function animate(target: number, duration: number) {
    cancelAnimationFrame(frame.current)
    if (reduced()) {
      draw(target)
      if (target === 1) finish()
      return
    }
    const from = position.current
    const start = performance.now()
    const tick = (now: number) => {
      const t = Math.min(1, Math.max(0, (now - start) / duration))
      const eased = target === 1 ? t * t * (3 - 2 * t) : 1 - (1 - t) ** 3
      draw(from + (target - from) * eased)
      if (t < 1) frame.current = requestAnimationFrame(tick)
      else if (target === 1) finish()
    }
    frame.current = requestAnimationFrame(tick)
  }

  useLayoutEffect(() => {
    const element = page.current!
    const update = () => setSize({ width: element.offsetWidth, height: element.offsetHeight })
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame.current)
    }
  }, [])

  useLayoutEffect(() => {
    if (turning) {
      if (reduced()) return finish()
      const card = page.current!.parentElement!
      const duration = 420 * (1 - position.current)
      const from = { height: size.height + 'px', flex: 'none' }
      const to = { height: card.offsetHeight + 'px', flex: 'none' }
      const resize = card.animate([from, to], { duration, easing: 'ease-in-out' })
      animate(1, duration)
      return () => {
        resize.cancel()
        cancelAnimationFrame(frame.current)
      }
    }
  }, [turning])

  useLayoutEffect(() => {
    if (turning) return
    if (disabled) {
      drag.current = null
      // Hold the released corner while the answer is loading.
      cancelAnimationFrame(frame.current)
    } else if (position.current) animate(0, 140)
  }, [turning, disabled])

  function hover(raised: boolean) {
    if (size.width && !turning && !disabled && !drag.current && !reduced()) {
      animate(raised ? 11 / size.width : 0, 170)
    }
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    const start = drag.current
    if (!start || event.pointerId !== start.id || disabled || turning || !size.width) return
    const dx = start.x - event.clientX, dy = start.y - event.clientY
    if (!start.moved && Math.hypot(dx, dy) < 5) return
    start.moved = true
    cancelAnimationFrame(frame.current)
    if (!reduced()) draw(Math.min(0.6, Math.max(0, (dx + dy) / (2 * size.width))))
  }

  function release(event: PointerEvent<HTMLButtonElement>) {
    const start = drag.current
    if (!start || start.id !== event.pointerId) return
    drag.current = null
    if (turning || disabled) return
    const distance = start.x - event.clientX + start.y - event.clientY
    if (event.type === 'pointerup' && (!start.moved || distance >= Math.min(120, size.width * 0.2))) {
      reveal()
    } else animate(0, 210)
  }

  const { width, height } = size
  const { edge, reflection, flap } = fold(width, height, amount)
  const clip = `url(#${id}-edge)`
  const pull = amount * width
  return <div ref={page} className="page-turn" inert={turning} aria-hidden={turning}>
    <div className="page-face" style={{ clipPath: width ? clip : undefined }}>
      <Paper />
      <div className="sheet-content" style={{ transform: `translate(${-amount * 19}px, ${-amount * 6}px) rotate(${-amount * 2}deg)` }}>
        {children}
      </div>
    </div>
    <svg className="page-fold" aria-hidden="true">
      <defs>
        <clipPath id={id + '-edge'}><path d={edge} /></clipPath>
        <clipPath id={id + '-flap'}>
          <path d={flap} transform={reflection} />
        </clipPath>
        <pattern id={id + '-marks'} width="6" height="9" patternUnits="userSpaceOnUse" patternTransform="rotate(24)">
          <path d="M.6 0H1.6L1.2 9H.3ZM4 3v4l-.6-2Z" fill="currentColor" opacity=".44" />
        </pattern>
      </defs>
      <g clipPath={clip} stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
        <path d={flap} transform={reflection} className="underleaf" />
        <path d={flap} transform={reflection} fill={`url(#${id}-marks)`} stroke="none" />
        <path d={edge} clipPath={`url(#${id}-flap)`} fill="none" />
      </g>
    </svg>
    {!turning && <button type="button" className="page-corner" aria-label="翻页" aria-description="点击或向左上方拖动折角，展开答案"
      disabled={disabled} onPointerEnter={() => hover(true)} onPointerLeave={() => hover(false)}
      onFocus={event => { if (event.currentTarget.matches(':focus-visible')) hover(true) }}
      onBlur={() => hover(false)}
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary || disabled || drag.current) return
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false }
      }}
      onPointerMove={move} onPointerUp={release} onPointerCancel={release} onLostPointerCapture={release}
      onClick={event => { if (event.detail === 0) reveal() }}>
      {showHint && <span className="turn-hint" aria-hidden="true" style={{
        opacity: Math.max(0, 1 - Math.max(0, pull - 9) / 13),
        transform: `translate(${-Math.min(20, pull) * 1.42}px, ${-Math.min(18, pull) * .6}px) rotate(14deg)`
      }} />}
    </button>}
  </div>
}
