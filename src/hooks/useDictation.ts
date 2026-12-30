import { useEffect, useRef, useState } from 'react'
import { LimitError, smartVoice, transcribe } from '../lib/transcribe'

// The browser's built-in speech recognition. TypeScript has no types for it, so "any" is used.
// It is only the backup, for when the better speech service is not set up or has reached its limit.
const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition

const TICK = 100 // how often the loudness is measured, in ms
const PAUSE = 900 // a silence this long counts as a pause between sentences
const MAX_PIECE = 40_000 // send at least this often, even without a pause

interface Session {
  stop: () => void // finish, keeping everything that was said
  cancel: () => void // throw away
}

interface Handlers {
  onText: (text: string) => void
  onFailedAudio: (blob: Blob) => void // speech that could not be turned into text
}

export function useDictation(handlers: Handlers) {
  const [listening, setListening] = useState(false)
  const [message, setMessage] = useState('')
  const [pending, setPending] = useState(0) // pieces still being turned into text
  const session = useRef<Session | null>(null)
  const starting = useRef(false)
  const alive = useRef(true)
  const queue = useRef<Promise<void>>(Promise.resolve())
  const ended = useRef<Promise<void>>(Promise.resolve())
  const h = useRef(handlers)
  h.current = handlers

  // Pieces are handled one after another, so the words stay in the order you said them.
  function send(blob: Blob) {
    setPending((n) => n + 1)
    queue.current = queue.current.then(async () => {
      try {
        const text = await transcribe(blob)
        if (alive.current && text) h.current.onText(text)
      } catch (e) {
        if (!alive.current) return
        session.current?.stop()
        h.current.onFailedAudio(blob)
        alert(
          (e instanceof LimitError
            ? 'You have reached the limit of the speech service for now. Voice typing will use the basic version for a while.'
            : 'Voice typing could not reach the speech service.') +
            ' Your last words were added to the note as a voice recording, so nothing is lost.',
        )
      } finally {
        setPending((n) => n - 1)
      }
    })
  }

  // Records your voice and sends it in pieces, cutting only where you pause.
  async function startSmart(minSeconds: number) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    })
    if (!alive.current) return stream.getTracks().forEach((t) => t.stop())

    const mimeType = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find((t) =>
      MediaRecorder.isTypeSupported(t),
    )
    const ctx = new AudioContext()
    ctx.resume().catch(() => {})
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 2048
    ctx.createMediaStreamSource(stream).connect(analyser)
    const samples = new Float32Array(analyser.fftSize)

    let floor = 0.01 // background noise level
    let spoken = 0 // ms of speech in this piece
    let quiet = 0 // ms since the last speech
    let began = Date.now()
    let current: { finish: (keep: boolean) => Promise<void> }

    function record() {
      const chunks: Blob[] = []
      const r = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 48_000 })
      r.ondataavailable = (e) => chunks.push(e.data)
      r.start()
      return {
        finish: (keep: boolean) =>
          new Promise<void>((resolve) => {
            r.onstop = () => {
              if (keep) send(new Blob(chunks, { type: r.mimeType || mimeType }))
              resolve()
            }
            if (r.state === 'inactive') r.onstop(new Event('stop'))
            else r.stop()
          }),
      }
    }

    // Closes the current piece. Pieces with no speech in them are not sent.
    function cut(goOn: boolean) {
      const old = current
      const keep = spoken >= 200
      if (goOn) current = record()
      spoken = 0
      quiet = 0
      began = Date.now()
      return old.finish(keep)
    }

    current = record()

    const timer = window.setInterval(() => {
      const length = Date.now() - began
      if (ctx.state !== 'running') {
        // Loudness cannot be measured here, so keep everything and cut by time only.
        spoken += TICK
      } else {
        analyser.getFloatTimeDomainData(samples)
        let sum = 0
        for (const s of samples) sum += s * s
        const level = Math.sqrt(sum / samples.length)
        floor += (level - floor) * (level < floor ? 0.3 : 0.002)
        if (level > Math.min(0.03, Math.max(0.008, floor * 3))) {
          spoken += TICK
          quiet = 0
        } else quiet += TICK
      }
      if (length > MAX_PIECE || (length > minSeconds * 1000 && quiet >= PAUSE)) cut(true)
    }, TICK)

    let finished = false
    const end = async (keep: boolean) => {
      if (finished) return
      finished = true
      window.clearInterval(timer)
      session.current = null
      setListening(false)
      if (!keep) spoken = 0
      await cut(false)
      stream.getTracks().forEach((t) => t.stop())
      ctx.close()
    }
    // The microphone can be taken away, for example by a phone call.
    stream.getAudioTracks()[0].onended = () => (ended.current = end(true))

    session.current = {
      stop: () => {
        if (!finished) ended.current = end(true)
      },
      cancel: () => void end(false),
    }
    setMessage('Listening…')
    setListening(true)
  }

  function startBasic() {
    if (!SpeechRec) {
      alert('Voice typing is not supported in this browser. Try Chrome or Edge.')
      return
    }
    let wanted = true
    const r = new SpeechRec()
    r.continuous = true
    r.interimResults = true
    r.lang = navigator.language || 'en-US'
    const idle = 'Listening… (basic)'

    r.onresult = (e: any) => {
      let live = ''
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const text: string = e.results[i][0].transcript
        if (e.results[i].isFinal) h.current.onText(text.trim())
        else live += text
      }
      setMessage(live || idle)
    }
    r.onerror = (e: any) => {
      if (e.error === 'no-speech' || e.error === 'aborted') return
      wanted = false
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        alert('Microphone permission is blocked. Allow it in the browser address bar and try again.')
      } else if (e.error === 'network') {
        alert('Voice typing needs an internet connection.')
      } else {
        alert('Voice typing stopped: ' + e.error)
      }
    }
    ended.current = new Promise<void>((resolve) => {
      r.onend = () => {
        if (wanted) {
          // The browser stops after a pause; start again until you press stop.
          try {
            r.start()
            return
          } catch {
            wanted = false
          }
        }
        session.current = null
        setListening(false)
        resolve()
      }
    })

    session.current = {
      stop: () => {
        wanted = false
        r.stop()
      },
      cancel: () => {
        wanted = false
        r.abort()
      },
    }
    r.start()
    setMessage(idle)
    setListening(true)
  }

  async function start() {
    if (session.current || starting.current) return
    starting.current = true
    try {
      const smart = await smartVoice()
      if (!alive.current) return
      if (smart) await startSmart(smart.minSeconds)
      else startBasic()
    } catch {
      alert('Could not use the microphone. Check that the browser has permission.')
    } finally {
      starting.current = false
    }
  }

  function stop() {
    session.current?.stop()
  }

  // Stops and waits until the last words have been written into the note.
  async function finish() {
    stop()
    await ended.current
    await queue.current
  }

  useEffect(() => {
    alive.current = true
    smartVoice() // check early, so the microphone button reacts at once
    return () => {
      alive.current = false
      session.current?.cancel()
    }
  }, [])

  return {
    listening,
    working: pending > 0,
    label: listening ? message : 'Writing your words…',
    start,
    stop,
    finish,
  }
}