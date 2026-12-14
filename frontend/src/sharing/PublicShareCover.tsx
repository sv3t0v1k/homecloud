import { useState, type ComponentProps, type ReactNode, type Ref } from 'react'
import { CalendarDays } from 'lucide-react'
import { Icon } from '../ui/Icon'
import bayLocked from './covers/bay-locked.webp'
import type { PublicSharePresentation } from './publicShareApi'
import { asShareCoverPreset, normalizedCoverImage, publicShareCoverAssets } from './publicShareCoverAssets'

interface PublicShareCoverProps {
  title: string
  titleRef: Ref<HTMLHeadingElement>
  kicker: string
  kind: ComponentProps<typeof Icon>['name']
  authorized: boolean
  locked?: boolean
  presentation?: PublicSharePresentation
  expiresAt?: string | null
  brandDecoration?: ReactNode
}

export function PublicShareCover({ title, titleRef, kicker, kind, authorized, locked, presentation, expiresAt, brandDecoration }: PublicShareCoverProps) {
  const [unreadableImage, setUnreadableImage] = useState<string>()
  // Предварительный пейзаж общий и не зависит от настроек закрытой ссылки.
  const preset = authorized ? asShareCoverPreset(presentation?.systemCover) : locked ? 'bay-locked' : 'graphite'
  const systemImage = preset === 'bay-locked' ? bayLocked : publicShareCoverAssets[preset]
  const candidate = authorized ? normalizedCoverImage(presentation?.coverImage) : undefined
  const customImage = candidate !== unreadableImage ? candidate : undefined
  const expiration = authorized && expiresAt ? new Date(expiresAt) : null

  return <header className="public-share-cover" data-cover={preset} data-ready={authorized}>
    <img key={customImage ?? preset} className="public-share-cover-art" src={customImage ?? systemImage}
      data-custom={Boolean(customImage)} alt="" referrerPolicy="no-referrer" decoding="async"
      onError={customImage ? () => setUnreadableImage(customImage) : undefined} />
    <div className="public-share-cover-brand">
      <span className="public-share-cover-mark holiday-mark">
        <Icon name="cloud" width={26} height={26} strokeWidth={2} />
        {brandDecoration}
      </span>
      <span>HomeCloud</span>
    </div>
    <div className="public-share-cover-title">
      <p className="public-share-cover-kicker"><Icon name={kind} width={18} height={18} />{kicker}</p>
      <h1 ref={titleRef} tabIndex={-1} id="share-title" title={title} data-long-title={title.length > 60}>{title}</h1>
      {expiration && Number.isFinite(expiration.getTime()) ? <p className="public-share-cover-expiration">
        <CalendarDays aria-hidden="true" size={17} strokeWidth={1.7} />Доступ до <time dateTime={expiration.toISOString()}>
          {expiration.toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}
        </time>
      </p> : null}
    </div>
  </header>
}
