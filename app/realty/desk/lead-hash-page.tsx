"use client";

import { useEffect } from "react";
import { leadCardQueryOf } from "@/realty/flow/holding-agent-alerts.ts";
import { pageHref, type QueryParams } from "@/realty/flow/pagination.ts";

/**
 * Links land on /realty/desk#<card-id>, or on /realty/desk?card=<card-id> when the CRM hand-off cannot pass a fragment.
 * `card` is only used when it is a lead card id. When that card is on another page, jump there and keep the hash.
 */
export function LeadCardHashPage({
  ids,
  pageSize,
  path,
  raw,
  param = "page",
}: {
  ids: string[];
  pageSize: number;
  path: string;
  raw: QueryParams;
  param?: string;
}) {
  useEffect(() => {
    const hash = window.location.hash.replace(/^#/, "");
    const card = leadCardQueryOf(new URLSearchParams(window.location.search).get("card"));
    const id = hash || card || "";
    if (!id) return;
    if (document.getElementById(id)) {
      if (!hash) window.location.replace(`${window.location.pathname}${window.location.search}#${id}`);
      return;
    }
    const i = ids.indexOf(id);
    if (i < 0) return;
    const href = pageHref(path, raw, Math.floor(i / pageSize) + 1, param);
    window.location.replace(`${href}#${id}`);
  }, [ids, pageSize, path, raw, param]);
  return null;
}
