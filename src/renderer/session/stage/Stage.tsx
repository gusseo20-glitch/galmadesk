import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react'
import type { EffectiveKeyboardMode, FitMode, InputMessage, Platform } from '@shared/protocol'
import { KeyboardController, keyEventLike, modifierFlags } from '../keyboard/controller'
import type { LocalCommand } from '../keyboard/logic'
import { originalSize } from './mapping'
import { PointerController, type StageGeometry } from './pointer'

export interface StageHandle {
  /** Gives keyboard focus to the remote screen. */
  focus(): void
  hasFocus(): boolean
  /** "Send combination": explicit key sequence. */
  sendKeys(codes: readonly string[]): void
  /** Releases everything held on the host on behalf of this viewer. */
  releaseAll(): void
}

export interface StageProps {
  ref?: Ref<StageHandle>
  stream: MediaStream | null
  /** The picture may be shown (the certificate check is done). */
  showVideo: boolean
  /** Reconnecting: keep the last frame, dimmed. */
  frozen: boolean
  /** Input is captured (session view on screen). */
  live: boolean
  /** Input is actually sent (permission, capability, not view-only): only affects the cursor. */
  canControl: boolean
  fit: FitMode
  displayId: string | null
  keyboardMode: EffectiveKeyboardMode
  /** Platform of this device. */
  platform: Platform
  label: string
  send: (message: InputMessage) => void
  /** `{t:'r'}` */
  sendReleaseAll: () => void
  onLocalCommand: (command: LocalCommand) => void
  /** Pointer moved over the stage (client coordinates). */
  onPointerActivity?: (clientY: number) => void
}

/**
 * The remote screen: `<video>` + input capture. Keyboard focus sits on the picture (or, while it
 * is not shown, on the capture element around it) in the physical mode and on a hidden editable
 * element in the text mode (composed text can only be read from an editable element).
 */
