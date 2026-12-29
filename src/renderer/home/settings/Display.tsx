import type { Codec, FitMode, Fps, KeyboardMode, QualityPreset } from '@shared/protocol'
import { Segmented, Select, Switch } from '../../shared/components'
import { useT } from '../../shared/i18n/I18nProvider'
import { useConfig, useUpdateConfig } from '../context'
import { Group, SectionHead, Setting } from './parts'

const CODEC_NAMES: Record<Exclude<Codec, 'auto'>, string> = { av1: 'AV1', vp9: 'VP9', vp8: 'VP8', h264: 'H.264' }

/** Settings > Pantalla: defaults of the viewer (each session can change them). */
export function DisplaySettings() {
  const t = useT()
  const { viewer } = useConfig()
  const update = useUpdateConfig()
  return (
    <section className="section" aria-labelledby="t-display">
      <SectionHead id="t-display" title={t('settings.nav.display')} subtitle={t('settings.display.subtitle')} />
      <Group title={t('settings.display.image.title')}>
        <Setting label={t('settings.display.quality.label')} hint={t('settings.display.quality.hint')}>
          <Select<QualityPreset>
            label={t('settings.display.quality.label')}
            value={viewer.quality}
            onChange={(quality) => void update({ viewer: { quality } })}
            options={[
              { value: 'auto', label: t('quality.auto') },
              { value: 'sharp', label: `${t('quality.sharp')} · ${t('quality.sharpHint')}` },
              { value: 'smooth', label: `${t('quality.smooth')} · ${t('quality.smoothHint')}` },
              { value: 'saver', label: t('quality.saver') }
            ]}
          />
        </Setting>
        <Setting label={t('settings.display.codec.label')} hint={t('settings.display.codec.hint')}>
          <Select<Codec>
            label={t('settings.display.codec.label')}
            value={viewer.codec}
            onChange={(codec) => void update({ viewer: { codec } })}
            options={[{ value: 'auto', label: t('settings.display.codec.auto') }, ...(Object.keys(CODEC_NAMES) as Array<Exclude<Codec, 'auto'>>).map((codec) => ({ value: codec as Codec, label: CODEC_NAMES[codec] }))]}
          />
        </Setting>
        <Setting label={t('settings.display.fps.label')}>
          <Segmented<Fps>
            label={t('settings.display.fps.label')}
            value={viewer.fps}
            onChange={(fps) => void update({ viewer: { fps } })}
            options={[
              { value: 15, label: '15' },
              { value: 30, label: '30' },
              { value: 60, label: '60' }
            ]}
          />
        </Setting>
      </Group>
      <Group title={t('settings.display.view.title')}>
        <Setting label={t('settings.display.fit.label')}>
          <Select<FitMode>
            label={t('settings.display.fit.label')}
            value={viewer.fit}
            onChange={(fit) => void update({ viewer: { fit } })}
            options={[
              { value: 'window', label: t('fit.window') },
              { value: 'original', label: t('fit.original') },
              { value: 'fill', label: t('fit.fill') }
            ]}
          />
        </Setting>
        <Setting label={t('settings.display.keyboard.label')} hint={t('settings.display.keyboard.hint')}>
          <Select<KeyboardMode>
            label={t('settings.display.keyboard.label')}
            value={viewer.keyboardMode}
            onChange={(keyboardMode) => void update({ viewer: { keyboardMode } })}
            options={[
              { value: 'auto', label: t('settings.display.keyboard.auto') },
              { value: 'physical', label: t('settings.display.keyboard.physical') },
              { value: 'text', label: t('settings.display.keyboard.text') }
            ]}
          />
        </Setting>
        <Setting label={t('settings.display.fullscreen.label')}>
          <Switch label={t('settings.display.fullscreen.label')} checked={viewer.startFullscreen} onChange={(startFullscreen) => void update({ viewer: { startFullscreen } })} />
        </Setting>
      </Group>
    </section>
  )
}
