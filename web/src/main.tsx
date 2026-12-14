import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { HashRouter } from 'react-router-dom'
import '@fontsource-variable/hanken-grotesk'
import './styles.css'
import App from './App'
import { phone } from './phone/PhoneClient'
import { bindPhone } from './store'
bindPhone(phone)
createRoot(document.getElementById('root')!).render(<StrictMode><HashRouter><App /></HashRouter></StrictMode>)
