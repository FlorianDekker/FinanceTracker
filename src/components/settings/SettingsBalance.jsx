import { BalanceCheckCard } from './BalanceCheckCard'
import { BalanceChainCard, HealthCheckCard } from './BalanceChainCard'

/**
 * Instellingen -> Saldocontrole. Drie controles, van buiten naar binnen:
 *  - vergelijk het verwachte saldo met wat de bank-app nu toont;
 *  - ketencontrole: volgt elk banksaldo uit het vorige (waar zit een gat)?
 *  - gezondheidscheck: klopt de administratie intern?
 */
export function SettingsBalance() {
  return (
    <section className="px-4 pt-4 pb-2 space-y-4">
      <BalanceCheckCard />
      <BalanceChainCard />
      <HealthCheckCard />
    </section>
  )
}
