import { createRoot } from 'react-dom/client'
import { App } from './App'
import './style.css'
import './paper.css'
import './study.css'
import './dialogs.css'
import './interview.css'

if (location.hash === '#preview') document.title = 'Remna Preview'
createRoot(document.getElementById('root')!).render(<App />)
