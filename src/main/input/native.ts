/**
 * Lazy loaders for the two native addons. They are `require`d on first use (never at import time):
 * a package built on another OS may lack the koffi binary for this one, and that must only cost the
 * koffi backend, not the whole main process.
 *
 * The koffi surface is described structurally (only what the backends use) so that the logic can be
 * unit-tested with a fake.
 */
import { createRequire } from 'node:module'

export type NativeFn = (...args: never[]) => unknown

export interface KoffiLibrary {
  func(prototype: string): unknown
}

export interface KoffiModule {
  load(path: string): KoffiLibrary
  struct(name: string, def: Record<string, unknown>): unknown
  union(name: string, def: Record<string, unknown>): unknown
  sizeof(type: unknown): number
  offsetof(type: unknown, member: string): number
  decode(ptr: unknown, type: string, len?: number): unknown
}

export interface RobotjsModule {
  setMouseDelay(ms: number): void
  setKeyboardDelay(ms: number): void
  setXDisplayName?(name: string): void
  moveMouse(x: number, y: number): void
  dragMouse(x: number, y: number, button?: string): void
  mouseToggle(down: 'down' | 'up', button?: string): void
  mouseClick(button?: string, double?: boolean): void
  scrollMouse(x: number, y: number): void
  keyToggle(key: string, down: 'down' | 'up', modifiers?: string | string[]): void
  keyTap(key: string, modifiers?: string | string[]): void
  unicodeTap(codePoint: number): void
  typeString(text: string): void
  getMousePos(): { x: number; y: number }
  updateScreenMetrics?(): void
}

export type NativeRequire = (id: string) => unknown

let cachedRequire: NativeRequire | null = null
function defaultRequire(): NativeRequire {
  cachedRequire ??= createRequire(import.meta.url) as NativeRequire
  return cachedRequire
}

export function loadKoffi(nativeRequire: NativeRequire = defaultRequire()): KoffiModule {
  return nativeRequire('koffi') as KoffiModule
}

export function loadRobotjs(nativeRequire: NativeRequire = defaultRequire()): RobotjsModule {
  return nativeRequire('@jitsi/robotjs') as RobotjsModule
}
