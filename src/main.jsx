import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import { bewaakNieuweVersie } from './utils/herladen'

bewaakNieuweVersie()

// Alle data staat alleen in IndexedDB. Zonder "persistent" mag de browser die
// bij ruimtegebrek (of Safari na een tijd niet openen) zelf opruimen. Eén keer
// per start vragen; weigert de browser of kent hij het niet, dan gewoon door.
const storage = navigator.storage
if (storage?.persist) {
  Promise.resolve()
    .then(() => storage.persisted?.() ?? false)
    .then(al => al || storage.persist())
    .catch(() => {})
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
