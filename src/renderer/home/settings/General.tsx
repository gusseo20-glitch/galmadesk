import { useEffect, useState } from 'react'
import { DEVICE_NAME_MAX } from '@shared/constants'
import type { LanguageSetting, OnClose, ThemeSetting } from '@shared/config'
import { useIsMac } from '../../shared/app/AppRoot'
import { Icon, Segmented, Select, Switch, TextInput } from '../../shared/components'
import { useT } from '../../shared/i18n/I18nProvider'
import { useConfig, useUpdateConfig } from '../context'
import { Group, SectionHead, Setting } from './parts'

export function General() {
  const t = useT()
  const isMac = useIsMac()
  const { general } = useConfig()
  const update = useUpdateConfig()
  const [name, setName] = useState(general.deviceName)
  const [nameError, setNameError] = useState(false)

  useEffect(() => {
    setName(general.deviceName)
    setNameError(false)
  }, [general.deviceName])

  const commitName = (): void => {
    const value = name.trim()
    if (value === general.deviceName) {
      setName(value)
      return
    }
    if (value === '' || value.length > DEVICE_NAME_MAX) {
      setNameError(true)
      return
    }
    void update({ general: { deviceName: value } })
  }

  return (
    <section className="section" aria-labelledby="t-general">
      <SectionHead id="t-general" title={t('settings.nav.general')} subtitle={t('settings.general.subtitle')} />
      <Group>
        <Setting label={t('settings.general.language.label')}>
          <Select<LanguageSetting>
            label={t('settings.general.language.label')}
            value={general.language}
            onChange={(language) => void update({ general: { language } })}
            options={[
              { value: 'system', label: t('settings.general.language.system') },
              { value: 'es', label: t('settings.general.language.es') },
              { value: 'en', label: t('settings.general.language.en') }
            ]}
          />
        </Setting>
        <Setting label={t('settings.general.theme.label')} hint={t('settings.general.theme.hint')}>
          <Segmented<ThemeSetting>
            label={t('settings.general.theme.label')}
            value={general.theme}
            onChange={(theme) => void update({ general: { theme } })}
            options={[
              { value: 'system', label: t('settings.general.theme.system') },
              { value: 'light', label: t('settings.general.theme.light') },
              { value: 'dark', label: t('settings.general.theme.dark') }
            ]}
          />
        </Setting>
        <Setting
          label={t('settings.general.deviceName.label')}
          htmlFor="device-name"
          hint={
            nameError ? (
              <span className="t-danger setting__error" role="alert">
                <Icon name="alert" />
                {t('settings.general.deviceName.error', { max: DEVICE_NAME_MAX })}
              </span>
            ) : (
              t('settings.general.deviceName.hint')
            )
          }
        >
          <TextInput
            id="device-name"
            data-testid="device-name"
            value={name}
            invalid={nameError}
            maxLength={DEVICE_NAME_MAX * 2}
            onChange={(event) => {
              setName(event.target.value)
              setNameError(false)
            }}
            onBlur={commitName}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitName()
              else if (event.key === 'Escape') {
                event.stopPropagation()
                setName(general.deviceName)
                setNameError(false)
              }
            }}
          />
        </Setting>
      </Group>

      <Group title={t('settings.general.startup.title')}>
        <Setting label={t('settings.general.autostart.label')} hint={t('settings.general.autostart.hint')}>
          <Switch label={t('settings.general.autostart.label')} checked={general.autostart} onChange={(autostart) => void update({ general: { autostart } })} />
        </Setting>
        <Setting label={t('settings.general.onClose.label')} hint={t(isMac ? 'settings.general.onClose.hintMac' : 'settings.general.onClose.hint')}>
          <Select<OnClose>
            label={t('settings.general.onClose.label')}
            value={general.onClose}
            onChange={(onClose) => void update({ general: { onClose } })}
            options={[
              { value: 'tray', label: t(isMac ? 'settings.general.onClose.trayMac' : 'settings.general.onClose.tray') },
              { value: 'quit', label: t('settings.general.onClose.quit') }
            ]}
          />
        </Setting>
      </Group>
    </section>
  )
}