export function Stage(props: StageProps) {
  const { stream, showVideo, frozen, live, canControl, fit, keyboardMode, label } = props
  const captureRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const sinkRef = useRef<HTMLTextAreaElement>(null)
  const [videoSize, setVideoSize] = useState({ width: 0, height: 0 })
  const [dpr, setDpr] = useState(() => window.devicePixelRatio || 1)

  // the controllers outlive renders; they read the latest props through this ref
  const latest = useRef(props)
  useLayoutEffect(() => {
    latest.current = props
  })

  const controllers = useRef<{ keyboard: KeyboardController; pointer: PointerController } | null>(null)
  if (controllers.current === null) {
    // Nothing leaves this component unless the session is live and the host lets us control it.
    const forward = (message: InputMessage): void => {
      const current = latest.current
      if (current.live && current.canControl) current.send(message)
    }
    controllers.current = {
      keyboard: new KeyboardController({
        platform: props.platform,
        mode: keyboardMode,
        send: forward,
        onLocalCommand: (command) => latest.current.onLocalCommand(command)
      }),
      pointer: new PointerController({
        send: forward,
        geometry: (): StageGeometry | null => {
          const video = videoRef.current
          const current = latest.current
          if (!video || !current.live || current.displayId === null || video.videoWidth === 0) return null
          const rect = video.getBoundingClientRect()
          return {
            fit: current.fit,
            box: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
            video: { width: video.videoWidth, height: video.videoHeight },
            displayId: current.displayId
          }
        }
      })
    }
  }
  const { keyboard, pointer } = controllers.current

  const focusSink = (): void => {
    if (latest.current.keyboardMode === 'text') {
      sinkRef.current?.focus({ preventScroll: true })
      return
    }
    // the picture itself when it is on screen (a hidden element cannot take the focus)
    const video = videoRef.current
    if (video && latest.current.showVideo) video.focus({ preventScroll: true })
    if (document.activeElement !== video) captureRef.current?.focus({ preventScroll: true })
  }
  const hasFocus = (): boolean => {
    const active = document.activeElement
    return active !== null && (active === captureRef.current || active === sinkRef.current || active === videoRef.current)
  }
  /** Tell the host to let go of everything, and forget what we believe is held. */
  const letGo = (): void => {
    keyboard.releaseAll()
    pointer.cancel()
    if (latest.current.live && latest.current.canControl) latest.current.sendReleaseAll()
  }

  useImperativeHandle(props.ref, () => ({
    focus: focusSink,
    hasFocus,
    sendKeys: (codes) => keyboard.sendKeys(codes),
    releaseAll: letGo
  }))

  // ---- video element ----
  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    if (video.srcObject !== stream) video.srcObject = stream
    if (stream) void video.play().catch(() => undefined)
  }, [stream])

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    const update = (): void => setVideoSize((old) => (old.width === video.videoWidth && old.height === video.videoHeight ? old : { width: video.videoWidth, height: video.videoHeight }))
    video.addEventListener('loadedmetadata', update)
    video.addEventListener('resize', update)
    update()
    return () => {
      video.removeEventListener('loadedmetadata', update)
      video.removeEventListener('resize', update)
    }
  }, [])

  useEffect(() => {
    // devicePixelRatio changes when the window moves to another monitor or the zoom changes
    const query = window.matchMedia(`(resolution: ${dpr}dppx)`)
    const update = (): void => setDpr(window.devicePixelRatio || 1)
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [dpr])

  // ---- keyboard mode, liveness ----
  useEffect(() => {
    const moveFocus = hasFocus()
    keyboard.setMode(keyboardMode)
    if (moveFocus) focusSink()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyboardMode])

  useEffect(() => {
    if (live) {
      focusSink()
      return () => {
        // the session view went away (reconnecting, ended): the channel may be gone, forget silently
        keyboard.reset()
        pointer.cancel()
      }
    }
    return undefined
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live])

  // control was taken away: the host has already let go of everything, so forget without sending
  useEffect(() => {
    if (!canControl) {
      keyboard.reset()
      pointer.cancel()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canControl])

  // a display switch invalidates pending pointer state (stale events must not land on the new display)
  useEffect(() => {
    pointer.cancel()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.displayId])

  // ---- DOM events ----
  useEffect(() => {
    const capture = captureRef.current
    const sink = sinkRef.current
    if (!capture || !sink) return
    const isLive = (): boolean => latest.current.live
    const stop = (event: Event): void => {
      event.preventDefault()
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isLive()) return
      if (keyboard.handleKeyDown(keyEventLike(event))) event.preventDefault()
      event.stopPropagation()
    }
    const onKeyUp = (event: KeyboardEvent): void => {
      if (!isLive()) return
      keyboard.handleKeyUp({ code: event.code, capsLock: event.getModifierState('CapsLock'), numLock: event.getModifierState('NumLock') })
      event.preventDefault()
      event.stopPropagation()
    }
    const onBeforeInput = (event: InputEvent): void => {
      if (keyboard.handleBeforeInput({ inputType: event.inputType, data: event.data, isComposing: event.isComposing })) event.preventDefault()
    }
    const onCompositionEnd = (event: CompositionEvent): void => {
      if (isLive()) keyboard.handleCompositionEnd(event.data)
      sink.value = ''
    }
    const onInput = (event: Event): void => {
      // nothing may accumulate in the hidden element (composition text is cleared at its end)
      if (!(event as InputEvent).isComposing) sink.value = ''
    }

    const onPointer = (event: PointerEvent): void => {
      latest.current.onPointerActivity?.(event.clientY)
      if (!isLive() || event.pointerType === 'touch') return
      keyboard.resync(modifierFlags(event))
      const wasDragging = pointer.dragging
      const dragging = pointer.pointer(event)
      if (event.type === 'pointerdown') {
        if (!hasFocus()) focusSink()
        if (dragging && !capture.hasPointerCapture(event.pointerId)) capture.setPointerCapture(event.pointerId)
      } else if (wasDragging && !dragging && capture.hasPointerCapture(event.pointerId)) {
        capture.releasePointerCapture(event.pointerId)
      }
    }
    const onPointerLost = (): void => {
      // capture taken away while a button is down (alt-tab, system dialog): the release never arrives
      if (pointer.dragging) {
        pointer.cancel()
        latest.current.sendReleaseAll()
      }
    }
    const onWheel = (event: WheelEvent): void => {
      // always prevented: Ctrl+wheel must not zoom the application
      event.preventDefault()
      if (!isLive()) return
      pointer.wheel(event, capture.clientHeight)
    }
    const onMouseDown = (event: MouseEvent): void => {
      // no middle-click autoscroll, no text selection, no focus change by default (we focus ourselves)
      if (event.target === sink) return
      event.preventDefault()
    }
    const onFocusOut = (event: FocusEvent): void => {
      const next = event.relatedTarget
      if (next === capture || next === sink || next === videoRef.current) return // moving between our own focus targets
      if (isLive()) letGo()
    }

    capture.addEventListener('keydown', onKeyDown)
    capture.addEventListener('keyup', onKeyUp)
    sink.addEventListener('beforeinput', onBeforeInput)
    sink.addEventListener('compositionend', onCompositionEnd)
    sink.addEventListener('input', onInput)
    sink.addEventListener('paste', stop)
    sink.addEventListener('drop', stop)
    capture.addEventListener('pointerdown', onPointer)
    capture.addEventListener('pointermove', onPointer)
    capture.addEventListener('pointerup', onPointer)
    capture.addEventListener('pointercancel', onPointerLost)
    capture.addEventListener('lostpointercapture', onPointerLost)
    capture.addEventListener('wheel', onWheel, { passive: false })
    capture.addEventListener('mousedown', onMouseDown)
    capture.addEventListener('auxclick', stop)
    capture.addEventListener('contextmenu', stop)
    capture.addEventListener('dragstart', stop)
    capture.addEventListener('focusout', onFocusOut)

    const onWindowBlur = (): void => {
      if (isLive()) letGo()
    }
    const onVisibility = (): void => {
      if (document.visibilityState !== 'visible' && isLive()) letGo()
    }
    const onFullscreenChange = (): void => {
      // leaving fullscreen ends the keyboard lock: keys pressed during the transition may never be released
      if (document.fullscreenElement === null && isLive()) letGo()
    }
    window.addEventListener('blur', onWindowBlur)
    document.addEventListener('visibilitychange', onVisibility)
    document.addEventListener('fullscreenchange', onFullscreenChange)

    return () => {
      capture.removeEventListener('keydown', onKeyDown)
      capture.removeEventListener('keyup', onKeyUp)
      sink.removeEventListener('beforeinput', onBeforeInput)
      sink.removeEventListener('compositionend', onCompositionEnd)
      sink.removeEventListener('input', onInput)
      sink.removeEventListener('paste', stop)
      sink.removeEventListener('drop', stop)
      capture.removeEventListener('pointerdown', onPointer)
      capture.removeEventListener('pointermove', onPointer)
      capture.removeEventListener('pointerup', onPointer)
      capture.removeEventListener('pointercancel', onPointerLost)
      capture.removeEventListener('lostpointercapture', onPointerLost)
      capture.removeEventListener('wheel', onWheel)
      capture.removeEventListener('mousedown', onMouseDown)
      capture.removeEventListener('auxclick', stop)
      capture.removeEventListener('contextmenu', stop)
      capture.removeEventListener('dragstart', stop)
      capture.removeEventListener('focusout', onFocusOut)
      window.removeEventListener('blur', onWindowBlur)
      document.removeEventListener('visibilitychange', onVisibility)
      document.removeEventListener('fullscreenchange', onFullscreenChange)
      pointer.cancel()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const size = fit === 'original' && videoSize.width > 0 ? originalSize(videoSize, dpr) : null

  return (
    <div
      ref={captureRef}
      className="stage__capture"
      tabIndex={live ? 0 : -1}
      role="application"
      aria-label={label}
      data-control={live && canControl}
      data-frozen={frozen}
      data-keyboard={keyboardMode}
    >
      <div ref={scrollRef} className="stage__scroll" data-fit={fit}>
        <video
          ref={videoRef}
          className="stage__video"
          data-testid="viewer-video"
          aria-label={label}
          hidden={!showVideo}
          style={size ? { width: size.width, height: size.height } : undefined}
          autoPlay
          muted
          playsInline
          disablePictureInPicture
          tabIndex={-1}
        />
      </div>
      <textarea ref={sinkRef} className="stage__sink" tabIndex={-1} aria-label={label} autoCapitalize="off" autoComplete="off" autoCorrect="off" spellCheck={false} rows={1} />
    </div>
  )
}
