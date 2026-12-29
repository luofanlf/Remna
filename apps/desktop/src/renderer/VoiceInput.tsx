import { useEffect, useRef, useState } from 'react'
import { Mic, Square } from 'lucide-react'

type Phase = 'idle' | 'requesting' | 'recording' | 'transcribing'
interface Props {
  disabled: boolean
  setBusy: (value: boolean) => void
  append: (text: string) => void
}

export function VoiceInput({ disabled, setBusy, append }: Props) {
  const [phase, setPhase] = useState<Phase>('idle')
  const [error, setError] = useState('')
  const [seconds, setSeconds] = useState(0)
  const current = useRef<MediaRecorder | null>(null)
  const generation = useRef(0)
  const request = useRef<string | null>(null)

  function stopTranscription() {
    const id = request.current
    request.current = null
    if (id && window.remna.v2) void window.remna.cancelTranscription(id).catch(() => {})
  }

  function release() {
    const recorder = current.current
    current.current = null
    if (!recorder) return
    if (recorder.state === 'recording') recorder.stop()
    recorder.stream.getTracks().forEach(track => track.stop())
  }

  useEffect(() => () => {
    generation.current++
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
    stopTranscription()
    release()
    setBusy(false)
    setPhase('idle')
  }

  async function record() {
    const id = ++generation.current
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
      recorder.onstop = async () => {
        if (id !== generation.current) return
        release()
        setPhase('transcribing')
        try {
          const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer())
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
      {phase === 'idle' && <button className="quiet" disabled={disabled} onClick={record}><Mic />语音输入</button>}
      {phase === 'requesting' && <small>等待麦克风授权</small>}
      {phase === 'recording' && <>
        <button className="recording" onClick={release}><Square />结束录音</button>
        <small>{seconds} 秒</small>
      </>}
      {phase === 'transcribing' && <small>正在转写…</small>}
      {phase === 'transcribing' && window.remna.v2 && <button onClick={cancel}>取消转写</button>}
      {(phase === 'requesting' || phase === 'recording') && <button onClick={cancel}>取消录音</button>}
    </div>
    {error && <small role="alert">{error}</small>}
  </div>
}
