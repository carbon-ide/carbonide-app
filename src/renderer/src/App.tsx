import { ChromeGallery } from './ui/ChromeGallery'
import { FeedbackGallery } from './ui/FeedbackGallery'
import { FormsGallery } from './ui/FormsGallery'

export function App(): React.JSX.Element {
  return (
    <main className="app-shell">
      <FormsGallery />
      <FeedbackGallery />
      <ChromeGallery />
    </main>
  )
}
