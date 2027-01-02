import { useLayoutEffect, useRef } from 'react'

// Keep at most two blank textures. A new question can reuse the previous sheet.
const sheets = new Map<boolean, { key: string; texture: OffscreenCanvas }>()

/** Keep the paper stationary under the scrollable question and answer. */
export function Paper({ back = false }: { back?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const page = ref.current!
    const theme = window.matchMedia('(prefers-color-scheme: dark)')
    let pending: number | undefined
    let previous = ''
    function paint() {
      const width = page.clientWidth, height = page.clientHeight
      if (!width || !height) return
      const ratio = Math.min(2, window.devicePixelRatio)
      const key = [width, height, ratio, theme.matches].join('/')
      if (previous === key) return
      previous = key
      page.width = Math.round(width * ratio)
      page.height = Math.round(height * ratio)
      let sheet = sheets.get(back)
      if (sheet?.key !== key) {
        const texture = new OffscreenCanvas(page.width, page.height)
        const ctx = texture.getContext('2d')
        if (!ctx) return
        drawPaper(ctx, width, height, ratio, theme.matches, back)
        sheet = { key, texture }
        sheets.set(back, sheet)
      }
      page.getContext('2d')?.drawImage(sheet.texture, 0, 0)
    }
    // Scale the existing sheet during a window resize or flip, then redraw it once.
    const observer = new ResizeObserver(() => {
      window.clearTimeout(pending)
      pending = window.setTimeout(paint, 80)
    })
    observer.observe(page, { box: 'device-pixel-content-box' })
    theme.addEventListener('change', paint)
    paint()
    return () => {
      observer.disconnect()
      theme.removeEventListener('change', paint)
      window.clearTimeout(pending)
    }
  }, [back])
  return <canvas className="physical-paper" ref={ref} aria-hidden="true" />
}

