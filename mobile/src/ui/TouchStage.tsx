/**
 * The remote screen on a phone: the video, the zoom and pan of the view, and touch gestures turned
 * into remote pointer input (see gestures.ts for what each gesture does).
 */
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, type Ref } from 'react'
import { WHEEL_MAX_DELTA } from '@shared/constants'
import { viewToNormalized } from '@shared/geometry'
import type { InputMessage } from '@shared/protocol'
import { Gestures, IDENTITY_VIEW, clampView, panView, zoomView, type GestureMode, type Point, type Target, type TouchPoint, type ViewTransform } from './gestures'

export interface TouchStageHandle {
  resetZoom(): void
}

export interface TouchStageProps {
  ref?: Ref<TouchStageHandle>
  stream: MediaStream | null
  showVideo: boolean
  frozen: boolean
  /** Remote input may be sent (the connection drops it anyway when it may not). */
  canControl: boolean
  mode: GestureMode
  /** `RemoteHost.currentDisplay`; null until the host's hello. */
  displayId: string | null
  label: string
  send: (message: InputMessage) => void
  onZoomed: (zoomed: boolean) => void
}

const clampWheel = (value: number): number => Math.max(-WHEEL_MAX_DELTA, Math.min(WHEEL_MAX_DELTA, Math.round(value)))
const clamp01 = (value: number): number => Math.max(0, Math.min(1, value))

