import { useEffect, useRef, useCallback, useState } from 'react'

/* ------------------------------------------------------------------ *
 * Sheet-stack: alleen de bovenste sheet mag touchmove afvangen.        *
 * Zonder dit blokkeert een openstaande sheet het scrollen in een sheet *
 * die er bovenop wordt geopend (bijv. de categoriekiezer op een form). *
 * ------------------------------------------------------------------ */
let sheetStack = []
const stackListeners = new Set()

// Pixels die een vinger mag bewegen voordat een tik een veeg wordt.
const TAP_SLOP = 6

function notifyStack() {
  for (const listener of stackListeners) listener()
}

// Registreert deze sheet in de stack en vertelt of hij bovenaan ligt.
function useIsTopSheet() {
  const idRef = useRef(null)
  if (idRef.current === null) idRef.current = Symbol('sheet')
  const [, forceRender] = useState(0)

  useEffect(() => {
    const rerender = () => forceRender(n => n + 1)
    stackListeners.add(rerender)
    return () => stackListeners.delete(rerender)
  }, [])

  useEffect(() => {
    const id = idRef.current
    sheetStack = [...sheetStack, id]
    notifyStack()
    return () => {
      sheetStack = sheetStack.filter(s => s !== id)
      notifyStack()
    }
  }, [])

  return sheetStack[sheetStack.length - 1] === idRef.current
}

/**
 * Hook for bottom sheet scroll-lock + swipe-down-to-close with live drag.
 * Returns a ref to attach to the sheet container.
 */
export function useSheetGestures(onClose) {
  const sheetRef = useRef(null)
  const closingRef = useRef(false)
  const isTop = useIsTopSheet()
  // onClose is vaak een inline functie: elke render een nieuwe. Via een ref
  // blijven animateClose en het listener-effect hieronder stabiel, zodat de
  // touch-listeners niet midden in een sleepbeweging opnieuw gebonden worden.
  const onCloseRef = useRef(onClose)
  useEffect(() => { onCloseRef.current = onClose }, [onClose])

  const animateClose = useCallback(() => {
    if (closingRef.current) return
    closingRef.current = true
    const sheet = sheetRef.current
    const backdrop = sheet?.previousElementSibling
    if (sheet) {
      sheet.style.transition = 'transform 0.2s ease-out'
      sheet.style.transform = 'translateY(100%)'
    }
    if (backdrop) {
      backdrop.style.transition = 'opacity 0.2s ease-out'
      backdrop.style.opacity = '0'
    }
    setTimeout(() => {
      closingRef.current = false
      onCloseRef.current?.()
    }, 200)
  }, [])

  // After mount: once the slide-up animation ends, clear it so inline transforms work
  useEffect(() => {
    const sheet = sheetRef.current
    if (!sheet) return
    const onAnimEnd = () => {
      sheet.style.animation = 'none'
      sheet.style.transform = 'translateY(0)'
    }
    sheet.addEventListener('animationend', onAnimEnd, { once: true })
    return () => sheet.removeEventListener('animationend', onAnimEnd)
  }, [])

  useEffect(() => {
    if (!isTop) return
    let startX = 0
    let startY = 0
    let dragStartY = null
    let isDragging = false
    let moved = false

    const onStart = e => {
      startX = e.touches[0].clientX
      startY = e.touches[0].clientY
      moved = false
      const sheet = sheetRef.current
      if (sheet && sheet.scrollTop <= 0) {
        dragStartY = e.touches[0].clientY
      } else {
        dragStartY = null
      }
      isDragging = false
    }

    const prevent = e => {
      const sheet = sheetRef.current
      if (!sheet) { e.preventDefault(); return }
      if (!sheet.contains(e.target)) { e.preventDefault(); return }

      const dy = e.touches[0].clientY - startY

      // Een tik trilt altijd een paar pixels. preventDefault() op zo'n
      // touchmove laat iOS de klik weggooien (dan moest je twee, drie keer
      // tikken), dus binnen de tik-marge doen we niets. Die marge ligt onder
      // de drempel waarop iOS zelf gaat scrollen, zodat de events daarna nog
      // af te vangen zijn.
      if (!moved) {
        const dx = e.touches[0].clientX - startX
        if (Math.abs(dx) < TAP_SLOP && Math.abs(dy) < TAP_SLOP) return
        moved = true
      }

      // Live drag: follow finger when pulling down at scroll top
      if (dragStartY !== null && dy > 0 && sheet.scrollTop <= 0) {
        e.preventDefault()
        const dragDy = e.touches[0].clientY - dragStartY
        if (dragDy > 0) {
          isDragging = true
          sheet.style.transition = 'none'
          sheet.style.transform = `translateY(${dragDy * 0.6}px)`
          const backdrop = sheet.previousElementSibling
          if (backdrop) {
            backdrop.style.transition = 'none'
            backdrop.style.opacity = `${Math.max(0, 1 - dragDy / 300)}`
          }
        }
        return
      }

      const scrollable = sheet.scrollHeight > sheet.clientHeight
      if (!scrollable) { e.preventDefault(); return }
      if (dy > 0 && sheet.scrollTop === 0) { e.preventDefault(); return }
      if (dy < 0 && sheet.scrollTop + sheet.clientHeight >= sheet.scrollHeight - 1) { e.preventDefault(); return }
    }

    const onEnd = e => {
      const sheet = sheetRef.current
      if (!sheet) return

      if (isDragging) {
        const dy = e.changedTouches[0].clientY - (dragStartY ?? 0)
        if (dy > 80) {
          animateClose()
        } else {
          // Snap back
          sheet.style.transition = 'transform 0.2s ease-out'
          sheet.style.transform = 'translateY(0)'
          const backdrop = sheet.previousElementSibling
          if (backdrop) {
            backdrop.style.transition = 'opacity 0.2s ease-out'
            backdrop.style.opacity = '1'
          }
        }
        isDragging = false
        dragStartY = null
        return
      }

      dragStartY = null
    }

    document.addEventListener('touchstart', onStart, { passive: true })
    document.addEventListener('touchmove', prevent, { passive: false })
    document.addEventListener('touchend', onEnd, { passive: true })
    return () => {
      document.removeEventListener('touchstart', onStart)
      document.removeEventListener('touchmove', prevent)
      document.removeEventListener('touchend', onEnd)
    }
  }, [animateClose, isTop])

  return sheetRef
}
