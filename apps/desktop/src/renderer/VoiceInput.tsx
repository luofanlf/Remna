import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Mic, Square } from 'lucide-react'

type Phase = 'idle' | 'requesting' | 'recording' | 'recorded' | 'transcribing'
interface Props {
  disabled: boolean
  setBusy: (value: boolean) => void
  append: (text: string) => void
  explicitUpload?: boolean
}

export function VoiceInput({ disabled, setBusy, append, explicitUpload }: Props) {
  const [phase, setPhase] = useState<Phase>('idle')
  const [error, setError] = useState('')
  const [seconds, setSeconds] = useState(0)
  const current = useRef<MediaRecorder | null>(null)
  const generation = useRef(0)
  const request = useRef<string | null>(null)
  const recorded = useRef<Blob | null>(null)
  const approved = useRef(false)

  function stopTranscription() {
    const id = request.current
    request.current = null
    if (id) void window.remna.cancelTranscription(id).catch(() => {})
  }

  function release() {
    const recorder = current.current
    current.current = null
    if (!recorder) return
    if (recorder.state === 'recording') recorder.stop()
    recorder.stream.getTracks().forEach(track => track.stop())
  }

  // Invalidate callbacks in the same commit that removes this question or card.
  useLayoutEffect(() => () => {
    generation.current++
    recorded.current = null
    stopTranscription()
    release()
    setBusy(false)
  }, [setBusy])

  useEffect(() => {
    if (phase !== 'recording') return
    const timer = window.setInterval(() => setSeconds(value => value + 1), 1000)
    const limit = window.setTimeout(release, 5 * 60_000)
    return () => {
      window.clearInterval(timer)
      window.clearTimeout(limit)
    }
  }, [phase])

  function cancel() {
    generation.current++
    recorded.current = null
    stopTranscription()
    release()
    setBusy(false)
    setPhase('idle')
  }

  async function transcribe() {
    const audio = recorded.current
    if (!audio) return
    recorded.current = null
    const id = generation.current
    setPhase('transcribing')
    try {
      const bytes = new Uint8Array(await audio.arrayBuffer())
      if (generation.current !== id) return
      request.current = crypto.randomUUID()
      const text = await window.remna.transcribe(bytes, request.current)
      if (generation.current === id) append(text)
    } catch {
      if (generation.current === id) setError('转写失败，请检查语音设置，或继续输入文字')
    } finally {
      if (generation.current === id) {
        request.current = null
        cancel()
      }
    }
  }

  async function record() {
    const id = ++generation.current
    approved.current = !explicitUpload
    setError('')
    setSeconds(0)
    setPhase('requesting')
    setBusy(true)
    let stream: MediaStream | undefined
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (id !== generation.current) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      const recorder = new MediaRecorder(stream, { mimeType: 'audio/webm;codecs=opus' })
      current.current = recorder
      const chunks: Blob[] = []
      recorder.ondataavailable = event => chunks.push(event.data)
      recorder.onerror = () => {
        if (id === generation.current) {
          cancel()
          setError('录音中断，请重新录制或输入文字')
        }
      }
      recorder.onstop = () => {
        if (id !== generation.current) return
        release()
        recorded.current = new Blob(chunks)
        // Hitting the time limit or losing the device never grants upload consent.
        if (approved.current) void transcribe()
        else setPhase('recorded')
      }
      recorder.start()
      setPhase('recording')
    } catch {
      stream?.getTracks().forEach(track => track.stop())
      if (id !== generation.current) return
      cancel()
      setError('无法使用麦克风，请检查系统权限，或继续输入文字')
    }
  }

  return <div>
    <div className="toolbar">
      {phase === 'idle' && <button className="quiet mic" title="语音输入" aria-label="语音输入" disabled={disabled} onClick={record}>
        <Mic /><span>语音输入</span>
      </button>}
      {phase === 'requesting' && <small>等待麦克风授权</small>}
      {phase === 'recording' && <>
        <button className="recording" onClick={() => { approved.current = true; release() }}>
          <Square />{explicitUpload ? '结束录音并转写' : '结束录音'}
        </button>
        <small>{seconds} 秒</small>
      </>}
      {phase === 'recorded' && <>
        <small>录音已停止，尚未发送</small>
        <button onClick={transcribe}>转写录音</button>
      </>}
      {phase === 'transcribing' && <small>正在转写…</small>}
      {phase === 'transcribing' && <button onClick={cancel}>取消转写</button>}
      {(phase === 'requesting' || phase === 'recording' || phase === 'recorded') &&
        <button onClick={cancel}>取消录音</button>}
    </div>
    {error && <small role="alert">{error}</small>}
  </div>
}