export function TouchStage({ ref, stream, showVideo, frozen, canControl, mode, displayId, label, send, onZoomed }: TouchStageProps) {
  const stageRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const cursorRef = useRef<HTMLDivElement>(null)
  const view = useRef<ViewTransform>(IDENTITY_VIEW)
  /** Trackpad pointer, normalised over the remote display. */
  const cursor = useRef({ x: 0.5, y: 0.5 })
  const latest = useRef({ canControl, mode, displayId, send, onZoomed })
  useLayoutEffect(() => {
    latest.current = { canControl, mode, displayId, send, onZoomed }
  })

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    if (video.srcObject !== stream) video.srcObject = stream
    if (stream) void video.play().catch(() => undefined)
  }, [stream])

  /** Everything that depends on the DOM, built once. */
  const api = useRef<{ gestures: Gestures; apply(next: ViewTransform): void; placeCursor(): void } | null>(null)
  useEffect(() => {
    const stage = stageRef.current
    const viewBox = viewRef.current
    const video = videoRef.current
    if (!stage || !viewBox || !video) return

    const stageSize = (): { width: number; height: number } => ({ width: stage.clientWidth, height: stage.clientHeight })
    /** The picture as shown: position and size on the phone's screen (zoom included). */
    const picture = (): { left: number; top: number; width: number; height: number } | null => {
      if (!(video.videoWidth > 0 && video.videoHeight > 0)) return null
      const box = video.getBoundingClientRect()
      const scale = Math.min(box.width / video.videoWidth, box.height / video.videoHeight)
      const width = video.videoWidth * scale
      const height = video.videoHeight * scale
      return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height }
    }
    const placeCursor = (): void => {
      const element = cursorRef.current
      const shown = picture()
      if (!element || !shown) return
      const origin = stage.getBoundingClientRect()
      element.style.transform = `translate(${shown.left - origin.left + cursor.current.x * shown.width}px, ${shown.top - origin.top + cursor.current.y * shown.height}px)`
    }
    const apply = (next: ViewTransform): void => {
      const was = view.current.scale > 1.001
      view.current = next
      viewBox.style.transform = `translate(${next.x}px, ${next.y}px) scale(${next.scale})`
      stage.dataset['zoom'] = next.scale.toFixed(2)
      placeCursor()
      const is = next.scale > 1.001
      if (was !== is) latest.current.onZoomed(is)
    }
    /** Screen point -> remote coordinates; null on the bars around the picture unless `clampOutside`. */
    const resolve = (at: Target, clampOutside = false): { x: number; y: number } | null => {
      if (at === 'cursor') return { ...cursor.current }
      const box = video.getBoundingClientRect()
      const point = viewToNormalized(at.x, at.y, { left: box.left, top: box.top, width: box.width, height: box.height }, { width: video.videoWidth, height: video.videoHeight })
      if (!point.inside && !clampOutside) return null
      if (!(video.videoWidth > 0)) return null
      cursor.current = { x: point.nx, y: point.ny }
      return { x: point.nx, y: point.ny }
    }
    const emit = (message: InputMessage): void => {
      if (latest.current.canControl) latest.current.send(message)
    }
    const local = (point: Point): Point => {
      const origin = stage.getBoundingClientRect()
      return { x: point.x - origin.left, y: point.y - origin.top }
    }

    const gestures = new Gestures(
      {
        click(button, at) {
          const d = latest.current.displayId
          const point = resolve(at)
          if (!point || d === null) return
          emit({ t: 'm', d, ...point })
          emit({ t: 'b', d, ...point, b: button, down: true })
          emit({ t: 'b', d, ...point, b: button, down: false })
        },
        move(at) {
          const d = latest.current.displayId
          const point = resolve(at, true)
          if (point && d !== null) emit({ t: 'm', d, ...point })
        },
        button(down, at) {
          const d = latest.current.displayId
          const point = resolve(at, true)
          if (point && d !== null) emit({ t: 'b', d, ...point, b: 0, down })
        },
        wheel(at, dx, dy) {
          const d = latest.current.displayId
          const point = resolve(at, true)
          const wheel = { dx: clampWheel(dx), dy: clampWheel(dy) }
          if (point && d !== null && (wheel.dx !== 0 || wheel.dy !== 0)) emit({ t: 'w', d, ...point, ...wheel })
        },
        zoom(factor, center) {
          apply(zoomView(view.current, factor, local(center), stageSize()))
        },
        pan(dx, dy) {
          apply(panView(view.current, dx, dy, stageSize()))
        },
        cursorBy(dx, dy) {
          const shown = picture()
          if (!shown) return
          cursor.current = { x: clamp01(cursor.current.x + dx / shown.width), y: clamp01(cursor.current.y + dy / shown.height) }
          // keep the pointer on screen while the view is zoomed in
          const origin = stage.getBoundingClientRect()
          const x = shown.left - origin.left + cursor.current.x * shown.width
          const y = shown.top - origin.top + cursor.current.y * shown.height
          const size = stageSize()
          const margin = 24
          const shiftX = x < margin ? margin - x : x > size.width - margin ? size.width - margin - x : 0
          const shiftY = y < margin ? margin - y : y > size.height - margin ? size.height - margin - y : 0
          if (view.current.scale > 1 && (shiftX !== 0 || shiftY !== 0)) apply(panView(view.current, shiftX, shiftY, size))
          else placeCursor()
        },
        longPress() {
          navigator.vibrate?.(15)
        }
      },
      {
        mode: () => latest.current.mode,
        zoomed: () => view.current.scale > 1.001,
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
      }
    )
    api.current = { gestures, apply, placeCursor }

    const points = (list: TouchList): TouchPoint[] => Array.from(list, (touch) => ({ id: touch.identifier, x: touch.clientX, y: touch.clientY }))
    const onStart = (event: TouchEvent): void => {
      event.preventDefault() // no synthetic mouse events, no focus change: the on-screen keyboard stays open
      gestures.start(points(event.targetTouches), event.timeStamp)
    }
    const onMove = (event: TouchEvent): void => {
      event.preventDefault()
      gestures.move(points(event.targetTouches))
    }
    const onEnd = (event: TouchEvent): void => {
      event.preventDefault()
      gestures.end(points(event.targetTouches), event.timeStamp)
    }
    const onCancel = (): void => gestures.cancel()
    stage.addEventListener('touchstart', onStart, { passive: false })
    stage.addEventListener('touchmove', onMove, { passive: false })
    stage.addEventListener('touchend', onEnd, { passive: false })
    stage.addEventListener('touchcancel', onCancel)
    const onMetadata = (): void => placeCursor()
    video.addEventListener('loadedmetadata', onMetadata)
    video.addEventListener('resize', onMetadata)
    // rotation, or the on-screen keyboard taking half of the screen
    const observer = new ResizeObserver(() => apply(clampView(view.current, stageSize())))
    observer.observe(stage)
    return () => {
      gestures.cancel()
      api.current = null
      stage.removeEventListener('touchstart', onStart)
      stage.removeEventListener('touchmove', onMove)
      stage.removeEventListener('touchend', onEnd)
      stage.removeEventListener('touchcancel', onCancel)
      video.removeEventListener('loadedmetadata', onMetadata)
      video.removeEventListener('resize', onMetadata)
      observer.disconnect()
    }
  }, [])

  // a held button must not outlive the right to control, the mode it was pressed in, or the picture
  useEffect(() => {
    api.current?.gestures.cancel()
    api.current?.placeCursor()
  }, [canControl, mode, displayId])

  useImperativeHandle(ref, () => ({ resetZoom: () => api.current?.apply(IDENTITY_VIEW) }), [])

  return (
    <div ref={stageRef} className="m-stage" data-testid="touch-stage" data-mode={mode} data-zoom="1.00" data-frozen={frozen}>
      <div ref={viewRef} className="m-stage__view">
        <video ref={videoRef} className="m-stage__video" data-testid="viewer-video" hidden={!showVideo} autoPlay playsInline muted disablePictureInPicture aria-label={label} />
      </div>
      <div ref={cursorRef} className="m-stage__cursor" data-testid="trackpad-cursor" hidden={!(mode === 'trackpad' && canControl && showVideo)} aria-hidden="true" />
    </div>
  )
}
