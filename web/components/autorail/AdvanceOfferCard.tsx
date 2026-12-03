"use client";
import type { Receivable } from "@/lib/autorail/types";
import { pct } from "@/lib/autorail/format";
import { useAdvanceOffer, useClient, useTx } from "@/hooks";
import { Amount } from "@/components/ui/Amount";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card, CardHeader } from "@/components/ui/Card";
import { Skeleton } from "@/components/ui/Skeleton";
import { TxStatus } from "@/components/ui/TxStatus";
import { AutoPayStatus } from "./AutoPayStatus";
import { AiExplanation } from "./AiExplanation";

/** Underwriter's offer (or the funded terms) with the plain-English explanation. */
export function AdvanceOfferCard({ receivable }: { receivable: Receivable }) {
  const client = useClient();
  const { data: offer, isLoading } = useAdvanceOffer(receivable.id);
  const tx = useTx("Fund advance");
  const funded = !!receivable.advance;
  return (
    <Card>
      <CardHeader
        title={funded ? `Advance on ${receivable.invoiceNumber}` : `Advance offer · ${receivable.invoiceNumber}`}
        eyebrow={offer ? `Underwriting agent #${offer.underwriterAgentId}` : "Underwriting agent"}
        action={offer && <Badge tone={offer.riskBand === "A" ? "solid" : offer.riskBand === "B" ? "brand" : "warning"}>Band {offer.riskBand}</Badge>}
      />
      {isLoading || !offer ? (
        <Skeleton className="h-40 w-full" />
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-[10px] border border-line bg-line sm:grid-cols-4">
            {[
              ["Advance", pct(offer.advanceBps)],
              ["Amount", <Amount key="a" value={offer.advanceAmount} />],
              ["Fee", <span key="f">{pct(offer.feeBps)} · <Amount value={offer.feeAmount} symbol={false} /></span>],
              ["Term", `${offer.termDays} days`],
            ].map(([k, v]) => (
              <div key={k as string} className="bg-surface p-3">
                <dt className="font-mono text-[10.5px] uppercase tracking-[0.15em] text-muted">{k}</dt>
                <dd className="mt-1 font-mono text-[15px] text-ink">{v}</dd>
              </div>
            ))}
          </dl>
          <AiExplanation className="mt-4" receivableId={receivable.id} fallback={offer.explanation} footer={`score ${offer.vendorScore}/100 · buyer tier ${offer.buyerTier}`} />
          {(receivable.state === "Funded" || receivable.state === "Repaid") && (
            <div className="mt-4">
              <AutoPayStatus receivable={receivable} />
            </div>
          )}
          {!funded && receivable.state === "Confirmed" && (
            <div className="mt-4 space-y-3">
              <Button onClick={() => tx.run((o) => client.fundAdvance(receivable.id, o))} loading={tx.isBusy}>
                Accept and fund advance
              </Button>
              <TxStatus stage={tx.stage} hash={tx.hash} error={tx.error} onDismiss={tx.reset} labels={{ signing: "Underwriter signing", confirmed: "Funded into JobWallet" }} />
            </div>
          )}
        </>
      )}
    </Card>
  );
}
