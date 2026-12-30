import { supabase } from './supabase'

// Talks to the "transcribe" function on Supabase (see VOICE-SETUP.md).

export interface SmartVoice {
  minSeconds: number // how much speech to collect before sending a piece
}

let check: Promise<SmartVoice | null> | null = null
let pausedUntil = 0

// Returns null when the function is not set up, so the app can use the browser's own voice typing.
export function smartVoice(): Promise<SmartVoice | null> {
  if (Date.now() < pausedUntil) return Promise.resolve(null)
  check ??= supabase.functions
    .invoke('transcribe', { method: 'GET' })
    .then(({ data, error }) => {
      if (!error && data?.ready) return { minSeconds: Number(data.minSeconds) || 15 }
      check = null // look again next time
      return null
    })
    .catch(() => {
      check = null
      return null
    })
  return check
}

export class LimitError extends Error {}

export async function transcribe(blob: Blob): Promise<string> {
  const ext = blob.type.includes('mp4') ? 'mp4' : blob.type.includes('ogg') ? 'ogg' : 'webm'
  for (let attempt = 1; ; attempt++) {
    const form = new FormData()
    form.append('file', blob, `speech.${ext}`)
    const { data, error } = await supabase.functions.invoke('transcribe', {
      body: form,
      signal: AbortSignal.timeout(45_000),
    })
    if (!error) return String(data?.text ?? '').trim()
    if (attempt === 1) {
      await new Promise((r) => setTimeout(r, 1500))
      continue
    }
    if ((error.context as Response | undefined)?.status === 429) {
      pausedUntil = Date.now() + 10 * 60_000
      throw new LimitError('The speech service limit has been reached for now')
    }
    throw error
  }
}