function drawPaper(ctx: OffscreenCanvasRenderingContext2D, width: number, height: number, ratio: number, dark: boolean, back: boolean) {
  // Fixed seeds keep the grain and worn edges stable between cards.
  let seed = back ? 9027 : 9002
  function random() {
    seed = (Math.imul(1664525, seed) + 1013904223) | 0
    return (seed >>> 0) / 4294967296
  }
  const ink = dark ? '#f7f7f7' : '#191919'
  const pulp = dark ? '#1b1b1b' : '#fbfbfb'
  const { width: w, height: h } = ctx.canvas
  const texture = ctx.createImageData(w, h)
  const rows = Array.from({ length: Math.ceil(h / 5) + 1 }, () => random() - .5)
  const columns = Array.from({ length: Math.ceil(w / 4) + 1 }, () => random() - .5)
  const edge = (n: number, phase: number) => Array.from({ length: n }, (_, i) => {
    const u = i / ratio
    const wave = .4 * Math.sin(u * .052 + phase) + .21 * Math.sin(u * .139 + phase) + .115 * Math.cos(u * .48)
    return (1.85 + .94 * (wave + .7 * (random() - .5))) * ratio
  })
  const top = edge(w, 0), bottom = edge(w, 2), left = edge(h, 5), right = edge(h, 1)
  const radius = 6 * ratio
  const pixels = texture.data
  for (let y = 0; y < h; y++) {
    const row = rows[Math.floor(y / 5)] * .8
    for (let x = 0; x < w; x++) {
      const dx = Math.min(x - left[y], w - x - right[y])
      const dy = Math.min(y - top[x], h - y - bottom[x])
      const distance = dx < radius && dy < radius
        ? radius - Math.hypot(dx - radius, dy - radius) : Math.min(dx, dy)
      if (distance < -.5) continue
      const speck = random()
      const grain = (random() + random() - 1) * 13 + (columns[Math.floor(x / 4)] + row) * 2.7
      const border = distance < ratio * 1.12
      let tone = border ? (dark ? 159 : 100) + grain * 2 : (dark ? 26 : 251) + grain
      const wear = distance < radius ? 1 : distance < radius * 2 ? .22 : .016
      if (speck < wear * (border ? .19 : .044)) {
        tone += (border !== dark ? 1 : -1) * random() * (border ? 220 : 103)
      } else if (speck < .012 && !border) {
        tone += (dark ? 1 : -1) * random() * 42
      }
      const i = 4 * (y * w + x)
      pixels[i] = pixels[i + 1] = pixels[i + 2] = tone
      pixels[i + 3] = 255 * (distance + .5)
    }
  }
  ctx.putImageData(texture, 0, 0)
  ctx.scale(ratio, ratio)
  ctx.beginPath()
  ctx.rect(3, 3, width - 6, height - 6)
  ctx.clip()

  function fiber(x: number, y: number, length: number, angle: number, weight: number, opacity: number, color = ink) {
    const dx = Math.cos(angle) * length, dy = Math.sin(angle) * length
    ctx.globalAlpha = opacity
    ctx.strokeStyle = color
    ctx.lineWidth = weight
    ctx.beginPath()
    ctx.moveTo(x, y)
    ctx.quadraticCurveTo(x + dx * .52 + (random() - .5) * .7, y + dy * .5 + (random() - .5) * 1.2, x + dx, y + dy)
    ctx.stroke()
  }
  for (let i = 0; i < width * height / 176; i++) {
    fiber(width * random(), height * random(), .4 + random() ** 4 * 7, (random() - .5) * 2.5, .25 + random() * .68, .022 + random() ** 4 * .2)
  }
  for (let i = 0; i < width * height / 360; i++) {
    const x = width * random(), y = height * random()
    ctx.fillStyle = ink
    ctx.globalAlpha = .026 + random() ** 3 * .38
    ctx.beginPath()
    ctx.ellipse(x, y, .24 + random() * .67, .11 + random() * .44, random() * Math.PI, 0, 2 * Math.PI)
    ctx.fill()
  }
  // Short flecks gather around the edges and the two binding holes.
  for (let i = 0; i < 4; i++) {
    const length = i % 2 ? height : width
    ctx.save()
    ctx.translate(i === 1 || i === 2 ? width : 0, i >= 2 ? height : 0)
    ctx.rotate(i * Math.PI / 2)
    for (let j = 0; j < length / 13; j++) {
      const center = random() * length, range = random() * 12
      const origin = 2.3 + random() ** 2 * 6
      for (let k = 0; k < 6 + random() * 13; k++) {
        const x = center + (random() - .5) * range * 2, y = origin + (random() - .5) * range * .54
        fiber(x, y, random() ** 3 * 6 + .15, (random() - .5) * .7, .2 + random() * .77, .04 + random() ** 2 * .4, y < 3.7 ? pulp : ink)
      }
    }
    for (let j = 0; j < 25; j++) {
      const angle = .12 + random() * .85
      fiber(random() * 26, 3 + random() * 5, random() ** 2 * 20 + .2, angle, .18 + random() * .65, random() * .31)
    }
    ctx.restore()
  }
  function line(x1: number, y1: number, x2: number, y2: number, alpha: number, size: number) {
    ctx.strokeStyle = ink
    ctx.globalAlpha = alpha
    ctx.lineWidth = size
    ctx.beginPath()
    ctx.moveTo(x1, y1)
    ctx.lineTo(x2, y2)
    ctx.stroke()
  }
  const margin = Math.min(52, width * .107), head = height * .135
  if (!back) {
    line(3, head, width - 3, head - .4, .37, 1.1)
    line(3, head + 4, width - 3, head + 3.8, .25, .65)
  }
  line(margin, 3, margin - .3, height - 3, .35, .85)
  const spacing = width > 540 ? 32 : 28
  for (let y = head + spacing; y < height - 4; y += spacing) {
    line(3, y, width - 3, y - .3, back ? .065 : .113, .9)
  }
  for (const offset of [.235, .765]) {
    const x = margin / 2 + 1, y = height * offset, r = Math.min(7.4, width * .017)
    ctx.globalAlpha = 1
    ctx.fillStyle = dark ? '#101010' : '#fff'
    ctx.beginPath()
    for (let i = 0; i < 62; i++) {
      const angle = i * .103, distance = r + (random() - .5) * .68
      ctx.lineTo(x + Math.cos(angle) * distance, y + Math.sin(angle) * distance)
    }
    ctx.closePath()
    ctx.fill()
    ctx.lineWidth = 1.1
    ctx.globalAlpha = .63
    ctx.stroke()
    for (let i = 0; i < 60; i++) {
      const angle = random() * Math.PI * 2
      fiber(x + Math.cos(angle) * (r + .4), y + Math.sin(angle) * (r + .4), random() ** 3 * 3.6, angle + .3, .3 + random() * .71, random() * .46)
    }
  }
}
