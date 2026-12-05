/**
 * dsh-walkie-talkie · 对讲机式听写
 *
 * 按住空格 200ms 开始录音，松开停止并转写。
 * 默认松开即发出；可切换为「回车确认」：转写进草稿，回车再发。
 * 轻点空格仍然是打一个空格。
 */
window.__ModuleLoader__.load({
  id: 'dsh-walkie-talkie',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    const HOLD_MS = 200
    const MAX_SECONDS = 120
    const MAX_BYTES = 12 * 1024 * 1024

    function withResolvers() {
      if (typeof Promise.withResolvers === 'function') return Promise.withResolvers()
      let resolve
      let reject
      const promise = new Promise((res, rej) => { resolve = res; reject = rej })
      return { promise, resolve, reject }
    }

    function throwIfAborted(signal) {
      if (signal && signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('cancelled')
    }

    class RecordingError extends Error {
      constructor(kind) { super(kind); this.name = 'RecordingError' }
    }

    /** 浏览器录音 + 16kHz PCM16 WAV（改自官方语音输入插件，MIT）。 */
    class Recording {
      constructor(onDispose, deviceId = '') {
        this.onDispose = onDispose
        this.deviceId = deviceId
        this.stream = undefined
        this.recorder = undefined
        this.context = undefined
        this.analyser = undefined
        this.samples = new Float32Array(256)
        this.chunks = []
        this.lifetime = new AbortController()
        this.disposal = undefined
      }

      async preview() {
        const devices = navigator.mediaDevices
        if (!devices) throw new RecordingError('unavailable')
        let stream
        try {
          stream = await devices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              ...(this.deviceId === '' ? {} : { deviceId: { exact: this.deviceId } }),
            },
            video: false,
          })
        } catch (error) {
          if (error instanceof DOMException) {
            if (error.name === 'NotAllowedError') throw new RecordingError('permission')
            if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') throw new RecordingError('deviceMissing')
          }
          throw error
        }
        if (this.lifetime.signal.aborted) {
          stream.getTracks().forEach((track) => { track.stop() })
          throw new RecordingError('cancelled')
        }
        this.stream = stream
        try {
          this.context = new AudioContext()
          this.analyser = this.context.createAnalyser()
          this.analyser.fftSize = this.samples.length
          this.context.createMediaStreamSource(stream).connect(this.analyser)
          for (const track of stream.getTracks()) {
            track.addEventListener('ended', () => { this.interrupted() }, { signal: this.lifetime.signal })
          }
        } catch (error) {
          await this.dispose()
          throw error
        }
      }

      async start() {
        if (typeof MediaRecorder === 'undefined') throw new RecordingError('unavailable')
        await this.preview()
        if (this.lifetime.signal.aborted) throw new RecordingError('cancelled')
        try {
          this.recorder = new MediaRecorder(this.stream)
          this.recorder.ondataavailable = (event) => {
            if (!this.lifetime.signal.aborted && event.data.size > 0) this.chunks.push(event.data)
          }
          this.recorder.onerror = () => { this.interrupted() }
          this.recorder.start()
        } catch (error) {
          await this.dispose()
          throw error
        }
      }

      interrupted() {
        if (this.lifetime.signal.aborted) return
        void this.dispose().catch(() => undefined)
      }

      amplitude() {
        if (!this.analyser) return 0
        this.analyser.getFloatTimeDomainData(this.samples)
        let sum = 0
        for (const sample of this.samples) sum += sample * sample
        return Math.sqrt(sum / this.samples.length)
      }

      async stop(maxDurationSeconds) {
        const recorder = this.recorder
        const context = this.context
        if (!recorder || !context || recorder.state !== 'recording') {
          await this.dispose()
          throw new RecordingError('empty')
        }
        try {
          await new Promise((resolve, reject) => {
            recorder.onstop = () => { resolve() }
            recorder.onerror = () => { reject(new RecordingError('empty')) }
            recorder.stop()
          })
          this.stream && this.stream.getTracks().forEach((track) => { track.stop() })
          throwIfAborted(this.lifetime.signal)
          const blob = new Blob(this.chunks, { type: recorder.mimeType })
          if (blob.size === 0) throw new RecordingError('empty')
          const decoded = await context.decodeAudioData(await blob.arrayBuffer())
          throwIfAborted(this.lifetime.signal)
          const frames = Math.max(1, Math.floor(Math.min(decoded.duration, maxDurationSeconds) * 16000))
          const offline = new OfflineAudioContext(1, frames, 16000)
          const source = offline.createBufferSource()
          source.buffer = decoded
          source.connect(offline.destination)
          source.start()
          const resampled = await offline.startRendering()
          throwIfAborted(this.lifetime.signal)
          return encodeWave(resampled.getChannelData(0))
        } finally {
          await this.dispose()
        }
      }

      dispose() {
        if (!this.disposal) {
          const closing = withResolvers()
          this.disposal = closing.promise
          void this.release().then(closing.resolve, closing.reject)
        }
        return this.disposal
      }

      async release() {
        this.lifetime.abort(new RecordingError('cancelled'))
        if (this.recorder && this.recorder.state === 'recording') this.recorder.stop()
        this.stream && this.stream.getTracks().forEach((track) => { track.stop() })
        this.stream = undefined
        const context = this.context
        this.context = undefined
        this.analyser = undefined
        this.chunks = []
        try {
          if (context && context.state !== 'closed') await context.close()
        } finally {
          this.onDispose()
        }
      }
    }

    function encodeWave(samples) {
      const bytes = new Uint8Array(44 + samples.length * 2)
      const view = new DataView(bytes.buffer)
      const text = (at, value) => { for (let i = 0; i < value.length; i += 1) bytes[at + i] = value.charCodeAt(i) }
      text(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); text(8, 'WAVE'); text(12, 'fmt ')
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
      view.setUint32(24, 16000, true); view.setUint32(28, 32000, true)
      view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data')
      view.setUint32(40, samples.length * 2, true)
      for (let i = 0; i < samples.length; i += 1) {
        const value = Math.max(-1, Math.min(1, samples[i]))
        view.setInt16(44 + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true)
      }
      return bytes
    }

    function audioBase64(bytes) {
      let text = ''
      for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192))
      return btoa(text)
    }

    function setVoiceActivity(state) {
      let el = document.getElementById('dsh-walkie-talkie-activity')
      if (!el) {
        el = document.createElement('span')
        el.id = 'dsh-walkie-talkie-activity'
        el.style.display = 'none'
        document.body.appendChild(el)
      }
      if (state) el.setAttribute('data-voice-activity', state)
      else el.removeAttribute('data-voice-activity')
    }

    const VOICEPRINT_URL = 'http://127.0.0.1:8902'
    async function voiceprintCall(path, body) {
      const res = await fetch(VOICEPRINT_URL + path, body === undefined ? {} : {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!res.ok) throw new Error('voiceprint ' + res.status)
      return res.json()
    }

    function WalkieTalkie(props) {
      const { inputActions, useInput, createRecording, transcribe, sessionId, interruptTurn, voiceprintStatus, voiceprintEnroll, voiceprintIdentify } = props
      const draft = useInput((state) => state.draft)
      const inputPhase = useInput((state) => state.phase)
      const draftRef = useRef(draft)
      draftRef.current = draft
      const inputPhaseRef = useRef(inputPhase)
      inputPhaseRef.current = inputPhase

      const [phase, setPhase] = useState('idle')
      // Always boot into "即发"; switching to 回车 only lasts for this page lifetime.
      const [confirm, setConfirm] = useState(false)
      const [note, setNote] = useState('')
      const phaseRef = useRef(phase)
      phaseRef.current = phase
      const confirmRef = useRef(confirm)
      confirmRef.current = confirm
      const armed = useRef(null)
      const recRef = useRef(null)
      const abortRef = useRef(null)
      const seq = useRef(0)
      const supplementRef = useRef(false)
      const [enrolled, setEnrolled] = useState(null)
      const enrollRef = useRef(null)

      useEffect(() => {
        let alive = true
        voiceprintStatus().then((snapshot) => {
          if (alive) setEnrolled(Boolean(snapshot && snapshot.enrolled))
        }).catch(() => undefined)
        return () => { alive = false }
      }, [voiceprintStatus])

      useEffect(() => {
        let disposed = false

        enrollRef.current = async () => {
          if (phaseRef.current !== 'idle') return
          const recording = createRecording()
          try {
            setNote('请说 10 秒…')
            setPhase('recording')
            setVoiceActivity('recording')
            await recording.start()
            await new Promise((resolve) => window.setTimeout(resolve, 10000))
            const bytes = await recording.stop(60)
            await voiceprintEnroll(audioBase64(bytes))
            setEnrolled(true)
            setNote('声纹已注册')
            window.setTimeout(() => { if (!disposed) setNote('') }, 3000)
          } catch (error) {
            if (!disposed) {
              setNote('注册失败：' + (error && error.message ? error.message : String(error)))
              window.setTimeout(() => { if (!disposed) setNote('') }, 4000)
            }
          } finally {
            setVoiceActivity(null)
            if (!disposed) setPhase('idle')
          }
        }

        function reset() {
          armed.current = null
          supplementRef.current = false
          const recording = recRef.current
          recRef.current = null
          abortRef.current && abortRef.current.abort()
          abortRef.current = null
          if (recording) void recording.dispose().catch(() => undefined)
          setVoiceActivity(null)
          if (!disposed) setPhase('idle')
        }

        function fail(message) {
          reset()
          if (!disposed) setNote(message)
        }

        async function finish(id) {
          const active = armed.current
          if (!active || active.id !== id) return
          if (!active.started) { active.stop = true; return }
          armed.current = null
          const recording = recRef.current
          recRef.current = null
          const controller = abortRef.current
          abortRef.current = null
          setPhase('transcribing')
          setVoiceActivity('transcribing')
          try {
            const bytes = await recording.stop(MAX_SECONDS)
            if (bytes.byteLength > MAX_BYTES) throw new Error('录音太大')
            let other = false
            if (readVoiceprintEnabled()) {
              try {
                const verdict = await voiceprintIdentify(audioBase64(bytes))
                if (verdict && verdict.enrolled && !(verdict.matched && verdict.owner)) other = true
              } catch (_error) { /* voiceprint is optional */ }
            }
            const result = await transcribe({ audioBase64: audioBase64(bytes) }, controller.signal)
            if (controller.signal.aborted) { setPhase('idle'); return }
            if (!result || !result.ok) throw new Error(result && result.error ? result.error.message : '转写失败')
            const text = String(result.value && result.value.text ? result.value.text : '').trim()
            if (text === '') {
              setPhase('idle')
              setNote('没听清，再说一次？')
              window.setTimeout(() => { if (!disposed) setNote('') }, 3000)
              return
            }
            if (other) {
              const marked = '（其他人）' + text
              const insertedOther = inputActions.insertText(marked, active.span)
              if (!insertedOther) inputActions.setDraft(draftRef.current + marked)
              if (!disposed) setPhase('idle')
              setNote('其他人说话')
              window.setTimeout(() => { if (!disposed) setNote('') }, 3000)
              return
            }
            if (supplementRef.current) {
              supplementRef.current = false
              try { await interruptTurn(sessionId) } catch (_error) { /* ensure stop */ }
              const freeBy = Date.now() + 4000
              while (inputPhaseRef.current !== 'plain' && Date.now() < freeBy) {
                await new Promise((resolve) => window.setTimeout(resolve, 100))
              }
              await new Promise((resolve) => window.setTimeout(resolve, 200))
              const base = draftRef.current ? draftRef.current + '\n' : ''
              inputActions.setDraft(base + '补充：' + text)
              inputActions.submit()
              if (!disposed) setPhase('idle')
              return
            }
            const inserted = inputActions.insertText(text, active.span)
            if (!inserted) inputActions.setDraft(draftRef.current + text)
            if (!confirmRef.current) {
              window.setTimeout(() => {
                try { inputActions.submit() } catch (_error) { /* ignore */ }
              }, 0)
            }
            if (!disposed) setPhase('idle')
          } catch (error) {
            if (controller.signal.aborted) { if (!disposed) setPhase('idle'); return }
            console.warn('[walkie-talkie] transcribe failed', error)
            fail('转写失败：' + (error && error.message ? error.message : String(error)))
          } finally {
            setVoiceActivity(null)
          }
        }

        async function begin(id) {
          const active = armed.current
          if (!active || active.id !== id) return
          setNote('')
          const recording = createRecording()
          recRef.current = recording
          const controller = new AbortController()
          abortRef.current = controller
          setPhase('recording')
          setVoiceActivity('recording')
          void (async () => {
            supplementRef.current = false
            try {
              const outcome = await interruptTurn(sessionId)
              supplementRef.current = Boolean(outcome && outcome.wasRunning)
            } catch (_error) { /* interrupt is best effort */ }
          })()
          try {
            await recording.start()
            if (disposed) return
            active.started = true
            if (active.stop) void finish(active.id)
          } catch (error) {
            if (!disposed) fail('麦克风不可用：' + (error && error.message ? error.message : String(error)))
          }
        }

        function cancel() {
          const active = armed.current
          if (!active) return
          window.clearTimeout(active.timer)
          reset()
        }

        function isComposerTarget(target) {
          if (!(target instanceof Element)) return false
          const editable = target.isContentEditable === true
            || target instanceof HTMLTextAreaElement
            || target instanceof HTMLInputElement
          return editable && target.closest('[data-conversation-region="composer"]') !== null
        }

        function onKeyDown(event) {
          if (event.code !== 'Space' || event.isComposing || event.keyCode === 229) return
          if (!isComposerTarget(event.target)) return
          if (armed.current) {
            // Auto-repeat while holding: swallow every repeat so the editor never sees it.
            event.preventDefault()
            event.stopPropagation()
            return
          }
          if (event.repeat) return
          event.preventDefault()
          event.stopPropagation()
          const id = ++seq.current
          const active = { id, span: inputActions.captureInsertion(), started: false, stop: false, timer: 0 }
          armed.current = active
          active.timer = window.setTimeout(() => { void begin(id) }, HOLD_MS)
        }

        function onKeyUp(event) {
          if (event.code !== 'Space') return
          const active = armed.current
          if (!active) return
          event.preventDefault()
          event.stopPropagation()
          window.clearTimeout(active.timer)
          if (active.started) { void finish(active.id); return }
          armed.current = null
          const inserted = inputActions.insertText(' ', active.span)
          if (!inserted) inputActions.setDraft(draftRef.current + ' ')
        }

        function onEscape(event) {
          if (event.key === 'Escape' && armed.current) { event.preventDefault(); cancel() }
        }
        function onBlur() { if (armed.current) cancel() }
        function onVisibility() { if (document.hidden && armed.current) cancel() }

        document.addEventListener('keydown', onKeyDown, true)
        document.addEventListener('keyup', onKeyUp, true)
        document.addEventListener('keydown', onEscape)
        document.addEventListener('visibilitychange', onVisibility)
        window.addEventListener('blur', onBlur)
        return () => {
          disposed = true
          enrollRef.current = null
          document.removeEventListener('keydown', onKeyDown, true)
          document.removeEventListener('keyup', onKeyUp, true)
          document.removeEventListener('keydown', onEscape)
          document.removeEventListener('visibilitychange', onVisibility)
          window.removeEventListener('blur', onBlur)
          cancel()
        }
      }, [inputActions, createRecording, transcribe])

      const recording = phase === 'recording'
      const transcribing = phase === 'transcribing'
      const modeLabel = confirm ? '对讲·回车' : '对讲·即发'
      const label = note !== '' ? note : recording ? '说话中' : transcribing ? '识别中' : modeLabel
      const dotColor = note !== '' ? '#ff8a80' : recording ? '#ff6b6b' : transcribing ? '#6fe9ff' : '#8a93a6'
      const title = '对讲机：按住空格说话，松开' + (confirm ? '进草稿、回车发出' : '即发出') + '；点我切换模式'
      const talkButton = h('button', {
        type: 'button',
        title,
        'aria-label': title,
        onMouseDown: (event) => { event.preventDefault() },
        onClick: () => {
          setConfirm(!confirmRef.current)
        },
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
          height: '28px',
          padding: '0 10px',
          borderRadius: '14px',
          border: '1px solid rgba(140,160,200,0.35)',
          background: recording ? 'rgba(255,107,107,0.14)' : 'transparent',
          color: note !== '' ? '#ffb4a8' : '#c7cfdd',
          fontSize: '12px',
          cursor: 'pointer',
          whiteSpace: 'nowrap',
          maxWidth: note !== '' ? '420px' : '160px',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        },
      }, h('span', { style: { color: dotColor, fontSize: '10px', lineHeight: 1 } }, '●'), label)
      return talkButton
    }

    const VOICEPRINT_PROMPT = '今天天气不错，我们一起来测试对讲机的声音。请用平常的语速和音量，把这句话读两遍。'

    function readVoiceprintEnabled() {
      try { return window.localStorage.getItem('dsh-walkie-talkie.voiceprint') !== '0' } catch (_error) { return true }
    }
    function writeVoiceprintEnabled(value) {
      try { window.localStorage.setItem('dsh-walkie-talkie.voiceprint', value ? '1' : '0') } catch (_error) { /* ignore */ }
    }

    function WalkiePanel(props) {
      const { voiceprintStatus, voiceprintEnroll, voiceprintDelete, createRecording } = props
      const [status, setStatus] = useState(null)
      const [busy, setBusy] = useState(false)
      const [note, setNote] = useState('')
      const [enabled, setEnabled] = useState(readVoiceprintEnabled)
      const [name, setName] = useState('')
      const [owner, setOwner] = useState(true)

      async function refresh() {
        try { setStatus(await voiceprintStatus()) } catch (_error) { setStatus(null) }
      }
      useEffect(() => { void refresh() }, [voiceprintStatus])

      async function enroll() {
        if (busy) return
        setBusy(true)
        setNote('请朗读上面的句子，录 10 秒…')
        const recording = createRecording()
        try {
          await recording.start()
          await new Promise((resolve) => window.setTimeout(resolve, 10000))
          const bytes = await recording.stop(60)
          await voiceprintEnroll(audioBase64(bytes), name.trim() || '未命名声纹', owner)
          setName('')
          setNote('已添加')
          await refresh()
        } catch (error) {
          setNote('注册失败：' + (error && error.message ? error.message : String(error)))
        } finally {
          setBusy(false)
        }
      }

      async function remove(id) {
        try {
          await voiceprintDelete(id)
          await refresh()
        } catch (error) {
          setNote('删除失败：' + (error && error.message ? error.message : String(error)))
        }
      }

      const prints = status && Array.isArray(status.prints) ? status.prints : []
      const available = status !== null
      const rowStyle = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', padding: '10px 0', borderBottom: '1px solid rgba(140,160,200,0.15)' }
      const labelStyle = { color: '#c7cfdd', fontSize: '13px' }
      const inputStyle = { height: '28px', padding: '0 8px', borderRadius: '6px', border: '1px solid rgba(140,160,200,0.35)', background: 'transparent', color: '#e6eaf2', fontSize: '13px', width: '180px' }

      return h('div', { style: { padding: '16px', color: '#e6eaf2', fontSize: '13px', lineHeight: 1.6 } }, [
        h('div', { style: { fontWeight: 600, fontSize: '16px', marginBottom: '4px' } }, '对讲机'),
        h('div', { style: { color: '#8a93a6', marginBottom: '14px' } }, '按住空格说话、松开即发；这里管理声纹识别。'),
        h('div', { style: { fontWeight: 600, fontSize: '14px', margin: '6px 0 8px' } }, '声纹'),
        h('div', { style: { color: '#8a93a6', marginBottom: '10px' } }, '可以存多个声纹（不同状态、不同人）；说话时比对，标“本人”的才算亮亮。'),
        h('div', { style: { padding: '10px 12px', borderRadius: '8px', background: 'rgba(160,130,255,0.10)', border: '1px solid rgba(160,130,255,0.25)', marginBottom: '8px' } }, [
          h('div', { style: { color: '#b9a8ff', fontSize: '12px', marginBottom: '4px' } }, '录音时请朗读下面这句：'),
          h('div', { style: { fontSize: '13px' } }, VOICEPRINT_PROMPT),
        ]),
        h('div', { style: rowStyle },
          h('span', { style: labelStyle }, '启用声纹识别'),
          h('input', {
            type: 'checkbox',
            checked: enabled,
            onChange: (event) => { setEnabled(event.target.checked); writeVoiceprintEnabled(event.target.checked) },
          })),
        h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', padding: '12px 0 6px', flexWrap: 'wrap' } }, [
          h('input', {
            type: 'text',
            placeholder: '名称，如：亮亮-正常',
            value: name,
            onInput: (event) => setName(event.target.value),
            style: inputStyle,
          }),
          h('label', { style: { display: 'flex', alignItems: 'center', gap: '4px', color: '#c7cfdd' } }, [
            h('input', { type: 'checkbox', checked: owner, onChange: (event) => setOwner(event.target.checked) }),
            '这是我（亮亮）',
          ]),
          h('button', {
            type: 'button',
            disabled: busy || !available,
            onClick: () => { void enroll() },
            style: {
              height: '28px', padding: '0 12px', borderRadius: '14px',
              border: '1px solid rgba(160,130,255,0.5)', background: busy ? 'rgba(160,130,255,0.15)' : 'transparent',
              color: '#b9a8ff', fontSize: '13px', cursor: busy ? 'default' : 'pointer',
            },
          }, busy ? '录音中…' : '录 10 秒添加'),
        ]),
        note !== '' ? h('div', { style: { color: '#8a93a6', fontSize: '12px', marginBottom: '6px' } }, note) : null,
        h('div', { style: { fontWeight: 600, marginTop: '10px' } }, '已注册声纹（' + prints.length + '）'),
        prints.length === 0
          ? h('div', { style: { color: '#8a93a6', fontSize: '12px' } }, '还没有声纹。上面录 10 秒就能添加。')
          : prints.map((item) => h('div', { key: item.id, style: rowStyle }, [
            h('span', { style: labelStyle }, (item.owner ? '本人 · ' : '其他人 · ') + item.name),
            h('button', {
              type: 'button',
              onClick: () => { void remove(item.id) },
              style: { background: 'transparent', border: 'none', color: '#ff8a80', cursor: 'pointer', fontSize: '12px' },
            }, '删除'),
          ])),
        h('div', { style: { color: '#8a93a6', fontSize: '12px', marginTop: '12px' } },
          '说话时与所有声纹比对：命中的那条标记为“本人”就算亮亮，否则算其他人。'),
      ])
    }

    function PanelIcon(props) {
      const size = props && props.size ? props.size : 18
      const color = props && props.active ? '#b9a8ff' : '#8a93a6'
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: '9', y: '3', width: '6', height: '10', rx: '3', stroke: color, strokeWidth: '1.6' }),
        h('path', { d: 'M6 11a6 6 0 0 0 12 0', stroke: color, strokeWidth: '1.6', fill: 'none' }),
        h('path', { d: 'M12 17v3', stroke: color, strokeWidth: '1.6', fill: 'none' }))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const recordings = new Set()
        ctx.effect(() => async () => {
          await Promise.all([...recordings].map((recording) => recording.dispose().catch(() => undefined)))
        })

        let speechApi = null
        let sessionApi = null
        const actions = {
          createRecording: () => {
            const recording = new Recording(() => { recordings.delete(recording) })
            recordings.add(recording)
            return recording
          },
          sessionState: async (id) => (sessionApi ? sessionApi.state({ sessionId: id }) : undefined),
          sessionCancel: async (id) => (sessionApi ? sessionApi.cancel({ sessionId: id }) : undefined),
          interruptTurn: async (id) => {
            const res = await fetch('http://127.0.0.1:8903/interrupt', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId: id }),
            })
            if (!res.ok) throw new Error('interrupt ' + res.status)
            return res.json()
          },
          voiceprintStatus: () => voiceprintCall('/status'),
          voiceprintEnroll: (audio, name, owner) => voiceprintCall('/enroll', { audioBase64: audio, name, owner }),
          voiceprintDelete: (id) => voiceprintCall('/delete', { id }),
          voiceprintIdentify: (audio) => voiceprintCall('/identify', { audioBase64: audio }),
          transcribe: async (request, signal) => {
            let api = speechApi
            if (!api) {
              try { api = ctx.get('remote.speech') } catch (_error) { api = null }
            }
            if (!api) {
              return { ok: false, error: { message: '语音服务未就绪（Voice Input 可能未启用）' } }
            }
            try {
              const catalog = await api.catalog()
              const provider = catalog && catalog.providers
                ? catalog.providers.find((item) => item.id === catalog.selection.providerId)
                : undefined
              const phase = provider && provider.preparation ? provider.preparation.phase : undefined
              if (phase === 'unprepared' || phase === 'error') {
                return { ok: false, error: { message: `语音模型状态 ${phase}：请到 插件 → Voice Input 准备` } }
              }
            } catch (_error) { /* catalog is advisory */ }
            return api.transcribe(request, signal)
          },
        }

        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'walkie-talkie',
          order: 60,
          inject: () => actions,
        }, WalkieTalkie))

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'walkie-talkie',
          order: 100,
          label: () => '对讲机',
        }, PanelIcon))

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'walkie-talkie',
          inject: () => actions,
        }, WalkiePanel))

        // The speech namespace is a nested service; capture it through its own inject scope.
        try {
          ctx.inject(['remote.speech'], (scope) => {
            speechApi = scope.remote.speech
            scope.effect(() => () => { speechApi = null })
          })
        } catch (error) {
          console.warn('[walkie-talkie] speech service not injectable yet', error)
        }

        // Session control lets a supplement interrupt the running turn before it is sent.
        try {
          ctx.inject(['remote.session'], (scope) => {
            sessionApi = scope.remote.session
            scope.effect(() => () => { sessionApi = null })
          })
        } catch (error) {
          console.warn('[walkie-talkie] session service not injectable yet', error)
        }
      },
    }
  },
})
