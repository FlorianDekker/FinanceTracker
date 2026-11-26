/* eslint-disable react-refresh/only-export-components -- provider + hook horen hier bij elkaar; kost alleen snelle HMR */
import { createContext, useContext, useState, useRef, useCallback, useEffect } from 'react'
import { useToday } from './useToday'

const MonthContext = createContext()

export function MonthProvider({ children }) {
  // "Vandaag" ververst bij middernacht en bij terugkeer naar de app; een
  // module-level `new Date()` bleef staan op de dag waarop de PWA opstartte.
  const today = useToday()
  const [year, setYear] = useState(today.year)
  const [month, setMonth] = useState(today.month)
  const [animDir, setAnimDir] = useState(null)
  const [showPill, setShowPill] = useState(false)
  const animating = useRef(false)
  const yearRef = useRef(year)
  const monthRef = useRef(month)
  const todayRef = useRef(today)

  const syncRefs = (y, m) => { yearRef.current = y; monthRef.current = m }

  // Refs bijhouden voor de callbacks hieronder (die lezen ze buiten de render).
  useEffect(() => { todayRef.current = today }, [today])
  useEffect(() => { yearRef.current = year; monthRef.current = month }, [year, month])

  // Maandwisseling terwijl de app openstond: stond je op de (oude) lopende
  // maand, dan schuif je mee naar de nieuwe. Een andere maand die je bewust
  // opzocht blijft staan. Afgeleid tijdens het renderen (geen effect), net als
  // de selectie in TransactionsPage.
  const huidigeMaand = `${today.year}-${today.month}`
  const [vorigeHuidige, setVorigeHuidige] = useState({ key: huidigeMaand, year: today.year, month: today.month })
  if (vorigeHuidige.key !== huidigeMaand) {
    if (year === vorigeHuidige.year && month === vorigeHuidige.month) {
      setYear(today.year)
      setMonth(today.month)
    }
    setVorigeHuidige({ key: huidigeMaand, year: today.year, month: today.month })
  }

  const goMonth = useCallback((dir) => {
    if (animating.current) return
    animating.current = true
    setAnimDir(dir === 'next' ? 'left' : 'right')
    setShowPill(true)
    if (dir === 'next') {
      if (monthRef.current === 12) { setYear(y => { syncRefs(y + 1, 1); return y + 1 }); setMonth(1) }
      else { setMonth(m => { syncRefs(yearRef.current, m + 1); return m + 1 }) }
    } else {
      if (monthRef.current === 1) { setYear(y => { syncRefs(y - 1, 12); return y - 1 }); setMonth(12) }
      else { setMonth(m => { syncRefs(yearRef.current, m - 1); return m - 1 }) }
    }
    setTimeout(() => { setAnimDir(null); animating.current = false }, 320)
    setTimeout(() => setShowPill(false), 900)
  }, [])

  const goToNow = useCallback(() => {
    const nu = todayRef.current
    const isCurrentMonth = yearRef.current === nu.year && monthRef.current === nu.month
    if (isCurrentMonth || animating.current) return
    const goRight = nu.year > yearRef.current ||
      (nu.year === yearRef.current && nu.month > monthRef.current)
    animating.current = true
    setAnimDir(goRight ? 'left' : 'right')
    setShowPill(true)
    setYear(nu.year)
    setMonth(nu.month)
    syncRefs(nu.year, nu.month)
    setTimeout(() => { setAnimDir(null); animating.current = false }, 320)
    setTimeout(() => setShowPill(false), 900)
  }, [])

  const isCurrentMonth = year === today.year && month === today.month

  return (
    <MonthContext.Provider value={{ year, month, animDir, showPill, isCurrentMonth, today, goMonth, goToNow, animating, yearRef, monthRef }}>
      {children}
    </MonthContext.Provider>
  )
}

export function useMonth() {
  return useContext(MonthContext)
}
