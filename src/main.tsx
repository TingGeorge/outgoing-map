import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './ui/tokens.css'
import './ui/global.css'

// WebKit rejects interactive-widget. Keep the keyboard from covering the form
// on browsers that support resizing the layout viewport.
const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]')
if (viewport && ('virtualKeyboard' in navigator || /Firefox\//.test(navigator.userAgent))) {
  viewport.content += ', interactive-widget=resizes-content'
}

// Turning the iPhone back upright scrolls a home screen app that was at the top down by the height of the status bar,
// and leaves the back button under the camera.
if ('standalone' in navigator && navigator.standalone) {
  matchMedia('(orientation: portrait)').addEventListener('change', (turn) => {
    const statusBar = screen.height - innerHeight
    if (turn.matches && scrollY <= statusBar) scrollTo(0, 0)
  })
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
