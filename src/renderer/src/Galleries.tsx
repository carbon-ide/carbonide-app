import { ChromeGallery } from './ui/ChromeGallery'
import { DataGallery } from './ui/DataGallery'
import { FeedbackGallery } from './ui/FeedbackGallery'
import { FormsGallery } from './ui/FormsGallery'
import { GraphGallery } from './ui/GraphGallery'
import { OverlaysGallery } from './ui/OverlaysGallery'

export function Galleries(): React.JSX.Element {
  return (
    <main className="app-shell">
      <FormsGallery />
      <FeedbackGallery />
      <ChromeGallery />
      <OverlaysGallery />
      <DataGallery />
      <GraphGallery />
    </main>
  )
}

export function shouldShowGalleries(
  search: string = typeof window === 'undefined' ? '' : window.location.search,
  isDev: boolean = import.meta.env.DEV
): boolean {
  if (!isDev) {
    return false
  }
  return new URLSearchParams(search).get('gallery') === '1'
}
