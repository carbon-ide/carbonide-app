import './styles.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'

document.documentElement.dataset.theme = 'graphite'

const root = document.getElementById('root')

if (!root) {
  throw new Error('Renderer root element is missing')
}

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>
)
