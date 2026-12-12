import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useApi } from "../api/context";
import { ApiError } from "../api/http";
import { keys } from "../api/keys";
import type { Message } from "../api/types";

const statuses = ["pending", "approved", "rejected", "claimed", "completed", "failed", "expired", "unknown"] as const;
type Status = (typeof statuses)[number];
type Decision = "approve" | "reject";
function validStatus(value: unknown): value is Status {
  return statuses.some((status) => value === status);
}

export function messageApproval(message: Message) {
  const raw = message.meta?.approval;
  if (raw === undefined || message.deletedAt || message.local || message.author.type !== "agent" || !message.author.id)
    return null;
  const { operation_id, title, preview, requester_id, expires_at, status } = (raw ?? {}) as Record<string, unknown>;
  if (
    typeof operation_id !== "string" ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(operation_id) ||
    typeof title !== "string" ||
    !title.trim() ||
    title.includes("\0") ||
    title.length > 120 ||
    typeof preview !== "string" ||
    !preview.trim() ||
    preview.includes("\0") ||
    preview.length > 5000 ||
    typeof requester_id !== "string" ||
    !requester_id ||
    typeof expires_at !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T/.test(expires_at) ||
    !Number.isFinite(Date.parse(expires_at)) ||
    !validStatus(status)
  )
    return { status: "invalid" as const };
  return { operation_id, title, preview, requester_id, expires: Date.parse(expires_at), status };
}

export function useMessageApproval(org: string, message: Message, viewer: string | null) {
  const api = useApi();
  const qc = useQueryClient();
  const approval = messageApproval(message);
  const expires = approval?.status === "pending" ? approval.expires : undefined;
  const [expiredAt, setExpiredAt] = useState<number>();
  useEffect(() => {
    if (expires === undefined) return;
    const timer = setTimeout(() => setExpiredAt(expires), Math.max(0, expires - Date.now()));
    return () => clearTimeout(timer);
  }, [expires]);
  const busy = useRef(false);
  const key = message.threadId
    ? keys.thread(org, message.channelId, message.threadId)
    : keys.messages(org, message.channelId);
  const save = useMutation({
    retry: false,
    networkMode: "always",
    mutationFn: async (decision: Decision) => {
      if (approval?.status !== "pending" || viewer !== approval.requester_id || Date.now() >= approval.expires)
        return "expired" as const;
      const result = await api.chat.decideApproval(org, message.channelId, message.id, {
        decision,
        operation_id: approval.operation_id,
      });
      return validStatus(result.status) ? result.status : ("invalid" as const);
    },
    onSuccess: (status) => {
      // A later broadcast (including completion or deletion) wins over the HTTP response.
      qc.setQueryData<Message[]>(key, (list) =>
        list?.map((row) => {
          if (row.id !== message.id) return row;
          const current = messageApproval(row);
          if (current?.status !== "pending" || current.operation_id !== approval?.operation_id) return row;
          return { ...row, meta: { ...row.meta, approval: { ...(row.meta?.approval as object), status } } };
        }),
      );
    },
    onError: () => {
      void qc.invalidateQueries({ queryKey: key, exact: true });
    },
    onSettled: () => {
      busy.current = false;
    },
  });
  if (!approval) return null;
  const refused = save.error instanceof ApiError && [400, 403, 404, 409, 410, 422].includes(save.error.status);
  const status =
    approval.status !== "pending"
      ? approval.status
      : (save.data ??
        (expiredAt === approval.expires ||
        Date.now() >= approval.expires ||
        (save.error instanceof ApiError && save.error.status === 410)
          ? "expired"
          : refused
            ? "invalid"
            : "pending"));
  return {
    title: approval.title,
    preview: approval.preview,
    status,
    error: approval.status === "pending" ? save.error : null,
    pending: save.isPending ? save.variables : null,
    decide:
      status === "pending" && viewer && viewer === approval.requester_id
        ? (decision: Decision) => {
            if (busy.current) return;
            busy.current = true;
            save.mutate(decision);
          }
        : null,
  };
}
