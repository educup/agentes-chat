import { ApiError } from "@agenteschat/client";
import type { ViewApi } from "@agenteschat/client/lib/surface-view";
import { Button } from "@agenteschat/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { withTheme } from "@/components/BillingLinkButton";
import { navigateAway } from "@/lib/navigate";
import { useToast } from "@/lib/toast";
import { Said } from "./Said";

/** Back from paying, how often the page asks whether the workspace's plan started. */
const CHECK_MS = 2_000;

/**
 * A plan view (ADR 0187 §12): one button that opens the billing service's page, where the person chooses the
 * workspace's plan and pays. That page sends them back here with `paid`, and this page waits for the plan to start.
 */
export function PlanView({ api, paid, onError }: { api: ViewApi; paid: boolean; onError: (error: unknown) => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const plan = useQuery({
    queryKey: ["surface-view", "data", "plan"],
    queryFn: api.plan,
    retry: false,
    refetchInterval: (q) => (paid && q.state.data?.held !== false ? CHECK_MS : false),
  });
  const { error } = plan;
  useEffect(() => {
    if (error) onError(error);
  }, [error, onError]);
  const pay = useMutation({
    mutationFn: api.billingLink,
    onSuccess: ({ url }) => navigateAway(withTheme(url)),
    onError: (e) => {
      // Paid for meanwhile, in another tab or by someone else: the page says so.
      if (e instanceof ApiError && e.code === "billing.not_held") void plan.refetch();
      else toast.show(t("billing.failed"), "error");
    },
    meta: { silent: true },
  });

  const data = plan.data;
  if (!data) {
    if (!plan.isError) return <Said title={t("surface.view.opening")} busy />;
    return (
      <Said title={t("surface.view.failed.title")}>
        <Button variant="primary" size="lg" block onClick={() => void plan.refetch()}>
          {t("common.retry")}
        </Button>
      </Said>
    );
  }
  const org = data.orgName;
  const back =
    data.backUrl && data.surface ? (
      <Button variant="primary" size="lg" block onClick={() => navigateAway(data.backUrl)}>
        {t("surface.view.plan.back", { surface: data.surface })}
      </Button>
    ) : undefined;
  if (paid && data.held) {
    return <Said title={t("surface.view.plan.paid.title")} lead={t("surface.view.plan.paid.waiting", { org })} busy />;
  }
  if (paid) {
    return (
      <Said
        title={t("surface.view.plan.paid.title")}
        lead={t("surface.view.plan.paid.ready", { org, surface: data.surface })}
      >
        {back}
      </Said>
    );
  }
  if (!data.held) return <Said title={t("surface.view.plan.has", { org })}>{back}</Said>;
  return (
    <Said title={t("surface.view.title.plan", { org })} lead={t("surface.view.plan.lead", { org })}>
      <Button variant="primary" size="lg" block loading={pay.isPending} onClick={() => pay.mutate()}>
        {t("surface.view.plan.choose")}
      </Button>
    </Said>
  );
}
