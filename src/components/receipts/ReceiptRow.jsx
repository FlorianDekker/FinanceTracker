import { useState } from 'react'
import { euro } from '../../utils/formatters'
import { useReceiptForTransaction } from '../../hooks/useReceipts'
import { ReceiptCapture } from './ReceiptCapture'
import { ReceiptViewer } from './ReceiptViewer'
import { beeldSleutel, useObjectUrls } from './useObjectUrls'

function Thumb({ bon }) {
  const [url] = useObjectUrls([bon.thumb], beeldSleutel(bon, [bon.thumb], 'thumb'))
  if (!url) return <span className="text-xl w-10 text-center">🧾</span>
  return <img src={url} alt="Bon" className="w-10 h-10 rounded-lg object-cover shrink-0" />
}

/**
 * De bon-regel in `TransactionForm`: een thumbnail met het aantal regels als er
 * een bon hangt, anders de ingang om er een toe te voegen. Een bon die hier
 * wordt toegevoegd is meteen aan deze transactie gekoppeld, dus de validatie
 * gaat tegen `transaction.amount`.
 */
export function ReceiptRow({ transaction }) {
  const bon = useReceiptForTransaction(transaction?.id ?? null)
  const [captureOpen, setCaptureOpen] = useState(false)
  const [viewerId, setViewerId] = useState(null)

  if (bon === undefined) return null

  const verschil = bon?.total != null && transaction?.amount != null
    ? Math.round((Math.abs(bon.total - transaction.amount) + Number.EPSILON) * 100) / 100
    : null

  return (
    <>
      {bon ? (
        <button
          onClick={() => setViewerId(bon.id)}
          className="w-full flex items-center gap-3 rounded-lg px-3 py-2 text-left"
          style={{ background: 'var(--color-surface-2)', minHeight: 44 }}
        >
          <Thumb bon={bon} />
          <span className="flex-1 min-w-0 text-sm">
            🧾 Bon · {bon.items?.length ?? 0} {(bon.items?.length ?? 0) === 1 ? 'regel' : 'regels'}
            <span className="block text-[11px] text-muted truncate">
              {bon.merchant ?? 'nog niet uitgelezen'}
              {bon.total != null && ` · ${euro(bon.total)}`}
              {verschil != null && verschil >= 0.01 && ` · verschil ${euro(verschil)}`}
            </span>
          </span>
          <span className="text-muted">›</span>
        </button>
      ) : (
        <button
          onClick={() => setCaptureOpen(true)}
          className="w-full flex items-center gap-3 rounded-lg px-3 py-2 text-left"
          style={{ background: 'var(--color-surface-2)', minHeight: 44 }}
        >
          <span className="text-lg w-6 text-center">🧾</span>
          <span className="flex-1 text-sm">
            Bon toevoegen
            <span className="block text-[11px] text-muted">Foto, screenshot of PDF — wordt meteen gekoppeld</span>
          </span>
          <span className="text-muted">›</span>
        </button>
      )}

      <ReceiptCapture
        open={captureOpen}
        transactionId={transaction?.id ?? null}
        expectedTotal={transaction?.amount ?? null}
        onClose={() => setCaptureOpen(false)}
        onDone={id => { setCaptureOpen(false); setViewerId(id) }}
      />

      {/* We zitten al in het formulier van deze transactie: "naar de transactie" = de viewer sluiten. */}
      {viewerId != null && (
        <ReceiptViewer key={viewerId} receiptId={viewerId} onClose={() => setViewerId(null)} onOpenTransaction={() => setViewerId(null)} />
      )}
    </>
  )
}
