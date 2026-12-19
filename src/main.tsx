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

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
