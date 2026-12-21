import { lazy, Suspense, useEffect, useState } from 'react'
import { BrowserRouter, Routes, Route, useLocation } from 'react-router-dom'
import { db } from './db/db'
import { BottomNav } from './components/layout/BottomNav'
import { ErrorBoundary } from './components/ui/ErrorBoundary'
import { DashboardPage } from './pages/DashboardPage'
import { MonthProvider } from './hooks/useMonth'
import { CategoriesProvider } from './hooks/useCategories'
import { ToastProvider } from './hooks/useToast'
import { AhAutoSync } from './components/AhAutoSync'
import { applyAccentColor, applySheetMargin, DEFAULT_SHEET_MARGIN } from './utils/theme'

const BASENAME = '/FinanceTracker'

// Het dashboard is het startscherm en zit in de hoofdbundel; de andere
// schermen laden pas als je ze opent (eigen chunk, door de service worker
// wel vooraf gecachet zodat de app offline blijft werken).
const named = (loader, naam) => lazy(() => loader().then(m => ({ default: m[naam] })))
const OnboardingPage = named(() => import('./pages/OnboardingPage'), 'OnboardingPage')
const TransactionsPage = named(() => import('./pages/TransactionsPage'), 'TransactionsPage')
const ChartsPage = named(() => import('./pages/ChartsPage'), 'ChartsPage')
const ImportPage = named(() => import('./pages/ImportPage'), 'ImportPage')
const ClaimsPage = named(() => import('./pages/ClaimsPage'), 'ClaimsPage')
const ReceiptsPage = named(() => import('./pages/ReceiptsPage'), 'ReceiptsPage')
const SettingsPage = named(() => import('./pages/SettingsPage'), 'SettingsPage')
const TripsPage = named(() => import('./pages/TripsPage'), 'TripsPage')
const WealthPage = named(() => import('./pages/WealthPage'), 'WealthPage')

const laden = <div className="text-center text-muted text-sm py-20">Laden…</div>

// Een fout in een pagina laat de tabbalk staan; naar een ander scherm gaan
// (andere route) of "Opnieuw proberen" herstelt hem.
function RouteBoundary({ children }) {
  const { pathname } = useLocation()
  return (
    <ErrorBoundary label="deze pagina" resetKey={pathname}>
      <Suspense fallback={laden}>{children}</Suspense>
    </ErrorBoundary>
  )
}

export default function App() {
  const [migrationDone, setMigrationDone] = useState(null)

  useEffect(() => {
    db.settings.get('migrationDone').then(row => {
      setMigrationDone(row?.value === true)
    })
    // Load theme preference (light is default)
    db.settings.get('theme').then(row => {
      const theme = row?.value ?? 'light'
      document.documentElement.classList.toggle('dark', theme === 'dark')
    })
    // Load accent color
    db.settings.get('accentColor').then(row => {
      if (row?.value) applyAccentColor(row.value)
    })
    // Vaste marge (8 px, door Florian gekozen); een oude instelling telt niet meer.
    applySheetMargin(DEFAULT_SHEET_MARGIN)
  }, [])

  // Block iOS back-swipe gesture: prevent touchstart on the left-edge zone
  // so iOS never recognises the gesture in the first place
  useEffect(() => {
    const block = e => {
      if (e.touches[0].clientX < 20) e.preventDefault()
    }
    document.addEventListener('touchstart', block, { passive: false })
    return () => document.removeEventListener('touchstart', block)
  }, [])

  if (migrationDone === null) {
    return <div className="min-h-screen bg-bg" />
  }

  if (!migrationDone) {
    // Koos de gebruiker "Bankbestand importeren", dan start de app meteen op
    // /import. De router leest de locatie bij het mounten, dus zetten we die
    // vóór de eerste render van BrowserRouter.
    const done = next => {
      if (next === 'import') window.history.replaceState({}, '', `${BASENAME}/import`)
      setMigrationDone(true)
    }
    return (
      <CategoriesProvider>
        <ErrorBoundary label="de introductie">
          <Suspense fallback={<div className="min-h-screen bg-bg" />}>
            <OnboardingPage onDone={done} />
          </Suspense>
        </ErrorBoundary>
      </CategoriesProvider>
    )
  }

  return (
    <ToastProvider>
      <AhAutoSync />
      <BrowserRouter basename={BASENAME}>
        <CategoriesProvider>
          <MonthProvider>
            <div className="flex flex-col min-h-screen bg-bg" style={{ color: 'var(--color-text)' }}>
              <RouteBoundary>
                <Routes>
                  <Route path="/" element={<DashboardPage />} />
                  <Route path="/transactions" element={<TransactionsPage />} />
                  <Route path="/charts" element={<ChartsPage />} />
                  <Route path="/import" element={<ImportPage />} />
                  <Route path="/declaraties" element={<ClaimsPage />} />
                  <Route path="/bon" element={<ReceiptsPage />} />
                  <Route path="/vakanties" element={<TripsPage />} />
                  <Route path="/vermogen" element={<WealthPage />} />
                  <Route path="/settings" element={<SettingsPage />} />
                  <Route path="/settings/:sectie" element={<SettingsPage />} />
                </Routes>
              </RouteBoundary>
              <BottomNav />
            </div>
          </MonthProvider>
        </CategoriesProvider>
      </BrowserRouter>
    </ToastProvider>
  )
}
