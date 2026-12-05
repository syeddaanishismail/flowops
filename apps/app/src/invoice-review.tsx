import type { ApprovalDecision, ApprovalView } from "@flowops/core/approvals";
import type { InvoiceView } from "@flowops/core/invoices";
import { useMutation } from "@tanstack/react-query";
import { useRef } from "react";
import { ApiError, sendJson } from "./api";

const reasons = {
  threshold_reached: "The invoice reached the workflow’s review threshold.",
  currency_review:
    "The invoice currency differs from the workflow’s review currency.",
} as const;

export function InvoiceReview({
  invoices,
  approvals,
  canEdit,
  path,
  refresh,
}: {
  invoices: InvoiceView[];
  approvals: ApprovalView[];
  canEdit: boolean;
  path: string;
  refresh: () => Promise<unknown>;
}) {
  return (
    <div className="grid gap-4 md:grid-cols-2">
      {invoices.length > 0 && (
        <section aria-label="Invoices" className="min-w-0 space-y-2">
          <h3 className="text-sm font-semibold">Invoices</h3>
          <ul className="space-y-2">
            {invoices.map((invoice) => (
              <li
                key={invoice.id}
                className="rounded-md border border-slate-200 px-3 py-2 text-sm"
              >
                <p className="break-words font-medium">
                  {invoice.invoiceNumber}
                </p>
                <p className="break-words text-slate-700">{invoice.vendor}</p>
                <p>
                  {invoice.currencyCode}{" "}
                  {Math.floor(invoice.amountMinor / 100).toLocaleString()}.
                  {String(invoice.amountMinor % 100).padStart(2, "0")}
                </p>
                {invoice.invoiceDate && (
                  <time dateTime={invoice.invoiceDate}>
                    {invoice.invoiceDate}
                  </time>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {approvals.length > 0 && (
        <section aria-label="Approval requests" className="min-w-0 space-y-2">
          <h3 className="text-sm font-semibold">Approval requests</h3>
          <ul className="space-y-2">
            {approvals.map((approval) => (
              <li
                key={approval.id}
                className="rounded-md border border-slate-200 px-3 py-2 text-sm"
              >
                <ApprovalRequest
                  approval={approval}
                  canEdit={canEdit}
                  path={path}
                  refresh={refresh}
                />
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function ApprovalRequest({
  approval,
  canEdit,
  path,
  refresh,
}: {
  approval: ApprovalView;
  canEdit: boolean;
  path: string;
  refresh: () => Promise<unknown>;
}) {
  const operations = useRef<Partial<Record<ApprovalDecision, string>>>({});
  const decision = useMutation({
    mutationFn: (status: ApprovalDecision) => {
      operations.current[status] ??= crypto.randomUUID();
      return sendJson<{ status: ApprovalDecision }>(
        `${path}/approvals/${approval.id}/decision`,
        "POST",
        { decision: status, operationId: operations.current[status] },
      );
    },
    onSuccess: refresh,
    onError: async (error) => {
      if (error instanceof ApiError && error.status === 409) await refresh();
    },
  });
  return (
    <div className="space-y-2">
      <p className="font-medium capitalize">{approval.status}</p>
      <p className="text-slate-700">{reasons[approval.reason]}</p>
      {approval.status === "open" && (
        <p className="text-slate-700">
          Expires{" "}
          <time dateTime={new Date(approval.expiresAt).toISOString()}>
            {new Date(approval.expiresAt).toLocaleString()}
          </time>
        </p>
      )}
      {canEdit && approval.status === "open" && (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="primary-action"
            disabled={decision.isPending || decision.isSuccess}
            onClick={() => decision.mutate("approved")}
          >
            Approve invoice
          </button>
          <button
            type="button"
            className="secondary-action"
            disabled={decision.isPending || decision.isSuccess}
            onClick={() => decision.mutate("rejected")}
          >
            Reject invoice
          </button>
        </div>
      )}
      {decision.error && (
        <p role="alert" className="text-red-800">
          {decision.error.message}
        </p>
      )}
    </div>
  );
}
