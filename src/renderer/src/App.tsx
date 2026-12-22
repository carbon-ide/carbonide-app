import { ChromeGallery } from './ui/ChromeGallery'
import { DataGallery } from './ui/DataGallery'
import { FeedbackGallery } from './ui/FeedbackGallery'
import { FormsGallery } from './ui/FormsGallery'
import { GraphGallery } from './ui/GraphGallery'
import { OverlaysGallery } from './ui/OverlaysGallery'

export function App(): React.JSX.Element {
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
